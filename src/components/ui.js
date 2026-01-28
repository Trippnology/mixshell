import path from 'node:path';

import termkit from 'terminal-kit';
const { terminal: term } = termkit;

import { KEYS, SCREENS } from '../constants.js';
import { imgToAscii } from '../utils/img2ascii.js';

export class UI {
	constructor(player, playlist, browser, config) {
		this.player = player;
		this.playlist = playlist;
		this.browser = browser;
		this.config = config;

		this.debug = {
			messages: [],
			maxMessages: 100,
		};
		this.log = (message) => {
			this.debug.messages.push({
				timestamp: new Date(),
				message,
			});
			if (this.debug.messages.length > this.debug.maxMessages) {
				this.debug.messages.shift();
			}
		};

		this.screen = SCREENS.MAIN;
		this.lastScreen = SCREENS.MAIN;

		// Bind event handlers
		this.player.on('play', this.handlePlay.bind(this));
		this.player.on('pause', this.handlePause.bind(this));
		this.player.on('resume', this.handleResume.bind(this));
		this.player.on('stop', this.handleStop.bind(this));
		this.player.on('timeUpdate', this.handleTimeUpdate.bind(this));
		this.player.on('metadataUpdate', this.handleMetadataUpdate.bind(this));
		this.player.on('error', this.handleError.bind(this));
		this.player.on('debug', this.log);

		this.playlist.on('updated', this.handlePlaylistUpdate.bind(this));
		this.playlist.on('trackChanged', this.handleTrackChanged.bind(this));

		this.browser.on(
			'directoryLoaded',
			this.handleDirectoryLoaded.bind(this),
		);
		this.browser.on(
			'selectionChanged',
			this.handleSelectionChanged.bind(this),
		);
		this.browser.on('fileSelected', this.handleFileSelected.bind(this));
		this.browser.on('error', this.handleError.bind(this));

		// Screen state
		this.currentSong = null;
		this.currentTime = 0;
		this.duration = 0;
		this.fileList = [];
		this.scrollOffset = 0;
		this.menuItems = ['Main', 'Browser', 'Playlist', 'Settings', 'Debug'];
		this.menuIndex = 0;
	}

	start() {
		// Initialize the terminal
		term.fullscreen(true);
		term.hideCursor(true);

		// Grab input
		term.grabInput(true);

		// Handle key presses
		term.on('key', (key) => {
			this.handleKeyPress(key);
		});

		// Draw the initial screen
		this.draw();
	}

	cleanup() {
		term.fullscreen(false);
		term.hideCursor(false);
		term.grabInput(false);
		term.clear();
	}

	handleKeyPress(key) {
		// Global keys for all screens
		switch (key) {
			case '1':
				this.menuIndex = 0;
				this.handleMenuSelect();
				break;
			case '2':
				this.menuIndex = 1;
				this.handleMenuSelect();
				break;
			case '3':
				this.menuIndex = 2;
				this.handleMenuSelect();
				break;
			case '4':
				this.menuIndex = 3;
				this.handleMenuSelect();
				break;
			case '5':
				this.menuIndex = 4;
				this.handleMenuSelect();
				break;
			case KEYS.QUIT:
				this.cleanup();
				this.player.stop();
				this.config.save();
				process.exit(0);
				break;

			case KEYS.PLAY_PAUSE:
				this.player.togglePlayPause();
				break;

			case KEYS.STOP:
				this.player.stop();
				break;

			case KEYS.NEXT:
				this.player.next();
				break;

			case KEYS.PREVIOUS:
				this.player.previous();
				break;

			case KEYS.VOLUME_UP:
				if (this.screen === SCREENS.MAIN) {
					const newVolume = Math.min(1, this.player.volume + 0.05);
					this.player.setVolume(newVolume);
				} else {
					this.handleScreenSpecificNavigation(key);
				}
				break;

			case KEYS.VOLUME_DOWN:
				if (this.screen === SCREENS.MAIN) {
					const newVolume = Math.max(0, this.player.volume - 0.05);
					this.player.setVolume(newVolume);
				} else {
					this.handleScreenSpecificNavigation(key);
				}
				break;

			case KEYS.PAGE_UP:
			case KEYS.PAGE_DOWN:
				if (
					this.screen === SCREENS.BROWSER ||
					this.screen === SCREENS.PLAYLIST ||
					this.screen === SCREENS.SETTINGS
				) {
					const pageSize = term.height - 10; // Match maxVisible calculation
					this.handleScreenSpecificNavigation(key, pageSize);
				}
				break;
		}

		// Screen-specific keys
		this.handleScreenSpecificKeys(key);

		// Redraw after key press
		this.draw();
	}

	handleScreenSpecificKeys(key) {
		switch (this.screen) {
			case SCREENS.MAIN:
				if (key === KEYS.NAVIGATE_LEFT) {
					this.menuIndex = Math.max(0, this.menuIndex - 1);
				} else if (key === KEYS.NAVIGATE_RIGHT) {
					this.menuIndex = Math.min(
						this.menuItems.length - 1,
						this.menuIndex + 1,
					);
				} else if (key === KEYS.SELECT) {
					this.handleMenuSelect();
				}
				break;

			case SCREENS.BROWSER:
				if (key === KEYS.NAVIGATE_LEFT) {
					this.browser.goBack();
				} else if (key === KEYS.SELECT) {
					const result = this.browser.openSelected();
					if (result && result.type === 'file') {
						this.playlist.add(result.path);
					}
				} else if (key === 'a') {
					// Add all MP3 files in directory
					const mp3Files = this.browser.findMP3Files();
					this.playlist.addMultiple(
						mp3Files.map((file) => file.path),
					);
					this.showMessage(
						'Added ' + mp3Files.length + ' files to playlist',
					);
				}
				break;

			case SCREENS.PLAYLIST:
				if (key === KEYS.SELECT) {
					const selectedIndex = this.browser.selectedIndex;
					if (
						selectedIndex >= 0 &&
						selectedIndex < this.playlist.length
					) {
						this.playlist.select(selectedIndex);
						this.player.play();
					}
				} else if (key === KEYS.DELETE) {
					// Delete selected track
					const selectedIndex = this.browser.selectedIndex;
					if (
						selectedIndex >= 0 &&
						selectedIndex < this.playlist.length
					) {
						this.playlist.remove(selectedIndex);
					}
				} else if (key === 'u') {
					// Move selected track up
					const selectedIndex = this.browser.selectedIndex;
					if (selectedIndex > 0) {
						this.playlist.moveUp(selectedIndex);
						// Adjust selection to follow the track
						this.browser.selectedIndex = selectedIndex - 1;
					}
				} else if (key === 'd') {
					// Move selected track down
					const selectedIndex = this.browser.selectedIndex;
					if (
						selectedIndex >= 0 &&
						selectedIndex < this.playlist.length - 1
					) {
						this.playlist.moveDown(selectedIndex);
						// Adjust selection to follow the track
						this.browser.selectedIndex = selectedIndex + 1;
					}
				} else if (key === 'c') {
					// Clear playlist
					this.playlist.clear();
				} else if (key === 's') {
					// Save playlist
					// In a real app, we'd prompt for a filename here
					this.playlist.save('./playlist.json');
					this.showMessage('Playlist saved to playlist.json');
				} else if (key === 'r') {
					// Toggle repeat
					this.playlist.toggleRepeat();
				} else if (key === 'h') {
					// Toggle shuffle
					this.playlist.toggleShuffle();
				}
				break;

			case SCREENS.SETTINGS:
				if (key === KEYS.SELECT) {
					// Handle settings selection (in a real app, we'd have
					// multiple settings to toggle/change)
					const settingIndex = this.browser.selectedIndex;
					if (settingIndex === 0) {
						// Set default directory
						this.config.set(
							'mediaDirectory',
							this.browser.currentDirectory,
						);
						this.config.save();
						this.showMessage(
							'Default directory set to current directory',
						);
					}
				}
				break;
		}
	}

	handleScreenSpecificNavigation(key, pageSize) {
		if (
			this.screen === SCREENS.BROWSER ||
			this.screen === SCREENS.PLAYLIST ||
			this.screen === SCREENS.SETTINGS
		) {
			if (key === KEYS.VOLUME_UP || key === KEYS.NAVIGATE_UP) {
				this.browser.selectPrevious();
			} else if (key === KEYS.VOLUME_DOWN || key === KEYS.NAVIGATE_DOWN) {
				this.browser.selectNext();
			} else if (key === KEYS.PAGE_UP) {
				this.browser.selectPageUp(pageSize);
			} else if (key === KEYS.PAGE_DOWN) {
				this.browser.selectPageDown(pageSize);
			}
		}
	}

	handleMenuSelect() {
		const selection = this.menuItems[this.menuIndex];
		switch (selection) {
			case 'Main':
				this.screen = SCREENS.MAIN;
				break;
			case 'Browser':
				this.screen = SCREENS.BROWSER;
				break;
			case 'Playlist':
				this.screen = SCREENS.PLAYLIST;
				this.setupPlaylistBrowsing();
				break;
			case 'Settings':
				this.screen = SCREENS.SETTINGS;
				this.setupSettingsBrowsing();
				break;
			case 'Debug':
				this.screen = SCREENS.DEBUG;
				break;
			case 'Quit':
				this.cleanup();
				this.player.stop();
				this.config.save();
				process.exit(0);
				break;
		}
		this.log(`Switched to screen: ${selection}`);
	}

	setupPlaylistBrowsing() {
		// Set selected index to current track if playing
		this.browser.selectedIndex =
			this.playlist.currentIndex !== -1 ? this.playlist.currentIndex : 0;
	}

	setupSettingsBrowsing() {
		this.browser.selectedIndex = 0;
	}

	draw() {
		term.clear();

		this.drawHeader();

		// Draw the current screen
		switch (this.screen) {
			case SCREENS.MAIN:
				this.drawMainScreen();
				break;
			case SCREENS.BROWSER:
				this.drawBrowserScreen();
				break;
			case SCREENS.PLAYLIST:
				this.drawPlaylistScreen();
				break;
			case SCREENS.SETTINGS:
				this.drawSettingsScreen();
				break;
			case SCREENS.DEBUG:
				this.drawDebugScreen();
				break;
		}

		this.drawFooter();
	}

	drawHeader() {
		term.bgBlue().white('  MixShell Music Player  ');
		term.bgBlack().white(' | ');

		// Draw menu
		this.menuItems.forEach((item, index) => {
			if (index === this.menuIndex) {
				term.bgWhite().black(` ${item} `);
			} else {
				term.bgBlack().white(` ${item} `);
			}
			term.bgBlack().white(' | ');
		});

		term('\n');
		term.bgBlack().white(`${'─'.repeat(term.width)}\n`);
	}

	drawMainScreen() {
		const centerX = Math.floor(term.width / 2);
		const centerY = Math.floor(term.height / 2);

		const albumArt = {
			width: 28,
			height: 28,
		};

		if (this.currentSong) {
			if (this.currentSong.albumArtAscii) {
				const ascii = this.currentSong.albumArtAscii.split('\n');
				//albumArt.width = ascii[0].length;
				albumArt.width = Math.floor(ascii[0].length / 10);
				albumArt.height = ascii.length;
				//term(`W: ${albumArt.width} H: ${albumArt.height} `);

				term.moveTo(
					centerX - albumArt.width / 2,
					centerY - albumArt.height / 2 - 1,
				);
				term.brightBlack(
					`┌${'─'.repeat(Math.floor(albumArt.width - 6))}┐`,
				);
				for (let i = 0; i < ascii.length; i++) {
					term.moveTo(
						centerX - albumArt.width / 2,
						centerY - albumArt.height / 2 + i,
					);
					term.brightBlack(`│${ascii[i]}`).brightBlack('│');
				}
				// Bottom border should be right after the last line of ASCII art
				term.moveTo(
					centerX - albumArt.width / 2,
					centerY - albumArt.height / 2 + ascii.length,
				);
				term.brightBlack(
					`└${'─'.repeat(Math.floor(albumArt.width - 6))}┘\n`,
				);
			} else {
				// Display album art placeholder
				term.moveTo(
					centerX - albumArt.width / 2,
					centerY - albumArt.height / 2,
				);
				term.bgBlue().white(`┌${'─'.repeat(albumArt.width)}┐`);

				for (let i = 1; i <= 10; i++) {
					term.moveTo(
						centerX - albumArt.width / 2,
						centerY - albumArt.height / 2 + i,
					);
					term.bgBlue().white(`│${' '.repeat(albumArt.height)}│`);
				}

				term.moveTo(
					centerX - albumArt.width / 2,
					centerY - albumArt.height / 2 + 11,
				);
				term.bgBlue().white(`└${'─'.repeat(albumArt.width)}┘\n`);
				term.bgBlack();
			}

			// Draw info about current track
			term.table(
				[
					[
						` Artist: ${this.currentSong.artist}`,
						`Title: ${this.currentSong.title}`,
					],
					[
						` Album:  ${this.currentSong.album}`,
						`Track: ${this.currentSong.trackNumber}`,
					],
					[
						` Genre:  ${this.currentSong.genre}`,
						`Year:  ${this.currentSong.year}`,
					],
				],
				{ contentHasMarkup: false, fit: true, hasBorder: false },
			);
		} else {
			term.moveTo(centerX - 8, centerY);
			term.white('No song playing.');
		}
	}

	drawBrowserScreen() {
		term.moveTo(1, 3);
		term.bold().white(` Dir: ${this.browser.currentDirectory} \n`);
		term.white(`${'─'.repeat(term.width)}\n`);

		// Calculate visible items based on terminal height
		const maxVisible = term.height - 10; // Account for header, footer, etc.

		// Adjust scroll offset if needed
		if (this.browser.selectedIndex >= this.scrollOffset + maxVisible) {
			this.scrollOffset = this.browser.selectedIndex - maxVisible + 1;
		} else if (this.browser.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.browser.selectedIndex;
		}

		// Display file list with scrolling
		const endIndex = Math.min(
			this.browser.entries.length,
			this.scrollOffset + maxVisible,
		);

		for (let i = this.scrollOffset; i < endIndex; i++) {
			const entry = this.browser.entries[i];
			const isSelected = i === this.browser.selectedIndex;

			if (isSelected) {
				term.bgYellow().black(' ');
			} else {
				term.bgBlack().white(' ');
			}

			if (entry.isDirectory) {
				if (isSelected) {
					term.bgYellow().black(`✉ ${entry.name}/`);
				} else {
					term.bgBlack().blue(`✉ ${entry.name}/`);
				}
			} else if (entry.isMP3) {
				if (isSelected) {
					term.bgYellow().black(`♪ ${entry.name}`);
				} else {
					term.bgBlack().green(`♪ ${entry.name}`);
				}
			} else {
				if (isSelected) {
					term.bgYellow().black(`❏ ${entry.name}`);
				} else {
					term.bgBlack().white(`❏ ${entry.name}`);
				}
			}

			// Clear rest of line
			term.bgBlack()
				.white(' '.repeat(Math.max(0, term.width - entry.name.length - 5)))
				.white('\n');
		}

		// Instructions
		term.moveTo(1, term.height - 4);
		term.bgBlack().white(`${'─'.repeat(term.width)}\n`);
		term.white(
			' Enter: Select/Open | ←: Back | a: Add all MP3s | PgUp/PgDn: Page\n',
		);
	}

	drawPlaylistScreen() {
		term.moveTo(1, 3);
		term.bold().white(` Playlist (${this.playlist.tracks.length} tracks) `);

		if (this.playlist.shuffle) {
			term.white(' [Shuffle: ON]');
		} else {
			term.white(' [Shuffle: OFF]');
		}

		if (this.playlist.repeat) {
			term.white(' [Repeat: ON]');
		} else {
			term.white(' [Repeat: OFF]');
		}

		term('\n');
		term.white(`${'─'.repeat(term.width)}\n`);

		// Calculate visible items based on terminal height
		const maxVisible = term.height - 10;

		// Adjust scroll offset if needed
		if (this.browser.selectedIndex >= this.scrollOffset + maxVisible) {
			this.scrollOffset = this.browser.selectedIndex - maxVisible + 1;
		} else if (this.browser.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.browser.selectedIndex;
		}

		// Display playlist tracks with scrolling
		const endIndex = Math.min(
			//this.browser.entries.length,
			this.playlist.menu.length,
			this.scrollOffset + maxVisible,
		);

		for (let i = this.scrollOffset; i < endIndex; i++) {
			const entry = this.playlist.menu[i];
			const isSelected = i === this.browser.selectedIndex;
			const isCurrentTrack = i === this.playlist.currentIndex;

			if (isSelected) {
				term.bgYellow().black(' ');
			} else {
				term.bgBlack().white(' ');
			}

			if (isCurrentTrack) {
				if (isSelected) {
					term.bgYellow().black(`► ${entry.name}`);
				} else {
					term.bgBlack().cyan(`► ${entry.name}`);
				}
			} else {
				if (isSelected) {
					term.bgYellow().black(`  ${entry.name}`);
				} else {
					term.bgBlack().white(`  ${entry.name}`);
				}
			}

			// Clear rest of line
			term.bgBlack().white(
				`${' '.repeat(Math.max(0, term.width - entry.name.length - 5))}\n`,
			);
		}

		// Instructions
		term.moveTo(1, term.height - 4);
		term.bgBlack().white(`${'─'.repeat(term.width)}\n`);
		term.white(
			' Enter: Play | d: Delete | c: Clear | s: Save | r: Repeat | h: Shuffle | PgUp/PgDn: Page\n',
		);
	}

	drawSettingsScreen() {
		term.moveTo(1, 3);
		term.bold().white(' Settings ').white('\n');
		term.white('─'.repeat(term.width)).white('\n');

		// Display settings
		for (let i = 0; i < this.config.menu.length; i++) {
			const entry = this.config.menu[i];
			const isSelected = i === this.browser.selectedIndex;

			if (isSelected) {
				term.bgYellow().black(` ${entry.name} `);
			} else {
				term.bgBlack().white(` ${entry.name} `);
			}

			// Clear rest of line
			term.bgBlack().white(
				`${' '.repeat(Math.max(0, term.width - entry.name.length - 3))}\n`,
			);
		}
	}

	drawDebugScreen() {
		term.moveTo(1, 3);
		term.bold().white(' Debug Screen ').white('\n');
		term.white('─'.repeat(term.width)).white('\n');

		term.moveTo(2, 5);
		term.white('System Information:\n');

		term.moveTo(2, 6);
		term.white(`Node.js Version: ${process.version}\n`);

		term.moveTo(2, 7);
		term.white(`Platform: ${process.platform}\n`);

		term.moveTo(2, 8);
		term.white(
			`Memory Usage: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)} MB\n`,
		);

		term.moveTo(2, 10);
		term.white(`Debug Messages: ${this.debug.messages.length}\n`);

		// Calculate how many messages we can display
		const maxLines = term.height - 14;
		const maxWidth = term.width - 4; // Leave margin
		let currentLine = 0;

		// Show most recent messages first (in reverse order)
		for (let i = this.debug.messages.length - 1; i >= 0; i--) {
			if (currentLine >= maxLines) break;

			const entry = this.debug.messages[i];
			const timeStr = entry.timestamp.toLocaleTimeString();
			const prefix = `[${timeStr}] `;
			const maxMessageLength = maxWidth - prefix.length;

			// Split long messages into multiple lines
			const message = entry.message;
			const remainingLines = maxLines - currentLine;

			if (message.length <= maxMessageLength) {
				// Message fits on one line
				term.moveTo(1, 12 + currentLine);
				term.eraseLine();
				term.moveTo(2, 12 + currentLine);
				term.white(`${prefix}${message}`);
				currentLine++;
			} else {
				// Wrap message across multiple lines
				const lines = [];
				for (let pos = 0; pos < message.length && lines.length < remainingLines; pos += maxMessageLength) {
					lines.push(message.slice(pos, pos + maxMessageLength));
				}

				// First line includes timestamp
				term.moveTo(1, 12 + currentLine);
				term.eraseLine();
				term.moveTo(2, 12 + currentLine);
				term.white(`${prefix}${lines[0]}`);
				currentLine++;

				// Subsequent lines are indented
				for (let j = 1; j < lines.length && currentLine < maxLines; j++) {
					term.moveTo(1, 12 + currentLine);
					term.eraseLine();
					term.moveTo(2, 12 + currentLine);
					term.white(`${' '.repeat(prefix.length)}${lines[j]}`);
					currentLine++;
				}
			}
		}
	}

	drawPlaybackInfo() {
		let statusLine = '';

		if (this.player.isPlaying) {
			const status = this.player.isPaused ? ' ⏸️ ' : ' ▶️ ';
			statusLine += status;
		} else {
			statusLine += ' ☐ ';
		}

		// Add track info if available
		if (this.currentSong) {
			statusLine += `${this.currentSong.artist} - ${this.currentSong.title}`;
		} else {
			statusLine += 'No track selected';
		}

		// Add time info
		if (this.player.isPlaying) {
			const currentTimeStr = this.formatTime(this.currentTime);
			const durationStr = this.formatTime(this.duration);
			statusLine += ` | ${currentTimeStr}/${durationStr}`;
		}

		// Add volume
		statusLine += ` | Vol: ${Math.round(this.player.volume * 100)}%`;

		term.moveTo(1, term.height);
		term.white(statusLine);
	}

	drawFooter() {
		term.moveTo(1, term.height - 2);
		term.white(`${'─'.repeat(term.width)}\n`);
		term.white(
			' Space: Play/Pause | s: Stop | n: Next | p: Previous | q: Quit',
		);
		this.drawPlaybackInfo();
	}

	formatTime(seconds) {
		const mins = Math.floor(seconds / 60);
		const secs = Math.floor(seconds % 60);
		return `${mins}:${secs.toString().padStart(2, '0')}`;
	}

	showMessage(message) {
		// Save the current screen to return to
		this.lastScreen = this.screen;

		// Clear the center area
		const centerY = Math.floor(term.height / 2);
		const centerX = Math.floor(term.width / 2) - message.length / 2;

		term.moveTo(centerX - 2, centerY - 2);
		term.bgWhite().black(`┌${'─'.repeat(message.length + 2)}┐`);

		term.moveTo(centerX - 2, centerY - 1);
		term.bgWhite().black(`│ ${' '.repeat(message.length)} │`);

		term.moveTo(centerX - 2, centerY);
		term.bgWhite().black(`│ ${message} │`);

		term.moveTo(centerX - 2, centerY + 1);
		term.bgWhite().black(`│ ${' '.repeat(message.length)} │`);

		term.moveTo(centerX - 2, centerY + 2);
		term.bgWhite().black(`└${'─'.repeat(message.length + 2)}┘`);

		// Return to normal after a short delay
		setTimeout(() => {
			this.screen = this.lastScreen;
			this.draw();
		}, 1500);
	}

	// Event handlers
	handlePlay(track) {
		this.log(`Now playing: ${track.name}`);
		this.draw();
	}

	handlePause() {
		this.draw();
	}

	handleResume() {
		this.draw();
	}

	handleStop() {
		this.draw();
	}

	handleTimeUpdate(currentTime, duration) {
		this.currentTime = currentTime;
		this.duration = duration;
		this.drawPlaybackInfo();
	}

	handleMetadataUpdate(metadata) {
		if (metadata.images && metadata.images.length > 0) {
			imgToAscii(
				Buffer.from(metadata.images[0].data), // Already Uint8Array, no conversion needed
				{
					pixels: " .,:;-_'\"=+/\\|i1tfLCG08@░▒▓█#^$", // Enhanced with additional ASCII and Unicode block characters
					size: {
						width: term.width / 2,
						height: term.height - 10,
					},
					size_options: {
						/*screen_size: {
							width: term.width / 4,
							height: term.height / 4,
						},*/
						preserve_aspect_ratio: false,
					},
				},
				(err, converted) => {
					if (!err) {
						metadata.albumArtAscii = converted;
						// Redraw after album art is converted
						this.draw();
					}
				},
			);
		}
		this.currentSong = metadata;
		this.log(`Loaded metadata: ${JSON.stringify(metadata)}`);
		this.draw();
	}

	handlePlaylistUpdate() {
		if (this.screen === SCREENS.PLAYLIST) {
			this.setupPlaylistBrowsing();
		}
		this.draw();
	}

	handleTrackChanged(track) {
		if (this.screen === SCREENS.PLAYLIST) {
			this.browser.selectedIndex = this.playlist.currentIndex;
		}
		this.draw();
	}

	handleDirectoryLoaded(directory, entries) {
		this.log(`Loaded directory: ${directory}`);
		this.draw();
	}

	handleSelectionChanged(entry) {
		this.draw();
	}

	handleFileSelected(file) {
		this.log(`Selected file: ${file.name}`);
		this.draw();
	}

	handleError(error) {
		//this.log(`Error: ${error}`);
		//this.showMessage(`Error: ${error}`);
		this.cleanup();
		console.log('\n\n');
		console.error(error);
		process.exit(1);
	}
}
