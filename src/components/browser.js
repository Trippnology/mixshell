import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { isAudioFile } from '../constants.js';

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
				this.emit('error', `Invalid directory: ${dirPath}`);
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
				const isDirectory = item.isDirectory();
				const fullPath = path.join(dirPath, item.name);
				const isAudio = !isDirectory && isAudioFile(item.name);

				return {
					name: item.name,
					path: fullPath,
					isDirectory,
					isAudio,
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
				this.selectedIndex = previousIndex >= 0 ? previousIndex : 0;
				this.previousDirectoryName = null; // Clear after use
			} else {
				this.selectedIndex = 0;
			}
			this.emit('directoryLoaded', dirPath, this.entries);
			return true;
		} catch (error) {
			console.error('Error loading directory:', error);
			this.emit('error', `Error loading directory: ${error.message}`);
			return false;
		}
	}

	goBack() {
		if (this.history.length > 0) {
			const previousDir = this.history.pop();
			this.loadDirectory(previousDir, true); // true = skipHistory
			return true;
		}
		return false;
	}

	isParentDirectory(child, parent) {
		if (!parent) return false;
		const resolvedChild = path.resolve(child);
		const resolvedParent = path.resolve(parent);
		const relative = path.relative(resolvedParent, resolvedChild);
		// Parent if relative path doesn't start with '..'
		return !relative.startsWith('..');
	}

	selectEntry(index) {
		if (index >= 0 && index < this.entries.length) {
			this.selectedIndex = index;
			this.emit('selectionChanged', this.entries[index]);
			return this.entries[index];
		}
		return null;
	}

	selectNext() {
		return this.selectEntry(
			this.selectedIndex < this.entries.length - 1
				? this.selectedIndex + 1
				: this.selectedIndex,
		);
	}

	selectPrevious() {
		return this.selectEntry(
			this.selectedIndex > 0 ? this.selectedIndex - 1 : 0,
		);
	}

	selectPageDown(pageSize) {
		const newIndex = Math.min(
			this.selectedIndex + pageSize,
			this.entries.length - 1,
		);
		return this.selectEntry(newIndex);
	}

	selectPageUp(pageSize) {
		const newIndex = Math.max(this.selectedIndex - pageSize, 0);
		return this.selectEntry(newIndex);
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
}
