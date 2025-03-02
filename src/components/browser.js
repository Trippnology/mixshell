import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';

export class Browser extends EventEmitter {
	constructor(initialDirectory) {
		super();
		this.currentDirectory = initialDirectory || process.cwd();
		this.entries = [];
		this.selectedIndex = 0;
		this.history = [];

		// Load the initial directory
		this.loadDirectory(this.currentDirectory);
	}

	loadDirectory(dirPath) {
		try {
			// Check if the directory exists
			if (
				!fs.existsSync(dirPath) ||
				!fs.statSync(dirPath).isDirectory()
			) {
				this.emit('error', `Invalid directory: ${dirPath}`);
				return false;
			}

			// Save the current directory to history before changing
			if (this.currentDirectory !== dirPath) {
				this.history.push(this.currentDirectory);
			}

			this.currentDirectory = dirPath;

			// Read directory contents
			const items = fs.readdirSync(dirPath, { withFileTypes: true });

			// Process each item
			this.entries = items.map((item) => {
				const isDirectory = item.isDirectory();
				const fullPath = path.join(dirPath, item.name);
				const isMP3 =
					!isDirectory && item.name.toLowerCase().endsWith('.mp3');

				return {
					name: item.name,
					path: fullPath,
					isDirectory,
					isMP3,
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
					isMP3: false,
				});
			}

			this.selectedIndex = 0;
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
			this.loadDirectory(previousDir);
			return true;
		}
		return false;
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

	getSelected() {
		return this.entries[this.selectedIndex] || null;
	}

	openSelected() {
		const selected = this.getSelected();
		if (!selected) return null;

		if (selected.isDirectory) {
			this.loadDirectory(selected.path);
			return { type: 'directory', path: selected.path };
		} else if (selected.isMP3) {
			this.emit('fileSelected', selected);
			return { type: 'file', path: selected.path };
		}

		return null;
	}

	findMP3Files() {
		return this.entries.filter((entry) => entry.isMP3);
	}
}
