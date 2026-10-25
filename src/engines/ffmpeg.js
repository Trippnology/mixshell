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
// queue here and a wall-clock timer drains one 2048-byte slice per ~12ms,
// giving the visualizer an even ~86 updates/sec regardless of arrival
// pattern (spectrum bins themselves refresh at the window rate,
// sampleRate/fftSize ≈ 43Hz at medium — bass resolution needs the long
// window). 2048 bytes is a multiple of every PCM stereo frame size (4 or
// 8 bytes), so a slice never splits a sample pair.
const ANALYSIS_SLICE_BYTES = 2048;
const ANALYSIS_SLICE_MS = 12;
const ANALYSIS_MAX_PENDING = PCM_BYTES_PER_SECOND; // 1s staleness cap

export class AudioDataExtractor extends Transform {
	constructor() {
		super();
		this._pending = Buffer.alloc(0);
		this._timer = null;
	}

	_transform(chunk, _encoding, callback) {
		this.push(chunk);
		this._pending = this._pending.length
			? Buffer.concat([this._pending, chunk])
			: chunk;
		const overflow = this._pending.length - ANALYSIS_MAX_PENDING;
		if (overflow > 0) {
			// Drop the stalest audio: bars are cosmetic and must not lag
			// forever if arrivals outpace the timer.
			this._pending = this._pending.subarray(
				this._pending.length - ANALYSIS_MAX_PENDING,
			);
		}
		if (!this._timer) {
			this._timer = setInterval(() => this._drainSlice(), ANALYSIS_SLICE_MS);
			this._timer.unref();
		}
		callback();
	}

	_drainSlice() {
		if (this._pending.length < ANALYSIS_SLICE_BYTES) return;
		this.emit('audioData', this._pending.subarray(0, ANALYSIS_SLICE_BYTES));
		this._pending = this._pending.subarray(ANALYSIS_SLICE_BYTES);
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
// Position = (seek offset + post-gain bytes pushed) ÷ byte rate — no wall
// clock anywhere; backpressure freezes the count while paused.
export class FFmpegEngine extends EventEmitter {
	constructor({ spawnFn = nodeSpawn, Speaker: SinkClass } = {}) {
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
	}

	get position() {
		const bytes = this.seekOffsetBytes + (this.gain?.bytesPushed ?? 0);
		return bytes / PCM_BYTES_PER_SECOND;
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
		this.paused = true;
	}

	resume() {
		if (!this.playing || !this.paused) return;
		if (this.child?.stdout) {
			this.child.stdout.pipe(this.extractor);
		}
		this.gain.pipe(this.sink);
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
		// Pipeline failure (sink constructor throw) emits 'error' and aborts
		// the track — no child is spawned for a pipeline that cannot play.
		if (!this._startPipeline()) return;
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

	_startPipeline() {
		this.extractor = new AudioDataExtractor();
		this.extractor.on('audioData', (data) => this.emit('pcmData', data));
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
			this.emit('ended');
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
