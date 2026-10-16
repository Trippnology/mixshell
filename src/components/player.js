import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { Transform } from 'node:stream';

import lame from '@suldashi/lame';
import Speaker from 'speaker';

import { readMetadata } from '../utils/id3.js';

// Audio data extractor transform stream
class AudioDataExtractor extends Transform {
	constructor() {
		super({ readableObjectMode: true });
	}

	_transform(chunk, _encoding, callback) {
		// The speaker gets the full chunk, but analysis gets ~23ms slices:
		// the decoder buffers ~0.4s per chunk, which would quantize the
		// visualizer to ~2.4 data updates/sec — steppy bars no matter the
		// render FPS. 4096 bytes is a multiple of every PCM stereo frame
		// size (4 or 8 bytes), so a slice never splits a sample pair.
		this.push(chunk);
		for (let i = 0; i < chunk.length; i += 4096) {
			this.emit(
				'audioData',
				chunk.subarray(i, Math.min(i + 4096, chunk.length)),
			);
		}
		callback();
	}
}

export class Player extends EventEmitter {
	constructor(playlist, config) {
		super();
		this.playlist = playlist;
		this.decoder = null;
		this.speaker = null;
		this.stream = null;
		this.audioExtractor = null;
		this.isPlaying = false;
		this.isPaused = false;
		this.volume = config.get('volume');
		this.metadata = null;
		this.startTime = 0;
		this.duration = 0;
		this.elapsedTime = 0;
		this.analyzer = null;

		// Update elapsed time every second
		this.timer = setInterval(() => {
			if (this.isPlaying && !this.isPaused) {
				this.elapsedTime = (Date.now() - this.startTime) / 1000;
				this.emit('timeUpdate', this.elapsedTime, this.duration);
			}
		}, 1000);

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
			// Load metadata
			this.metadata = await readMetadata(track.path);
			this.emit('metadataUpdate', this.metadata);

			// Use duration from metadata if available, otherwise we'll calculate it later
			this.duration = this.metadata.duration || 0;

			// Create stream and decoder
			this.stream = fs.createReadStream(track.path);
			this.decoder = new lame.Decoder();

			// Setup error handlers
			this.stream.on('error', (err) => {
				this.emit('error', err);
				this.stop();
			});

			this.decoder.on('error', (err) => {
				this.emit('error', err);
				this.stop();
			});

			// Handle end of track
			this.decoder.on('end', () => {
				this.emit('trackEnded');
				this.stop();
				this.playlist.next();
				this.play();
			});

			// Create audio extractor to tap PCM data BEFORE any piping
			this.audioExtractor = new AudioDataExtractor();
			this.audioExtractor.on('audioData', (data) => {
				if (this.analyzer) {
					this.analyzer.process(data);
				}
			});

			// Connect stream to decoder (decoder needs data to emit format)
			this.stream.pipe(this.decoder);

			this.decoder.on('format', (format) => {
				this.emit('debug', `Audio format: ${JSON.stringify(format)}`);
				// Definitive PCM format for the analyzer (it defaults to int16
				// until told otherwise; the format event fires before data)
				if (this.analyzer) {
					this.analyzer.setFormat(format);
				}
				// Optional explicit ALSA device; otherwise the "default" device is
				// routed to PulseAudio via src/alsa-setup.js + src/alsa-pulse.conf
				this.speaker = new Speaker({
					...format,
					...(process.env.MIXSHELL_AUDIO_DEVICE && {
						device: process.env.MIXSHELL_AUDIO_DEVICE,
					}),
				});

				// Connect: decoder -> extractor -> speaker
				this.decoder.pipe(this.audioExtractor).pipe(this.speaker);

				// Only estimate duration if metadata didn't provide it
				if (this.duration === 0) {
					// Metadata didn't provide duration, estimate with 128kbps default
					const fileSize = fs.statSync(track.path).size;
					this.duration = (fileSize * 8) / 128000;
				}

				this.emit('durationUpdate', this.duration);

				this.speaker.on('close', () => {
					this.stop();
				});

				this.speaker.on('error', (err) => {
					this.emit('error', err);
					this.stop();
				});
			});

			// Update state
			this.isPlaying = true;
			this.isPaused = false;
			this.startTime = Date.now();
			this.elapsedTime = 0;

			this.emit('play', track);
		} catch (error) {
			this.emit('error', error);
			this.stop();
		}
	}

	pause() {
		if (!this.isPlaying || !this.speaker) return;

		// We achieve "pause" by temporarily detaching the decoder from the speaker
		if (this.decoder) {
			this.decoder.unpipe(this.audioExtractor);
			this.audioExtractor.unpipe(this.speaker);
			this.isPaused = true;
			this.emit('pause');
		}
	}

	resume() {
		if (!this.isPlaying || !this.isPaused || !this.decoder || !this.speaker)
			return;

		// Reconnect the decoder to the speaker
		this.decoder.pipe(this.audioExtractor).pipe(this.speaker);
		this.isPaused = false;

		// Adjust startTime to account for paused duration
		const pauseDuration =
			Date.now() - (this.startTime + this.elapsedTime * 1000);
		this.startTime += pauseDuration;

		this.emit('resume');
	}

	stop() {
		if (this.stream) {
			this.stream.destroy();
			this.stream = null;
		}

		if (this.decoder) {
			this.decoder.end();
			this.decoder = null;
		}

		if (this.speaker) {
			this.speaker.end();
			this.speaker = null;
		}

		this.isPlaying = false;
		this.isPaused = false;
		this.elapsedTime = 0;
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
		this.playlist.next();
		if (this.isPlaying) {
			this.stop();
			this.play();
		}
	}

	previous() {
		this.playlist.previous();
		if (this.isPlaying) {
			this.stop();
			this.play();
		}
	}

	setVolume(level) {
		// Volume should be between 0 and 1
		this.volume = Math.max(0, Math.min(1, level));

		// If we have a speaker, set its volume
		if (this.speaker) {
			// Node speaker doesn't have direct volume control,
			// in a real implementation we'd need a volume transformer stream
		}

		this.emit('volumeChange', this.volume);
		return this.volume;
	}

	cleanup() {
		clearInterval(this.timer);
		this.stop();
	}
}
