import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { isAudioFile } from '../constants.js';

export class Playlist extends EventEmitter {
	constructor() {
		super();
		this.tracks = [];
		this.currentIndex = -1;
		this.shuffle = false;
		this.repeat = false;
		this.shuffleOrder = null;
	}

	get current() {
		return this.tracks[this.currentIndex] || null;
	}

	get isEmpty() {
		return this.tracks.length === 0;
	}

	get length() {
		return this.tracks.length;
	}

	get menu() {
		return this.tracks.map((track) => ({ name: track.name }));
	}

	buildShuffleOrder() {
		const order = [...this.tracks];
		for (let i = order.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[order[i], order[j]] = [order[j], order[i]];
		}
		if (this.current) {
			order.splice(order.indexOf(this.current), 1);
			order.unshift(this.current);
		}
		this.shuffleOrder = order;
	}

	// Restore a saved session (issues/027): queue, current track and
	// shuffle/repeat flags, without starting playback. shuffleOrder is
	// rebuilt fresh — only validity is promised, not the previous order.
	restoreSession({ tracks, currentIndex, shuffle, repeat }) {
		this.tracks = tracks;
		this.currentIndex = Math.min(Math.max(currentIndex, -1), tracks.length - 1);
		this.shuffle = shuffle;
		this.repeat = repeat;
		if (this.shuffle) {
			this.buildShuffleOrder();
		} else {
			this.shuffleOrder = null;
		}
		this.emit('updated');
	}

	load(filePath) {
		try {
			if (existsSync(filePath)) {
				const data = JSON.parse(readFileSync(filePath, 'utf8'));
				this.tracks = data.tracks || [];
				this.shuffleOrder = null;
				if (this.shuffle) {
					this.buildShuffleOrder();
				}
				this.emit('updated');
			}
		} catch (error) {
			console.error('Error loading playlist:', error);
		}
	}

	save(filePath) {
		try {
			writeFileSync(
				filePath,
				`${JSON.stringify({ tracks: this.tracks }, null, 2)}\n`,
			);
		} catch (error) {
			console.error('Error saving playlist:', error);
		}
	}

	add(filePath) {
		if (!isAudioFile(filePath)) return;
		if (this.tracks.findIndex((track) => track.path === filePath) === -1) {
			const track = {
				path: filePath,
				name: path.basename(filePath),
			};
			this.tracks.push(track);

			// If this is the first track added, set current index
			if (this.tracks.length === 1) {
				this.currentIndex = 0;
				this.emit('firstTrackQueued');
			}

			if (this.shuffle) {
				this.shuffleOrder.push(track);
			}

			this.emit('updated');
		}
	}

	// Queue operations (issues/025): replace the queue with a new set of
	// tracks. Playback is started explicitly by the caller, so this never
	// emits firstTrackQueued.
	replaceAll(filePaths) {
		this.tracks = filePaths
			.filter((filePath) => isAudioFile(filePath))
			.map((filePath) => ({
				path: filePath,
				name: path.basename(filePath),
			}));
		this.currentIndex = -1;
		this.shuffleOrder = this.shuffle ? [] : null;
		this.emit('updated');
	}

	// Queue the track after the currently playing one, in both normal and
	// shuffle order (the shuffle order is spliced, not rebuilt, so the
	// insertion is visible in the upcoming sequence). With nothing playing
	// this degrades to a plain append.
	insertNext(filePath) {
		if (!isAudioFile(filePath)) return;
		if (this.tracks.some((track) => track.path === filePath)) return;

		const track = {
			path: filePath,
			name: path.basename(filePath),
		};

		if (this.currentIndex === -1 || this.isEmpty) {
			this.tracks.push(track);
			if (this.shuffle) {
				this.shuffleOrder.push(track);
			}
			this.emit('updated');
			return;
		}

		const insertAt = this.currentIndex + 1;
		this.tracks.splice(insertAt, 0, track);
		if (this.shuffle) {
			const position = this.shuffleOrder.indexOf(this.current);
			this.shuffleOrder.splice(position + 1, 0, track);
		}
		this.emit('updated');
	}

	addMultiple(filePaths) {
		const addedTracks = [];
		filePaths.forEach((filePath) => {
			if (
				isAudioFile(filePath) &&
				this.tracks.findIndex((track) => track.path === filePath) === -1
			) {
				const track = {
					path: filePath,
					name: path.basename(filePath),
				};
				this.tracks.push(track);
				addedTracks.push(track);
			}
		});

		// If these were the first tracks added, set current index
		if (this.tracks.length > 0 && this.currentIndex === -1) {
			this.currentIndex = 0;
		}

		if (addedTracks.length) {
			if (this.shuffle) {
				this.shuffleOrder.push(...addedTracks);
			}
			this.emit('updated');
		}
	}

	remove(index) {
		if (index >= 0 && index < this.tracks.length) {
			// Adjust current index if needed
			if (index === this.currentIndex) {
				this.next();
				if (this.currentIndex > index) {
					this.currentIndex--;
				}
			} else if (index < this.currentIndex) {
				this.currentIndex--;
			}

			const removedTrack = this.tracks[index];
			this.tracks.splice(index, 1);

			// If we removed the last track, adjust currentIndex
			if (this.isEmpty) {
				this.currentIndex = -1;
			} else if (this.currentIndex >= this.tracks.length) {
				this.currentIndex = this.tracks.length - 1;
			}

			if (this.shuffle) {
				this.shuffleOrder = this.shuffleOrder.filter(
					(track) => track !== removedTrack,
				);
			}

			this.emit('updated');
		}
	}

	moveUp(index) {
		if (index > 0 && index < this.tracks.length) {
			// Swap with previous track
			const temp = this.tracks[index];
			this.tracks[index] = this.tracks[index - 1];
			this.tracks[index - 1] = temp;

			// Adjust currentIndex if needed
			if (this.currentIndex === index) {
				this.currentIndex = index - 1;
			} else if (this.currentIndex === index - 1) {
				this.currentIndex = index;
			}

			this.emit('updated');
		}
	}

	moveDown(index) {
		if (index >= 0 && index < this.tracks.length - 1) {
			// Swap with next track
			const temp = this.tracks[index];
			this.tracks[index] = this.tracks[index + 1];
			this.tracks[index + 1] = temp;

			// Adjust currentIndex if needed
			if (this.currentIndex === index) {
				this.currentIndex = index + 1;
			} else if (this.currentIndex === index + 1) {
				this.currentIndex = index;
			}

			this.emit('updated');
		}
	}

	clear() {
		this.tracks = [];
		this.currentIndex = -1;
		this.shuffleOrder = this.shuffle ? [] : null;
		this.emit('updated');
	}

	next() {
		if (this.isEmpty) return null;

		if (this.shuffle) {
			const position = this.shuffleOrder.indexOf(this.current);
			if (position < this.shuffleOrder.length - 1) {
				this.currentIndex = this.tracks.indexOf(
					this.shuffleOrder[position + 1],
				);
			} else if (this.repeat) {
				this.currentIndex = this.tracks.indexOf(this.shuffleOrder[0]);
			} else {
				return null;
			}
		} else {
			this.currentIndex++;
			if (this.currentIndex >= this.tracks.length) {
				if (this.repeat) {
					this.currentIndex = 0;
				} else {
					this.currentIndex = this.tracks.length - 1;
					return null;
				}
			}
		}

		this.emit('trackChanged', this.current);
		return this.current;
	}

	previous() {
		if (this.isEmpty) return null;

		if (this.shuffle) {
			const position = this.shuffleOrder.indexOf(this.current);
			if (position > 0) {
				this.currentIndex = this.tracks.indexOf(
					this.shuffleOrder[position - 1],
				);
			} else if (this.repeat) {
				this.currentIndex = this.tracks.indexOf(
					this.shuffleOrder[this.shuffleOrder.length - 1],
				);
			} else {
				return null;
			}
		} else {
			this.currentIndex--;
			if (this.currentIndex < 0) {
				if (this.repeat) {
					this.currentIndex = this.tracks.length - 1;
				} else {
					this.currentIndex = 0;
					return null;
				}
			}
		}

		this.emit('trackChanged', this.current);
		return this.current;
	}

	select(index) {
		if (index >= 0 && index < this.tracks.length) {
			this.currentIndex = index;
			if (this.shuffle) {
				this.buildShuffleOrder();
			}
			this.emit('trackChanged', this.current);
			return this.current;
		}
		return null;
	}

	toggleShuffle() {
		this.shuffle = !this.shuffle;
		if (this.shuffle) {
			this.buildShuffleOrder();
		} else {
			this.shuffleOrder = null;
		}
		this.emit('shuffleToggled', this.shuffle);
		return this.shuffle;
	}

	toggleRepeat() {
		this.repeat = !this.repeat;
		this.emit('repeatToggled', this.repeat);
		return this.repeat;
	}
}
