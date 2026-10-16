import { EventEmitter } from 'node:events';
import path from 'node:path';

import jetpack from 'fs-jetpack';

import { isAudioFile } from '../constants.js';

export class Playlist extends EventEmitter {
	constructor() {
		super();
		this.tracks = [];
		this.currentIndex = -1;
		this.shuffle = false;
		this.repeat = false;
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
		return this.tracks.map((track, index) => ({
			name: track.name,
			path: track.path,
			isDirectory: false,
			isAudio: true,
			isPlaylistItem: true,
			playlistIndex: index,
		}));
	}

	load(filePath) {
		try {
			if (jetpack.exists(filePath)) {
				const data = jetpack.read(filePath, 'json');
				this.tracks = data.tracks || [];
				this.emit('updated');
			}
		} catch (error) {
			console.error('Error loading playlist:', error);
		}
	}

	save(filePath) {
		try {
			jetpack.write(filePath, { tracks: this.tracks });
		} catch (error) {
			console.error('Error saving playlist:', error);
		}
	}

	add(filePath) {
		if (!isAudioFile(filePath)) return;
		if (this.tracks.findIndex((track) => track.path === filePath) === -1) {
			this.tracks.push({
				path: filePath,
				name: path.basename(filePath),
			});

			// If this is the first track added, set current index
			if (this.tracks.length === 1) {
				this.currentIndex = 0;
				this.emit('firstTrackQueued');
			}

			this.emit('updated');
		}
	}

	addMultiple(filePaths) {
		let added = false;
		filePaths.forEach((filePath) => {
			if (
				isAudioFile(filePath) &&
				this.tracks.findIndex((track) => track.path === filePath) === -1
			) {
				this.tracks.push({
					path: filePath,
					name: path.basename(filePath),
				});
				added = true;
			}
		});

		// If these were the first tracks added, set current index
		if (this.tracks.length > 0 && this.currentIndex === -1) {
			this.currentIndex = 0;
		}

		if (added) {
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

			this.tracks.splice(index, 1);

			// If we removed the last track, adjust currentIndex
			if (this.isEmpty) {
				this.currentIndex = -1;
			} else if (this.currentIndex >= this.tracks.length) {
				this.currentIndex = this.tracks.length - 1;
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
		this.emit('updated');
	}

	next() {
		if (this.isEmpty) return null;

		if (this.shuffle) {
			// Get a random track that isn't the current one
			const oldIndex = this.currentIndex;
			if (this.tracks.length > 1) {
				do {
					this.currentIndex = Math.floor(Math.random() * this.tracks.length);
				} while (this.currentIndex === oldIndex);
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
			// In shuffle mode, we'll just get a different random track
			return this.next();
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
			this.emit('trackChanged', this.current);
			return this.current;
		}
		return null;
	}

	toggleShuffle() {
		this.shuffle = !this.shuffle;
		this.emit('shuffleToggled', this.shuffle);
		return this.shuffle;
	}

	toggleRepeat() {
		this.repeat = !this.repeat;
		this.emit('repeatToggled', this.repeat);
		return this.repeat;
	}
}
