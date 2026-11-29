import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Transform } from 'node:stream';

import ffmpeg from '@ffmpeg-installer/ffmpeg';

// No top-level `speaker` import: loading the native binding can open ALSA
// and abort the process on device-less systems. It is resolved lazily on
// first real playback; tests inject a fake sink instead. Exported so the
// Player can canary it before the first load (issues/067).
export const loadSpeaker = () => createRequire(import.meta.url)('speaker');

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
// render FPS). The audio path is a plain passthrough; analysis is
// position-addressed (issues/034): a 12ms timer reads the stream at the
// audible position, which is playing wall time by construction — the
// sink queue (the engine's learned `leadBytes`) is exactly the amount by
// which the arrival head runs ahead of the wall clock, so wall time in
// stream coordinates IS what is audible now, no matter how burstily
// bytes arrive. The pool (chunk deque, never concatenated) only has to
// span the arrival head's lead over the read pointer; _trim drops what
// the pointer has passed. Cadence is smooth by construction (gated by
// nothing but the timer) and sync is exact by construction (device and
// wall clocks share a rate; the ppm-level drift is invisible on bars).
// 2048 bytes is a multiple of every PCM stereo frame size (4 or 8
// bytes), so the read grid never splits a sample pair.
const ANALYSIS_SLICE_BYTES = 2048;
const ANALYSIS_SLICE_MS = 12;
// Memory bound, not a pacing gate: the pool normally holds only the
// arrival head's lead over the read pointer (~LEAD_MAX_MS at worst); the
// cap only matters if the pointer stalls (bars are cosmetic and must not
// hold memory forever).
const ANALYSIS_MAX_POOL_BYTES = PCM_BYTES_PER_SECOND * 3;

// Sink-latency sync (issues: visualizer ~1s ahead of the audio). The
// audible output lags the decode tap by everything buffered downstream —
// stream pipe highWaterMarks, the speaker's queue, the device buffer —
// which varies per machine/audio setup. The engine measures that lead
// directly (raw byte position minus wall-clock playing time) and uses it
// for the position clock and the 'ended' tail delay. The analysis tap
// needs no correction: reading at playing wall time already reads what
// is audible now, because the lead is by definition how far the arrival
// head is ahead of the wall clock (issues/034).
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

// The speaker binding reports device-open failures with the code it passes
// to napi_throw_error (both the initialize and open paths use ERR_OPEN);
// write-phase errors carry a different code. The Player uses the tag to
// fall back to the system default device instead of skipping through the
// queue (issues/047).
function isSinkOpenError(err) {
	return err?.code === 'ERR_OPEN';
}

export class AudioDataExtractor extends Transform {
	constructor({ now = Date.now } = {}) {
		super();
		this._chunks = [];
		this._bytes = 0;
		this._timer = null;
		this._now = now;
		// Playing wall clock — the read pointer's drive. Accumulates only
		// while unpaused (hold()/resumeClock() bracket engine pauses), so
		// reads never run ahead of what is audible.
		this._accMs = 0;
		this._startedAt = null;
		// Stream-coordinate counters: _inBytes arrived, _readPtr handed to
		// analysis. _readPtr is monotonic — lead moves and clock quirks
		// can never make it regress (a regression would duplicate
		// material; a skip just loses a few ms of bars). (Not `_read`:
		// that name is stream-machinery internal.)
		this._inBytes = 0;
		this._readPtr = 0;
	}

	// Freeze the read clock (engine paused): analysis cadence holds with
	// the audio instead of running ahead during silence.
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
		this._inBytes += chunk.length;
		this._trim();
		if (!this._timer) {
			this._timer = setInterval(() => this._drain(), ANALYSIS_SLICE_MS);
			this._timer.unref();
		}
		callback();
	}

	// Drop material the read pointer has passed; fall back to the
	// absolute cap if the pointer stalls. Keeps the pool base at/below
	// _readPtr, which is the invariant _gather relies on.
	_trim() {
		const keep = Math.max(
			this._readPtr,
			this._inBytes - ANALYSIS_MAX_POOL_BYTES,
		);
		let excess = keep - (this._inBytes - this._bytes);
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
		// Read target = the audible position in stream coordinates:
		// playing wall time, rounded down to the 2048-byte read grid,
		// clamped to what has actually arrived (slow decode or a cold
		// first burst: read what exists now, catch up on later ticks —
		// never wait, never skip). One gathered chunk per tick; a stalled
		// event loop widens the next chunk and the analyzer's
		// wall-time-normalized ballistics absorb the lump.
		const target = Math.min(
			Math.floor(
				((this._elapsedMs / 1000) * PCM_BYTES_PER_SECOND) /
					ANALYSIS_SLICE_BYTES,
			) * ANALYSIS_SLICE_BYTES,
			Math.floor(this._inBytes / ANALYSIS_SLICE_BYTES) * ANALYSIS_SLICE_BYTES,
		);
		if (target > this._readPtr) {
			this.emit('audioData', this._gather(this._readPtr, target));
			this._readPtr = target;
		}
	}

	// Gather stream range [from, to) from the deque as one buffer.
	// Whole-chunk and view cases allocate nothing; only a range spanning
	// chunk boundaries allocates (read-sized, a few KB). _trim keeps the
	// pool base at/below _readPtr, so from is always inside the pool.
	_gather(from, to) {
		let skip = Math.max(0, from - (this._inBytes - this._bytes));
		let need = to - from;
		const parts = [];
		for (let i = 0; need > 0 && i < this._chunks.length; i++) {
			const chunk = this._chunks[i];
			if (skip >= chunk.length) {
				skip -= chunk.length;
				continue;
			}
			const take = Math.min(need, chunk.length - skip);
			parts.push(
				skip === 0 && take === chunk.length
					? chunk
					: chunk.subarray(skip, skip + take),
			);
			need -= take;
			skip = 0;
		}
		return parts.length === 1 ? parts[0] : Buffer.concat(parts);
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
			out.writeInt16LE(sample > 32767 ? 32767 : Math.max(sample, -32768), i);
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
// so the position clock and the 'ended' tail match what is heard. The
// analysis tap reads at playing wall time, which is the audible position
// by the same identity (issues/034).
export class FFmpegEngine extends EventEmitter {
	constructor({
		spawnFn = nodeSpawn,
		Speaker: SinkClass,
		device,
		now = Date.now,
	} = {}) {
		super();
		this.spawnFn = spawnFn;
		this.SinkClass = SinkClass;
		// Output device (issues/042): resolved by the Player (config
		// `audioDevice`, MIXSHELL_AUDIO_DEVICE override) — undefined opens
		// the backend default.
		this.device = device;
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
	// leadBytes — the position clock and the 'ended' tail — in
	// LEAD_UPDATE_BYTES steps. The analysis tap needs no lead: it reads at
	// playing wall time, which is the audible position by the same
	// identity (issues/034). Learned value survives tracks and seeks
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
			this.emit(
				'debug',
				`sync lead: ${Math.round((bytes / PCM_BYTES_PER_SECOND) * 1000)}ms`,
			);
		}
	}

	_startPipeline() {
		// Real wall clock: the analysis reader reads at playing wall time;
		// only the lead estimator above takes the injectable clock.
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
		this.emit(
			'debug',
			`sink open: device=${this.device ?? '(none → backend default)'}`,
		);
		try {
			const SinkClass = this.SinkClass ?? loadSpeaker();
			this.sink = new SinkClass({
				channels: 2,
				sampleRate: 44100,
				bitDepth: 16,
				signed: true,
				...(this.device && { device: this.device }),
			});
		} catch (err) {
			// Tag open failures with the selected device (issues/047) so the
			// Player can fall back to the system default instead of
			// skipping the queue track by track.
			err.device = this.device;
			// An absent native binding (issues/067) reaches here when the
			// Player preflight canary was bypassed — never leave a bare
			// MODULE_NOT_FOUND stack as the user's only clue.
			if (err.code === 'MODULE_NOT_FOUND' && /speaker/.test(err.message)) {
				err.message =
					'Speaker audio module unavailable — WebAudio output will be used. See README → Troubleshooting. ' +
					err.message;
			}
			this.emit('error', err);
			return false;
		}
		this.sink.on('error', (err) => {
			if (this.killed) return;
			this.emit('debug', `sink error: ${err?.code ?? '-'}: ${err?.message}`);
			if (isSinkOpenError(err)) err.device = this.device;
			this.emit('error', err);
		});
		this.emit('debug', 'sink opened OK');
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
