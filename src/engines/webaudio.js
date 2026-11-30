import { EventEmitter } from 'node:events';
import { readFile as nodeReadFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// No top-level import of `node-web-audio-api`: it is an optional dependency
// with a native binding, and importing it can fail on platforms without a
// prebuilt binary. Resolved lazily on first play; a failure surfaces as an
// engine 'error' event (the track is skipped with a hint, not a crash).
const loadWebAudio = () => createRequire(import.meta.url)('node-web-audio-api');

// Analysis tap. The whole file is decoded into an AudioBuffer, so the tap
// reads the decoded samples directly at the playback position — a wall-clock
// timer slices out whatever audio elapsed since the last tick (capped, so a
// stalled event loop skips stale audio instead of lagging the bars forever),
// interleaves L/R and emits float32 PCM. This mirrors the ffmpeg engine's
// AudioDataExtractor cadence (~86 updates/sec) so the visualizer ballistics
// transfer without recalibration.
const TAP_TICK_MS = 12;
const TAP_MAX_LAG_SECONDS = 0.25;

// node-web-audio-api's AudioContext constructor throws DeviceNotAvailable on
// systems without an output device and does not document a sampleRate
// fallback, so the 44100 request degrades to the device default.
const PREFERRED_SAMPLE_RATE = 44100;

// decodes at the context rate; duration = buffer.duration is sample-exact.
export class WebAudioEngine extends EventEmitter {
	constructor({
		loadModule = loadWebAudio,
		readFile = nodeReadFile,
		device,
	} = {}) {
		super();
		this.loadModule = loadModule;
		this.readFile = readFile;
		// Accepted but unusable (issues/042): web-audio-api-rs has no device
		// selection — a configured device only earns the debug note below.
		this.device = device;

		this.audio = null; // { AudioContext, AudioBufferSourceNode, GainNode }
		this.context = null;
		this.source = null;
		this.gain = null;
		this.buffer = null;
		this.currentPath = null;

		this.volume = 1;
		this.playing = false;
		this.paused = false;
		this.duration = 0;

		// Incremented on every stop/seek/restart: closures from a previous
		// generation (decode, source onended, decode-completion) compare and
		// drop themselves when stale.
		this.epoch = 0;

		// Where the current source was started: position =
		// context.currentTime - startedAtTime + startOffset.
		this.startedAtTime = 0;
		this.startOffset = 0;
		// Position snapshot while suspended (currentTime is frozen, but the
		// snapshot makes pause/resume/seek arithmetic synchronous).
		this.pausedPos = 0;
		// Set when seek() targeted a suspended context: resume() must
		// restart the source at pausedPos (a plain resume keeps it).
		this.seekedWhilePaused = false;
		// seek() that arrives before decode completes (Player applies a
		// session-resume position right after play()) lands here.
		this.pendingSeek = null;

		this.tapTimer = null;
		this.tapPos = 0;
		this.deviceNoteShown = false;
	}

	get position() {
		if (!this.playing || !this.context) return 0;
		if (this.paused) return this.pausedPos;
		if (!this.duration) return this.startOffset;
		return Math.min(
			this.duration,
			this.context.currentTime - this.startedAtTime + this.startOffset,
		);
	}

	setVolume(volume) {
		this.volume = Math.max(0, Math.min(1, volume));
		if (this.gain) {
			this.gain.gain.value = this.volume;
		}
		return this.volume;
	}

	play(track) {
		// Synchronous state flip: Player marks isPlaying right after play()
		// returns and must not disagree with the engine while the decode
		// promise is in flight. Decode failure surfaces later as 'error'.
		this.currentPath = track.path;
		this.epoch++;
		const epoch = this.epoch;
		this.playing = true;
		this.paused = false;
		this.buffer = null;
		this.duration = 0;
		this.startedAtTime = 0;
		this.startOffset = 0;
		this.pausedPos = 0;
		this.pendingSeek = null;
		this.tapPos = 0;

		this._decodeCurrent(epoch);
	}

	async _decodeCurrent(epoch) {
		try {
			this._ensureContext();
			if (epoch !== this.epoch) return;

			const bytes = await this.readFile(this.currentPath);
			if (epoch !== this.epoch) return;
			const ab = bytes.buffer.slice(
				bytes.byteOffset,
				bytes.byteOffset + bytes.byteLength,
			);

			this.emit('debug', `webaudio: decoding ${this.currentPath}`);
			const decoded = await this.context.decodeAudioData(ab);
			if (epoch !== this.epoch) return;

			this.buffer = decoded;
			this.duration = decoded.duration;
			this.emit('durationInfo', this.duration);
			this._startSource(epoch, this.pendingSeek ?? 0);
			this.pendingSeek = null;
			this._startTap();
		} catch (err) {
			if (epoch !== this.epoch) return;
			this.playing = false;
			this.emit('error', err);
		}
	}

	_ensureContext() {
		if (this.context) {
			// stop() parked it. Unconditional: `state` still reads 'running'
			// until that suspend lands, and the two apply in order.
			this.context.resume();
			return;
		}
		this.audio = this.loadModule();
		if (this.device && !this.deviceNoteShown) {
			this.deviceNoteShown = true;
			this.emit(
				'debug',
				'webaudio: device selection unsupported (no device selection in web-audio-api-rs) — using default output',
			);
		}
		const { AudioContext } = this.audio;
		try {
			this.context = new AudioContext({
				sampleRate: PREFERRED_SAMPLE_RATE,
				latencyHint: 'playback',
			});
		} catch {
			// Device may not accept 44100 (or lack it entirely — the second
			// attempt then throws for real and routes to 'error').
			this.context = new AudioContext({ latencyHint: 'playback' });
		}
		this.gain = new this.audio.GainNode(this.context);
		this.gain.gain.value = this.volume;
		this.gain.connect(this.context.destination);
		this.emit('format', {
			float: true,
			sampleRate: this.context.sampleRate,
		});
		this.emit('debug', `webaudio: context ${this.context.sampleRate}Hz`);
	}

	// stop the current source and start a fresh one at `offset`. The epoch
	// bump is the caller's job (it distinguishes our own kills from natural
	// ends in onended).
	_startSource(epoch, offset) {
		this._stopSource();
		const source = new this.audio.AudioBufferSourceNode(this.context);
		source.buffer = this.buffer;
		source.connect(this.gain);
		this.source = source;
		this.startedAtTime = this.context.currentTime;
		this.startOffset = offset;
		source.onended = () => this._onSourceEnded(epoch);
		source.start(0, offset);
	}

	_stopSource() {
		if (!this.source) return;
		const source = this.source;
		this.source = null;
		source.onended = null;
		try {
			source.stop();
		} catch {
			// start() not called yet / already stopped — nothing to do.
		}
	}

	// Natural end only: every programmatic stop/seek bumped the epoch before
	// killing the source, so a live epoch here means the buffer played out.
	_onSourceEnded(epoch) {
		if (epoch !== this.epoch || !this.playing) return;
		this._stopTap();
		this.paused = false;
		this.playing = false;
		this.emit('ended');
	}

	pause() {
		if (!this.playing || this.paused || !this.context) return;
		this.pausedPos = this.position;
		this.paused = true;
		this.context.suspend();
	}

	resume() {
		if (!this.playing || !this.paused || !this.context) return;
		this.paused = false;
		this.context.resume();
		// A seek while suspended moved pausedPos away from where the source
		// actually sits — restart the source at the target. A plain resume
		// keeps the source (currentTime froze with the context, so the
		// position relationship survives suspension untouched).
		if (this.seekedWhilePaused) {
			this.seekedWhilePaused = false;
			this.epoch++;
			this._startSource(this.epoch, this.pausedPos);
		}
	}

	// Clamp to [0, duration] happens in Player.seek (it knows the metadata
	// duration). Before the decode has finished, the target is stashed and
	// applied when the source starts (Player applies a session-resume seek
	// immediately after play()).
	seek(seconds) {
		if (!this.playing) return;
		// The tap re-anchors on both paths so the next tick doesn't read
		// across the seek jump.
		this.tapPos = seconds;
		if (!this.buffer) {
			this.pendingSeek = seconds;
			this.pausedPos = seconds;
			return;
		}
		this.epoch++;
		if (this.paused) {
			this.pausedPos = seconds;
			this.seekedWhilePaused = true;
			return;
		}
		this._startSource(this.epoch, seconds);
	}

	stop() {
		this.epoch++;
		this._stopSource();
		this._stopTap();
		this.buffer = null;
		this.playing = false;
		this.paused = false;
		// Park the context: freezes the cpal render loop while idle; play()
		// resumes it. Suspending also freezes currentTime, which keeps the
		// position math consistent across idle periods.
		if (this.context && this.context.state === 'running') {
			this.context.suspend();
		}
	}

	// ---- analysis tap ----

	_startTap() {
		this._stopTap();
		this.tapPos = this.position;
		this.tapTimer = setInterval(() => this._tapTick(), TAP_TICK_MS);
		this.tapTimer.unref();
	}

	_stopTap() {
		if (this.tapTimer) {
			clearInterval(this.tapTimer);
			this.tapTimer = null;
		}
	}

	_tapTick() {
		if (!this.playing || this.paused || !this.buffer) return;
		const pos = this.position;
		const rate = this.context.sampleRate;
		let frames = Math.floor(pos * rate) - Math.floor(this.tapPos * rate);
		if (frames <= 0) return;
		// A stalled event loop must skip stale audio, not lag the bars
		// forever (same trade as the ffmpeg extractor's staleness cap).
		const maxLag = Math.ceil(rate * TAP_MAX_LAG_SECONDS);
		if (frames > maxLag) {
			this.tapPos = pos - maxLag / rate;
			frames = maxLag;
		}
		const startFrame = Math.floor(this.tapPos * rate);
		const available = Math.max(0, this.buffer.length - startFrame);
		if (available <= 0) return;
		frames = Math.min(frames, available);

		const channels = Math.min(2, this.buffer.numberOfChannels);
		const interleaved = new Float32Array(frames * 2);
		const scratch = new Float32Array(frames);
		for (let ch = 0; ch < channels; ch++) {
			this.buffer.copyFromChannel(scratch, ch, startFrame);
			for (let i = 0; i < frames; i++) {
				interleaved[i * 2 + ch] = scratch[i];
			}
		}
		this.emit('pcmData', Buffer.from(interleaved.buffer));
		this.tapPos = this.tapPos + frames / rate;
	}
}
