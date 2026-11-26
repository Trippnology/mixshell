import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { setImmediate as nextTask } from 'node:timers/promises';

import { isAudioFile, isPlaylistFile } from '../constants.js';
import { DBG } from '../utils/debug.js';

// Entries walked between event-loop yields. Mirrors the library scan
// walker (issues/031) so a big collectAudioFiles() pass keeps the TUI
// painting instead of freezing on one synchronous traversal.
const WALK_YIELD = 50;

export class Browser extends EventEmitter {
	constructor(initialDirectory) {
		super();
		this.currentDirectory = initialDirectory || process.cwd();
		this.entries = [];
		this.selectedIndex = 0;
		this.history = [];
		this.previousDirectoryName = null;

		// Load the initial directory
		this.loadDirectory(this.currentDirectory);
	}

	loadDirectory(dirPath, skipHistory = false) {
		try {
			// Check if the directory exists
			if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
				DBG(`browser: invalid directory: ${dirPath}`);
				return false;
			}

			// Save current directory before changing
			const oldDirectory = this.currentDirectory;
			const goingUp = this.isParentDirectory(oldDirectory, dirPath);

			// Save the current directory to history before changing
			// Skip history when going back (to prevent loops)
			if (oldDirectory !== dirPath && !skipHistory) {
				this.history.push(oldDirectory);
			}

			// Save the directory NAME we're leaving (for cursor restoration)
			// Always save when going up (even when skipping history)
			if (oldDirectory && (skipHistory || !goingUp)) {
				this.previousDirectoryName = path.basename(oldDirectory);
			}

			this.currentDirectory = dirPath;

			// Read directory contents
			const items = fs.readdirSync(dirPath, { withFileTypes: true });

			// Process each item
			this.entries = items.map((item) => {
				const fullPath = path.join(dirPath, item.name);
				// Dirent.isDirectory() is false for symlinks; a guarded stat
				// follows the link so linked folders list and open like real
				// ones (issues/051). Broken links stay plain rows.
				let isDirectory = item.isDirectory();
				if (item.isSymbolicLink()) {
					try {
						isDirectory = fs.statSync(fullPath).isDirectory();
					} catch {
						isDirectory = false;
					}
				}
				const isAudio = !isDirectory && isAudioFile(item.name);
				// Playlist containers (issues/028) are listed and loadable but
				// never decode as audio.
				const isPlaylist = !isDirectory && isPlaylistFile(item.name);

				return {
					name: item.name,
					path: fullPath,
					isDirectory,
					isAudio,
					isPlaylist,
				};
			});

			// Sort: directories first, then files
			this.entries.sort((a, b) => {
				if (a.isDirectory && !b.isDirectory) return -1;
				if (!a.isDirectory && b.isDirectory) return 1;
				return a.name.localeCompare(b.name);
			});

			// Add parent directory entry at the top (except for root paths)
			if (path.resolve(dirPath) !== path.resolve('/')) {
				this.entries.unshift({
					name: '..',
					path: path.join(dirPath, '..'),
					isDirectory: true,
					isAudio: false,
				});
			}

			// Restore cursor to previous directory if going back up to a parent
			if (this.previousDirectoryName && goingUp) {
				const previousIndex = this.entries.findIndex(
					(entry) => entry.name === this.previousDirectoryName,
				);
				this.selectedIndex = Math.max(previousIndex, 0);
				this.previousDirectoryName = null; // Clear after use
			} else {
				this.selectedIndex = 0;
			}
			this.emit('directoryLoaded', dirPath, this.entries);
			return true;
		} catch (error) {
			DBG(`browser: load failed: ${error.message}`);
			return false;
		}
	}

	goBack() {
		if (this.history.length > 0) {
			const previousDir = this.history.pop();
			this.loadDirectory(previousDir, true); // true = skipHistory
			return true;
		}
		// Fresh launch: ← climbs to the parent, same as the onboarding
		// picker. At the filesystem root there is nowhere to go (issues/051).
		const parent = path.resolve(this.currentDirectory, '..');
		if (parent === path.resolve(this.currentDirectory)) return false;
		return this.loadDirectory(parent, true);
	}

	isParentDirectory(child, parent) {
		if (!parent) return false;
		const resolvedChild = path.resolve(child);
		const resolvedParent = path.resolve(parent);
		const relative = path.relative(resolvedParent, resolvedChild);
		// Parent if relative path doesn't start with '..'
		return !relative.startsWith('..');
	}

	getSelected() {
		return this.entries[this.selectedIndex] || null;
	}

	openSelected() {
		const selected = this.getSelected();
		if (!selected) return null;

		if (selected.isDirectory) {
			this.loadDirectory(selected.path);
			return { type: 'directory', path: selected.path };
		} else if (selected.isAudio) {
			this.emit('fileSelected', selected);
			return { type: 'file', path: selected.path };
		}

		return null;
	}

	findAudioFiles() {
		return this.entries.filter((entry) => entry.isAudio);
	}

	// Recursive collector (issues/039): every audio file under dirPath,
	// per-directory alphabetical, depth first, so repeated actions give
	// stable queues. Traversal rules mirror the library scan walker
	// (library.js #walk): only real directories are descended (Dirent
	// isDirectory() is false for symlinks, so links never escape the
	// tree), unreadable directories are skipped, and dot-prefixed
	// files/directories are ignored. Playlist containers are parse
	// targets, never decodeable audio.
	async collectAudioFiles(dirPath = this.currentDirectory, out = []) {
		let entries;
		try {
			entries = fs.readdirSync(dirPath, { withFileTypes: true });
		} catch {
			return out; // unreadable/missing directory — skip, don't fail
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		let walked = 0;
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			const fullPath = path.join(dirPath, entry.name);
			if (entry.isDirectory()) {
				await this.collectAudioFiles(fullPath, out);
			} else if (entry.isFile() && isAudioFile(entry.name)) {
				out.push({ path: fullPath });
			}
			if (++walked % WALK_YIELD === 0) await nextTask();
		}
		return out;
	}
}
