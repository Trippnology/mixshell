import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Transform } from 'node:stream';

import ffmpeg from '@ffmpeg-installer/ffmpeg';

// No top-level `speaker` import: loading the native binding can open ALSA
// and abort the process on device-less systems. It is resolved lazily on
// first real playback; tests inject a fake sink instead.
const loadSpeaker = () => createRequire(import.meta.url)('speaker');

const STDERR_BUF_CHARS = 2000;

// s16le, 44100 Hz, 2 channels — the format the engine fixes by construction.
export const PCM_BYTES_PER_SECOND = 176400;

// `-nostdin` is load-bearing: without it ffmpeg consumes stdin and eats TUI
// keystrokes. `-ss` before `-i` seeks on input (fast). Output is always
// s16le/44100/2ch on stdout.
export function buildFfmpegArgs(filePath, seekSeconds = 0) {
	const args = ['-nostdin'];
	if (seekSeconds > 0) {
		args.push('-ss', String(seekSeconds));
	}
	args.push(
		'-i',
		filePath,
		'-f',
		's16le',
		'-ar',
		'44100',
		'-ac',
		'2',
		'pipe:1',
	);
	return args;
}

// Analysis tap. ffmpeg decodes far faster than realtime, so stdout data
// arrives in backpressure quanta — up to seconds of audio in one burst —
// and slicing `audioData` synchronously in _transform made the analysis
// cadence match the bursts (~2-3 visible bar updates/sec no matter the
// render FPS). The audio path is a plain passthrough; analysis bytes
// queue in a chunk deque (never concatenated — a lead-deep pool is
// megabytes and per-chunk memcpy/GC stalls the drain timer) and a
// wall-clock due gate paces emission: a slice is due every
// ANALYSIS_SLICE_MS of PLAYING time, so ~86 evenly spaced updates/sec no
// matter how lumpy the arrivals are (a sink with a ~1s queue accepts
// about a second of audio per write — pacing by arrival admission turns
// that into one avalanche of updates per second, reading as a ~1fps
// visualizer). Two gates must pass: due (cadence) and the pool floor
// (sync, below). DRAIN_MAX_SLICES bounds catch-up after event-loop
// stalls. 2048 bytes is a multiple of every PCM stereo frame size (4 or
// 8 bytes), so a slice never splits a sample pair.
const ANALYSIS_SLICE_BYTES = 2048;
const ANALYSIS_SLICE_MS = 12;
const ANALYSIS_MAX_PENDING = PCM_BYTES_PER_SECOND; // staleness cap beyond the lead
// Per-tick emission bound. In queue-shrink phases the pool sits at the
// floor and the due gate is slack (it banked credit while emission was
// material-starved), so each arrival chunk would otherwise be admitted
// in a single tick — 8-13 windows stepping the bars in one visible jump,
// ~10 jumps/sec. Two slices per tick spreads a chunk across ~4-7 ticks,
// roughly its own arrival interval, and still recovers a stalled event
// loop fast enough (24ms of audio per tick).
const DRAIN_MAX_SLICES = 2;

// Sink-latency sync (issues: visualizer ~1s ahead of the audio). The
// audible output lags the decode tap by everything buffered downstream —
// stream pipe highWaterMarks, the speaker's queue, the device buffer —
// which varies per machine/audio setup. The engine measures that lead
// directly (raw byte position minus wall-clock playing time) and feeds it
// back here: slices are only emitted once the pending pool exceeds the
// lead depth, so the analysis stream trails decode by exactly the sink's
// buffering and the bars line up with what is heard. A fresh pipeline
// starts with a 0 floor and ramps there (immediate bars, sliding into
// sync over the first ~lead seconds) instead of freezing until the pool
// fills. A lead shrink never truncates the pool — the floor just lets the
// drain catch down naturally; a truncation would cut a discontinuity into
// the analysis stream (a broadband impulse reads as flat, equal-height
// bars).
const LEAD_SAMPLE_MS = 250;
const LEAD_WARMUP_MS = 1500;
// τ ≈ 4s: heavy smoothing on purpose. The raw sample sawtooths with the
// decode-pipe/queue fill-drain cycle (±0.5s over a few seconds on
// PulseAudio setups) — chasing it wobbled the emit floor and the position
// clock, stalling and bursting the analysis cadence.
const LEAD_EMA = 0.06;
const LEAD_MAX_MS = 2000;
// Hysteresis: only apply moves ≥ ~140ms. Keeps the extractor floor and
// the position clock from tracking the sawtooth; the residual sync error
// is far below what the eye catches on bars.
const LEAD_UPDATE_BYTES = 24576;

export class AudioDataExtractor extends Transform {
	constructor({ now = Date.now } = {}) {
		super();
		this._chunks = [];
		this._bytes = 0;
		this._timer = null;
		this._leadBytes = 0;
		this._now = now;
		// Playing wall-clock accounting for the due gate: accumulates only
		// while unpaused (hold()/resumeClock() bracket engine pauses), so
		// the cadence never runs ahead of what can be analyzed.
		this._accMs = 0;
		this._startedAt = null;
		this._emitted = 0;
		this._ticks = 0;
	}

	// New lead depth takes effect on the next drain; only an over-cap pool
	// (lead + staleness cap) loses bytes.
	setLeadBytes(bytes) {
		this._leadBytes = Math.max(0, Math.round(bytes));
		this._trim();
	}

	// Freeze the due clock (engine paused): analysis cadence holds with
	// the audio instead of banking catch-up credit during silence.
	hold() {
		if (this._startedAt != null) {
			this._accMs += this._now() - this._startedAt;
			this._startedAt = null;
		}
	}

	resumeClock() {
		if (this._startedAt == null) this._startedAt = this._now();
	}

	get _elapsedMs() {
		const open = this._startedAt != null ? this._now() - this._startedAt : 0;
		return this._accMs + open;
	}

	_transform(chunk, _encoding, callback) {
		this.push(chunk);
		if (this._startedAt == null) this.resumeClock();
		this._chunks.push(chunk);
		this._bytes += chunk.length;
		this._trim();
		if (!this._timer) {
			this._timer = setInterval(() => this._drain(), ANALYSIS_SLICE_MS);
			this._timer.unref();
		}
		callback();
	}

	// Drop the stalest audio beyond the staleness cap: bars are cosmetic
	// and must not lag forever if arrivals outpace the drain.
	_trim() {
		let excess = this._bytes - (this._leadBytes + ANALYSIS_MAX_PENDING);
		while (excess > 0 && this._chunks.length) {
			const head = this._chunks[0];
			if (head.length <= excess) {
				this._chunks.shift();
				this._bytes -= head.length;
				excess -= head.length;
			} else {
				this._chunks[0] = head.subarray(excess);
				this._bytes -= excess;
				excess = 0;
			}
		}
	}

	_drain() {
		// Due = playing wall time decoded at the fixed rate. Emission
		// never outpaces it (no running ahead of realtime) and the floor
		// gate keeps leadBytes of decoded audio un-analyzed (bars trail
		// decode by exactly the sink's playback delay). DRAIN_MAX_SLICES
		// spreads arrival chunks across ticks so the bars step every tick
		// instead of in per-chunk jumps.
		const due = (this._elapsedMs / 1000) * PCM_BYTES_PER_SECOND;
		let n = 0;
		while (
			n < DRAIN_MAX_SLICES &&
			this._emitted + ANALYSIS_SLICE_BYTES <= due &&
			this._bytes - ANALYSIS_SLICE_BYTES >= this._leadBytes
		) {
			this.emit('audioData', this._shift(ANALYSIS_SLICE_BYTES));
			this._emitted += ANALYSIS_SLICE_BYTES;
			n++;
		}
		if (++this._ticks % 250 === 0) {
			this.emit(
				'debug',
				`viz pool ${this._bytes}B floor ${this._leadBytes}B emitted ${this._emitted}B due ${Math.round(due)}B`,
			);
		}
	}

	// Remove exactly n bytes from the front of the deque, returning them
	// as one buffer. Whole-chunk and view cases allocate nothing.
	_shift(n) {
		const head = this._chunks[0];
		if (head.length > n) {
			this._chunks[0] = head.subarray(n);
			this._bytes -= n;
			return head.subarray(0, n);
		}
		if (head.length === n) {
			this._chunks.shift();
			this._bytes -= n;
			return head;
		}
		const parts = [head];
		let got = head.length;
		this._chunks.shift();
		while (got < n) {
			const next = this._chunks.shift();
			if (got + next.length <= n) {
				parts.push(next);
				got += next.length;
			} else {
				parts.push(next.subarray(0, n - got));
				this._chunks.unshift(next.subarray(n - got));
				got = n;
			}
		}
		this._bytes -= n;
		// Only reached when the head chunk was smaller than the slice —
		// rare, and the concat is slice-sized (2KB).
		return Buffer.concat(parts);
	}

	_destroy(err, callback) {
		if (this._timer) {
			clearInterval(this._timer);
			this._timer = null;
		}
		callback(err);
	}
}

// int16 stereo gain: `Math.round(sample * volume)` clamped to
// [−32768, 32767]. Counts post-gain bytes pushed — the engine's position
// counter reads this. An odd trailing byte is held and emitted on flush
// untouched (a lone byte is not a sample).
export class GainTransform extends Transform {
	constructor(volume = 1) {
		super();
		this.volume = volume;
		this.bytesPushed = 0;
		this._carry = null;
	}

	setVolume(volume) {
		this.volume = volume;
	}

	_transform(chunk, _encoding, callback) {
		let buf = chunk;
		if (this._carry) {
			buf = Buffer.concat([this._carry, chunk]);
			this._carry = null;
		}
		if (buf.length % 2 !== 0) {
			this._carry = buf.subarray(buf.length - 1);
			buf = buf.subarray(0, buf.length - 1);
		}
		const out = Buffer.allocUnsafe(buf.length);
		for (let i = 0; i < buf.length; i += 2) {
			const sample = Math.round(buf.readInt16LE(i) * this.volume);
			out.writeInt16LE(
				sample > 32767 ? 32767 : sample < -32768 ? -32768 : sample,
				i,
			);
		}
		this.push(out);
		this.bytesPushed += out.length;
		callback();
	}

	_flush(callback) {
		if (this._carry) {
			this.push(this._carry);
			this.bytesPushed += this._carry.length;
			this._carry = null;
		}
		callback();
	}
}

// ffmpeg child-process backend. stdout is s16le PCM:
// child → AudioDataExtractor → GainTransform → Speaker.
// Position = (seek offset + post-gain bytes pushed − learned sink lead)
// ÷ byte rate — no wall clock in the byte counter; backpressure freezes
// the count while paused. The lead estimate is the only wall-clock input:
// it measures how far the pushed stream runs ahead of the audible output
// so the position clock and the analysis tap match what is heard.
export class FFmpegEngine extends EventEmitter {
	constructor({
		spawnFn = nodeSpawn,
		Speaker: SinkClass,
		now = Date.now,
	} = {}) {
		super();
		this.spawnFn = spawnFn;
		this.SinkClass = SinkClass;
		this.child = null;
		this.extractor = null;
		this.gain = null;
		this.sink = null;
		this.currentPath = null;
		this.volume = 1;
		this.playing = false;
		this.paused = false;
		this.killed = false;
		this.seekOffsetBytes = 0;
		this.duration = 0;
		this._stderrBuf = '';
		this._now = now;

		// Learned sink buffering (bytes), a device property — persists
		// across tracks and seeks; each respawn merely re-verifies it.
		this.leadBytes = 0;
		this._leadEmaSec = 0;
		// Wall-clock time actually spent unpaused on this track since the
		// last respawn: _playElapsedMs accumulates when pause/teardown
		// close out _playStartedAt. Frozen by construction while paused.
		this._playElapsedMs = 0;
		this._playStartedAt = null;
		this._leadTimer = null;
		this._endedTimer = null;
	}

	get position() {
		const pushed = this.seekOffsetBytes + (this.gain?.bytesPushed ?? 0);
		// Subtract the learned lead: pushed bytes include everything still
		// queued inside the speaker/device, none of which is audible yet.
		// Clamped at 0 while a fresh pipeline is still filling the sink.
		return Math.max(0, pushed - this.leadBytes) / PCM_BYTES_PER_SECOND;
	}

	setVolume(volume) {
		this.volume = Math.max(0, Math.min(1, volume));
		if (this.gain) {
			this.gain.setVolume(this.volume);
		}
		return this.volume;
	}

	play(track) {
		this._startTrack(track.path, 0, false);
	}

	pause() {
		if (!this.playing || this.paused) return;
		// Detach the sink: backpressure propagates up and freezes the byte
		// counter with it.
		if (this.child?.stdout) {
			this.child.stdout.unpipe(this.extractor);
		}
		this.gain.unpipe(this.sink);
		this._closePlayClock();
		this.extractor?.hold();
		this.paused = true;
	}

	resume() {
		if (!this.playing || !this.paused) return;
		if (this.child?.stdout) {
			this.child.stdout.pipe(this.extractor);
		}
		this.gain.pipe(this.sink);
		this._playStartedAt = this._now();
		this.extractor?.resumeClock();
		this.paused = false;
	}

	// Clamp to [0, duration] happens in Player.seek (it knows the metadata
	// duration); the engine spawns with what it gets.
	seek(seconds) {
		if (!this.playing || !this.child) return;
		this._startTrack(this.currentPath, seconds, this.paused);
	}

	stop() {
		this._teardown();
		this.paused = false;
		this.playing = false;
	}

	// Shared by play() and seek(): SIGKILL any current child, rebuild the
	// pipeline, spawn fresh. Paused state survives a seek (re-paused after
	// the respawn).
	_startTrack(path, seekSeconds, paused) {
		this.currentPath = path;
		this._stderrBuf = '';
		this._teardown();
		this.killed = false;
		this.paused = false;
		this.seekOffsetBytes = Math.round(seekSeconds * PCM_BYTES_PER_SECOND);
		// Fresh play-clock window for the lead estimator.
		this._playElapsedMs = 0;
		this._playStartedAt = paused ? null : this._now();
		this._leadTimer = setInterval(() => this._sampleLead(), LEAD_SAMPLE_MS);
		this._leadTimer.unref();
		// Pipeline failure (sink constructor throw) emits 'error' and aborts
		// the track — no child is spawned for a pipeline that cannot play.
		if (!this._startPipeline()) {
			clearInterval(this._leadTimer);
			this._leadTimer = null;
			return;
		}
		this._spawnChild(seekSeconds);
		this.playing = true;
		if (paused) {
			this.pause();
		}
	}

	// SIGKILL the child, destroy the decode pipeline, end the sink last
	// (the child must be gone before the speaker drains, or PCM keeps
	// arriving at a dead pipe).
	_teardown() {
		this.killed = true;
		if (this.child) {
			this.child.kill('SIGKILL');
			this.child = null;
		}
		this._closePlayClock();
		if (this._leadTimer) {
			clearInterval(this._leadTimer);
			this._leadTimer = null;
		}
		if (this._endedTimer) {
			clearTimeout(this._endedTimer);
			this._endedTimer = null;
		}
		if (this.extractor) {
			this.extractor.destroy();
			this.extractor = null;
		}
		if (this.gain) {
			this.gain.destroy();
			this.gain = null;
		}
		if (this.sink) {
			this.sink.end();
			this.sink = null;
		}
	}

	// Freeze the play-clock window: fold the open segment into the
	// elapsed total. A no-op when nothing is playing.
	_closePlayClock() {
		if (this._playStartedAt != null) {
			this._playElapsedMs += this._now() - this._playStartedAt;
			this._playStartedAt = null;
		}
	}

	// One lead sample every LEAD_SAMPLE_MS while playing: raw byte position
	// minus wall-clock playing time = how far the pushed stream runs ahead
	// of the audible output (stream pipes + speaker queue + device buffer).
	// The EMA runs on its own state (_leadEmaSec — anchoring it on the
	// applied value would deadlock below the apply hysteresis), is clamped
	// to [0, LEAD_MAX_MS], warmup-gated (right after a respawn the sink is
	// still filling and the raw sample reads low), and only moves
	// leadBytes — the extractor floor and the position clock — in
	// LEAD_UPDATE_BYTES steps. Learned value survives tracks and seeks
	// (device property).
	_sampleLead() {
		if (this._playStartedAt == null || !this.gain) return;
		const playedMs = this._playElapsedMs + (this._now() - this._playStartedAt);
		if (playedMs < LEAD_WARMUP_MS) return;
		const rawSec =
			(this.seekOffsetBytes + this.gain.bytesPushed) / PCM_BYTES_PER_SECOND;
		const sampledSec = Math.max(
			0,
			Math.min(LEAD_MAX_MS / 1000, rawSec - playedMs / 1000),
		);
		this._leadEmaSec += (sampledSec - this._leadEmaSec) * LEAD_EMA;
		const bytes = Math.round(this._leadEmaSec * PCM_BYTES_PER_SECOND);
		if (Math.abs(bytes - this.leadBytes) >= LEAD_UPDATE_BYTES) {
			this.leadBytes = bytes;
			this.extractor?.setLeadBytes(bytes);
			this.emit(
				'debug',
				`sync lead: ${Math.round((bytes / PCM_BYTES_PER_SECOND) * 1000)}ms`,
			);
		}
	}

	_startPipeline() {
		// Real wall clock: the due gate paces against actual time; only
		// the lead estimator above takes the injectable clock.
		this.extractor = new AudioDataExtractor();
		this.extractor.on('audioData', (data) => this.emit('pcmData', data));
		this.extractor.on('debug', (msg) => this.emit('debug', msg));
		this.gain = new GainTransform(this.volume);

		// Format is fixed by construction — announce once, before data.
		// sampleRate is explicit so the analyzer's ballistics
		// normalization reads one way for both engines (issues/021).
		this.emit('format', { float: false, sampleRate: 44100 });

		// A synchronous constructor throw (speaker native binding failing to
		// open a device, bad options) must not escape play() as an uncaught
		// exception — route it through the same error event as every other
		// sink failure (issues/026) so the track is skipped, not the app.
		try {
			const SinkClass = this.SinkClass ?? loadSpeaker();
			this.sink = new SinkClass({
				channels: 2,
				sampleRate: 44100,
				bitDepth: 16,
				signed: true,
				...(process.env.MIXSHELL_AUDIO_DEVICE && {
					device: process.env.MIXSHELL_AUDIO_DEVICE,
				}),
			});
		} catch (err) {
			this.emit('error', err);
			return false;
		}
		this.sink.on('error', (err) => {
			if (!this.killed) {
				this.emit('error', err);
			}
		});
		return true;
	}

	_spawnChild(seekSeconds) {
		const args = buildFfmpegArgs(this.currentPath, seekSeconds);
		this.emit('debug', `spawn: ffmpeg ${args.join(' ')}`);
		const child = this.spawnFn(ffmpeg.path, args, {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		this.child = child;
		child.on('error', (err) => {
			if (this.child === child && !this.killed) {
				this.emit('error', err);
			}
		});
		child.on('close', (code) => this._onClose(child, code));
		if (child.stderr) {
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', (data) => this._onStderr(data));
		}
		child.stdout.pipe(this.extractor).pipe(this.gain).pipe(this.sink);
	}

	_onClose(child, code) {
		if (this.child !== child) return; // stale child (seek/stop raced)
		this.child = null;
		if (this.killed) return;
		this.playing = false;
		if (code === 0) {
			// The tail still queued in the speaker/device keeps playing for
			// about the learned lead — hold 'ended' so auto-advance waits
			// it out instead of cutting into the next track's start. A
			// stop/seek during the tail cancels the timer via _teardown.
			const delayMs = Math.round(
				(this.leadBytes / PCM_BYTES_PER_SECOND) * 1000,
			);
			if (delayMs <= ANALYSIS_SLICE_MS) {
				this.emit('ended');
			} else {
				this._endedTimer = setTimeout(() => {
					this._endedTimer = null;
					this.emit('ended');
				}, delayMs);
				this._endedTimer.unref();
			}
		} else {
			const err = new Error(`ffmpeg exited with code ${code}`);
			err.stderr = this._stderrBuf;
			this.emit('error', err);
		}
	}

	// stderr carries the `Duration:` line (used only when music-metadata
	// gave 0) and the diagnostics attached to errors. Kept as a capped
	// tail; the Duration regex re-runs on it per chunk (guard prevents
	// re-emits).
	_onStderr(data) {
		this._stderrBuf = (this._stderrBuf + data).slice(-STDERR_BUF_CHARS);
		this._tryDuration(this._stderrBuf);
	}

	_tryDuration(text) {
		const match = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
		if (match) {
			const seconds =
				Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
			if (seconds > 0 && seconds !== this.duration) {
				this.duration = seconds;
				this.emit('durationInfo', seconds);
			}
		}
	}
}
