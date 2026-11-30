import { EventEmitter } from 'node:events';

import { loadSpeaker } from '../engines/ffmpeg.js';
import { createAudioEngine } from '../engines/index.js';
import { markDeviceBroken, probeDevice } from '../utils/audioDevices.js';
import { readMetadata } from '../utils/id3.js';

// Effective output device (issues/042): MIXSHELL_AUDIO_DEVICE overrides the
// config so test/CLI workflows keep working; null/undefined = system default.
function resolveDevice(config) {
	return process.env.MIXSHELL_AUDIO_DEVICE ?? config.get('audioDevice');
}

export class Player extends EventEmitter {
	constructor(
		playlist,
		config,
		analyzer = null,
		{ probeDevice: probe, speakerLoader = loadSpeaker } = {},
	) {
		super();
		this.playlist = playlist;
		this.config = config;
		this.engineName = config.get('audioEngine');
		this.device = resolveDevice(config);
		// Device gate (issues/047): play-time probe of the resolved device,
		// injectable for tests.
		this._probe = probe ?? probeDevice;
		// Optional native sink (issues/067): injectable for tests; the real
		// loader throws MODULE_NOT_FOUND when speaker failed to build.
		this._speakerLoader = speakerLoader;
		// speaker load canary: the native binding probes the literal ALSA
		// "default" at require time and SIGABRTs the process when that open
		// fails — regardless of the device we would then hand it. Canary
		// "default" once before the first ffmpeg-engine speaker load;
		// unusable → the webaudio engine takes over for the session.
		this._forcedEngine = null;
		this._defaultChecked = false;
		// One deviceUnavailable toast per id per session.
		this._deviceToasted = new Set();
		this.engine = createAudioEngine(this.engineName, { device: this.device });
		this.isPlaying = false;
		this.isPaused = false;
		// Between one track's stop and the next one's start: the metadata
		// read and device probe in play() are async, and nothing is playing
		// meanwhile. `isActive` covers the gap, so the UI keeps the track's
		// art, status and seek row up instead of flashing the idle splash.
		this.isChanging = false;
		this.volume = config.get('volume');
		this.metadata = null;
		this.duration = 0;
		this.analyzer = analyzer;
		// Mute (issues/029): engine gain goes to 0 directly — never through
		// setVolume, which would persist 0 into the config (issues/027 owns
		// volume persistence; mute itself does not survive a restart).
		this.muted = false;
		this.preMuteVolume = null;
		// Session resume (issues/027): stored position for the restored
		// track, applied on its first play — restoring never starts audio.
		this.pendingResume = null;
		this.volumeSaveTimer = null;
		// Error resilience (issues/026): consecutive decode failures in one
		// auto-advance chain. Reset on first engine data (a track that
		// proved itself) and on user-driven track changes.
		this.failCount = 0;

		this.engine.setVolume(this.volume);

		// Elapsed time reads the engine's PCM byte counter — no drift while
		// the event loop stalls, frozen by construction while paused.
		this.timer = setInterval(() => {
			if (this.isPlaying && !this.isPaused) {
				this.emit('timeUpdate', this.engine.position, this.duration);
			}
		}, 1000);

		this.bindEngine();

		// Listen for playlist track changes
		this.playlist.on('trackChanged', () => {
			if (this.isPlaying) {
				this.stop({ changing: true });
				this.play();
			}
		});

		// Listen for the first track being added
		this.playlist.on('firstTrackQueued', () => {
			if (config.get('play_when_first_track_queued')) {
				this.play();
			}
		});
	}

	// Rebuild the engine when the audioEngine config value changed since
	// the current one was built (issues/021) — or when the output device
	// changed (issues/042), same next-play contract, no live sink re-open.
	// Called from play() — a switch takes effect on the next play, never
	// mid-track (a paused track keeps its engine until the next full play).
	// The old engine is idle by then (play() never swaps while isPaused),
	// so dropping its listeners cannot strand events.
	ensureEngine(device = resolveDevice(this.config)) {
		const name = this._forcedEngine ?? this.config.get('audioEngine');
		if (this.engineName === name && this.device === device) return;
		this.stop({ changing: this.isChanging });
		this.engine.removeAllListeners();
		this.engineName = name;
		this.device = device;
		this.engine = createAudioEngine(name, { device });
		// Mute state rides the swap: the fresh engine must inherit the
		// effective (post-mute) volume, not the persisted level.
		this.engine.setVolume(this.muted ? 0 : this.volume);
		this.bindEngine();
		this.emit(
			'debug',
			`Audio engine: ${name}${device ? ` (device: ${device})` : ''}`,
		);
	}

	// Pre-play device gate (issues/047): an unplayable configured device
	// must never reach the speaker backend — the ALSA library prints open
	// errors straight to the terminal, ruining the TUI. Probed once per id
	// (module-level cache, poisoned at runtime by open failures); ffmpeg
	// only, since webaudio has no device selection. Broken → null (system
	// default for this play) + one toast per id per session; undefined (no
	// configured device) keeps ensureEngine's own synchronous resolution.
	// speaker load canary (see _forcedEngine in the constructor): the
	// binding's get_formats() opens the literal "default" device at require
	// time and reads a NULL pcm when that open fails — an uncatchable
	// SIGABRT that kills the app, whichever device was selected. Canary
	// "default" once per session before the first speaker load; unusable →
	// the ffmpeg engine cannot run on that system, so force the webaudio
	// engine for the session and announce it (engineFallback event).
	async _ensureSpeakerLoadable() {
		const name = this._forcedEngine ?? this.config.get('audioEngine');
		if (name !== 'ffmpeg' || this._defaultChecked) return;
		this._defaultChecked = true;
		const ok = await this._probe('default');
		if (!ok) {
			this._forcedEngine = 'webaudio';
			this.emit(
				'debug',
				'audio: system default unusable — speaker load would abort; using webaudio for this session',
			);
			this.emit('engineFallback', 'ffmpeg');
			return;
		}
		// The ALSA probe passed, so loading the binding cannot SIGABRT.
		// A failed optional build (issues/067) is the other reason ffmpeg
		// cannot run — fall back the same way, with a reason for the toast.
		try {
			this._speakerLoader();
		} catch {
			this._forcedEngine = 'webaudio';
			this.emit(
				'debug',
				'audio: speaker module unavailable — using webaudio for this session',
			);
			this.emit('engineFallback', 'ffmpeg', 'speaker-unavailable');
		}
	}

	async _resolveDeviceForPlay() {
		const raw = resolveDevice(this.config);
		const name = this._forcedEngine ?? this.config.get('audioEngine');
		if (!raw || name !== 'ffmpeg') {
			this.emit(
				'debug',
				`device gate: raw=${raw ?? '(null=default)'} probe skipped`,
			);
			return raw;
		}
		const ok = await this._probe(raw);
		this.emit('debug', `device gate: raw=${raw} probed=${ok}`);
		if (ok) return raw;
		this._notifyDeviceUnavailable(raw);
		return null;
	}

	// Toasts an unavailable device id once per session (debug line every
	// time): the pre-play gate (issues/047) and the runtime sink open
	// failure below both land here. Also clears the config-sourced
	// preference so the settings row shows what actually plays — a
	// MIXSHELL_AUDIO_DEVICE override is session-only and must not rewrite
	// the user's config. The play() retry re-resolves to the default.
	_notifyDeviceUnavailable(id) {
		if (
			!process.env.MIXSHELL_AUDIO_DEVICE &&
			resolveDevice(this.config) === id
		) {
			this.config.set('audioDevice', null);
			this.config.save();
		}
		this.emit('debug', `audio device unavailable, using default: ${id}`);
		if (!this._deviceToasted.has(id)) {
			this._deviceToasted.add(id);
			this.emit('deviceUnavailable', id);
		}
	}

	// One engine instance, reused across tracks: volume and wiring survive
	// stop()/play() cycles by construction.
	bindEngine() {
		this.engine.on('pcmData', (data) => {
			// First decoded bytes: the child proved itself, so the track is
			// readable — the failure chain ends here (issues/026). This is
			// the reset anchor, not the 'play' event, which fires before the
			// engine has produced anything.
			this.failCount = 0;
			if (this.analyzer) {
				this.analyzer.process(data);
			}
		});
		this.engine.on('format', (format) => {
			this.emit('debug', `Audio format: ${JSON.stringify(format)}`);
			if (this.analyzer) {
				this.analyzer.setFormat(format);
			}
		});
		this.engine.on('ended', () => {
			this.stop({ changing: true });
			// auto=true: repeat 'one' replays the same track here instead
			// of advancing (issues/037).
			const nextTrack = this.playlist.next(true);
			if (nextTrack) {
				this.play();
			} else {
				this.stop();
			}
		});
		this.engine.on('durationInfo', (seconds) => {
			// Only fills in when metadata didn't provide a duration.
			if (this.duration === 0) {
				this.duration = seconds;
			}
		});
		// Engine errors are playback failures, not process faults: report the
		// track and advance, keeping the app alive (issues/026). The
		// controller's last-resort handler only sees non-playback errors.
		this.engine.on('error', (err) => {
			// Selected-device open failure (issues/047): poison the probe
			// cache, toast once, and retry the same track on the system
			// default (play() stops the dead pipeline itself). The retry
			// resolves no device, so a default-device failure falls through
			// to the ordinary skipFailed chain — no loop.
			if (err.device) {
				markDeviceBroken(err.device);
				this._notifyDeviceUnavailable(err.device);
				this.play();
				return;
			}
			this.skipFailed(err);
		});
		this.engine.on('debug', (msg) => this.emit('debug', msg));
	}

	get position() {
		return this.engine.position;
	}

	// A track is playing, paused, or about to start.
	get isActive() {
		return this.isPlaying || this.isChanging;
	}

	async play() {
		if (this.isPaused) {
			return this.resume();
		}

		// Engine switch lands here (issues/021): the paused-tracked early
		// return above keeps a paused track on its own engine.
		await this._ensureSpeakerLoadable();
		const device = await this._resolveDeviceForPlay();
		this.ensureEngine(device);

		// Stop any current playback
		const track = this.playlist.current;
		this.stop({ changing: this.isActive && Boolean(track) });
		if (!track) return;

		try {
			this.metadata = await readMetadata(track.path);
			this.emit('metadataUpdate', this.metadata);

			this.duration = this.metadata.duration || 0;

			this.engine.play(track);

			this.isPlaying = true;
			this.isPaused = false;

			// First play of a restored track: jump to the stored position
			// once via the engine's seek respawn (issues/027). Any other
			// track invalidates the pending position.
			const resume = this.pendingResume;
			this.pendingResume = null;
			const resumed = resume?.path === track.path;
			if (resumed) this.seek(resume.position);

			this.isChanging = false;
			this.emit('play', track, { resume: resumed });
		} catch (error) {
			// Metadata/decode failure is a bad track, not a dead app
			// (issues/026) — skip it like any engine error.
			this.skipFailed(error);
		}
	}

	pause() {
		if (!this.isPlaying || this.isPaused) return;
		this.engine.pause();
		this.isPaused = true;
		this.emit('pause');
	}

	resume() {
		if (!this.isPlaying || !this.isPaused) return;
		this.engine.resume();
		this.isPaused = false;
		this.emit('resume');
	}

	// `changing`: another track starts right after (see isChanging).
	stop({ changing = false } = {}) {
		this.engine.stop();
		this.isPlaying = false;
		this.isPaused = false;
		this.isChanging = changing;
		this.emit('stop');
	}

	togglePlayPause() {
		if (!this.isPlaying) {
			this.play();
		} else if (this.isPaused) {
			this.resume();
		} else {
			this.pause();
		}
	}

	next() {
		// User-driven skip: a fresh track selection ends any failure chain
		// (issues/026) — "consecutive" counts only auto-advances.
		this.failCount = 0;
		const nextTrack = this.playlist.next();
		if (nextTrack && this.isPlaying) {
			this.stop({ changing: true });
			this.play();
		}
	}

	previous() {
		this.failCount = 0;
		const previousTrack = this.playlist.previous();
		if (previousTrack && this.isPlaying) {
			this.stop({ changing: true });
			this.play();
		}
	}

	// A track failed to decode or play (issues/026): report it and advance
	// exactly as if it had ended — repeat-off stops at the queue end, never
	// wrapping. Consecutive failures across the whole queue stop playback
	// with a count instead of cycling under repeat.
	skipFailed(err) {
		const track = this.playlist.current;
		const wasPlaying = this.isPlaying;
		this.stop({ changing: wasPlaying });
		this.failCount++;
		this.emit('trackError', track, err);
		const cap = this.playlist.length;
		if (this.failCount >= cap) {
			if (this.isChanging) this.stop();
			this.emit('playbackStalled', this.failCount);
			return;
		}
		const nextTrack = this.playlist.next();
		if (nextTrack && wasPlaying) {
			this.play();
		} else if (this.isChanging) {
			this.stop();
		}
	}

	seek(seconds) {
		if (!this.isPlaying) return;
		const max = this.duration > 0 ? this.duration : seconds;
		const clamped = Math.max(0, Math.min(seconds, max));
		this.engine.seek(clamped);
		// MPRIS needs the discontinuity signal (issues/029); the UI ignores it.
		this.emit('seek', clamped);
		// Immediate update so the display responds on the keypress. The
		// clamped target, not engine.position: right after the respawn the
		// engine's position still sits below the target while the sink
		// refills (the lead correction is already baked into it).
		this.emit('timeUpdate', clamped, this.duration);
	}

	setVolume(level) {
		// Volume should be between 0 and 1
		this.volume = Math.max(0, Math.min(1, level));
		// Any explicit volume change lifts the mute (issues/029) — the new
		// level is the user's intent, and the engine is set to it below.
		if (this.muted) {
			this.muted = false;
			this.preMuteVolume = null;
			this.emit('muteChange', false);
		}
		this.engine.setVolume(this.volume);
		// Persist (issues/027): update the config immediately, debounce the
		// disk write — volume keys fire in bursts.
		this.config.set('volume', this.volume);
		if (this.volumeSaveTimer) clearTimeout(this.volumeSaveTimer);
		this.volumeSaveTimer = setTimeout(() => {
			this.volumeSaveTimer = null;
			this.config.save();
		}, 500);
		this.emit('volumeChange', this.volume);
		return this.volume;
	}

	// Mute stores the pre-mute volume and applies the silence directly to
	// the engine gain, keeping config (persisted volume) and MPRIS Volume
	// (muted ? 0 : volume) consistent in both directions.
	setMuted(muted) {
		if (muted === this.muted) return this.muted;
		this.muted = muted;
		if (muted) {
			this.preMuteVolume = this.volume;
			this.engine.setVolume(0);
		} else {
			this.engine.setVolume(this.preMuteVolume ?? this.volume);
			this.preMuteVolume = null;
		}
		this.emit('muteChange', this.muted);
		return this.muted;
	}

	toggleMuted() {
		return this.setMuted(!this.muted);
	}

	cleanup() {
		if (this.volumeSaveTimer) {
			clearTimeout(this.volumeSaveTimer);
			this.config.save();
		}
		clearInterval(this.timer);
		this.stop();
	}
}
