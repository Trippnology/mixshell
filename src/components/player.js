import { EventEmitter } from 'node:events';

import { createAudioEngine } from '../engines/index.js';
import { readMetadata } from '../utils/id3.js';

export class Player extends EventEmitter {
	constructor(playlist, config) {
		super();
		this.playlist = playlist;
		this.config = config;
		this.engine = createAudioEngine(config.get('audioEngine'));
		this.isPlaying = false;
		this.isPaused = false;
		this.volume = config.get('volume');
		this.metadata = null;
		this.duration = 0;
		this.analyzer = null;
		// Mute (issues/029): engine gain goes to 0 directly — never through
		// setVolume, which would persist 0 into the config (issues/027 owns
		// volume persistence; mute itself does not survive a restart).
		this.muted = false;
		this.preMuteVolume = null;
		// Session resume (issues/027): stored position for the restored
		// track, applied on its first play — restoring never starts audio.
		this.pendingResume = null;
		this.volumeSaveTimer = null;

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
				this.stop();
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

	// One engine instance, reused across tracks: volume and wiring survive
	// stop()/play() cycles by construction.
	bindEngine() {
		this.engine.on('pcmData', (data) => {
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
			this.emit('trackEnded');
			this.stop();
			const nextTrack = this.playlist.next();
			if (nextTrack) {
				this.play();
			}
		});
		this.engine.on('durationInfo', (seconds) => {
			// Only fills in when metadata didn't provide a duration.
			if (this.duration === 0) {
				this.duration = seconds;
			}
		});
		this.engine.on('error', (err) => {
			this.emit('error', err);
			this.stop();
		});
		this.engine.on('debug', (msg) => this.emit('debug', msg));
	}

	get position() {
		return this.engine.position;
	}

	setAnalyzer(analyzer) {
		this.analyzer = analyzer;
	}

	async play() {
		if (this.isPaused) {
			return this.resume();
		}

		// Stop any current playback
		this.stop();

		const track = this.playlist.current;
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

			this.emit('play', track, { resume: resumed });
		} catch (error) {
			this.emit('error', error);
			this.stop();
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

	stop() {
		this.engine.stop();
		this.isPlaying = false;
		this.isPaused = false;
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
		const nextTrack = this.playlist.next();
		if (nextTrack && this.isPlaying) {
			this.stop();
			this.play();
		}
	}

	previous() {
		const previousTrack = this.playlist.previous();
		if (previousTrack && this.isPlaying) {
			this.stop();
			this.play();
		}
	}

	seek(seconds) {
		if (!this.isPlaying) return;
		const max = this.duration > 0 ? this.duration : seconds;
		const clamped = Math.max(0, Math.min(seconds, max));
		this.engine.seek(clamped);
		// MPRIS needs the discontinuity signal (issues/029); the UI ignores it.
		this.emit('seek', clamped);
		// Immediate update so the display responds on the keypress.
		this.emit('timeUpdate', this.engine.position, this.duration);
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
