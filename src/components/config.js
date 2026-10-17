import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { CONFIG_FILE, DEFAULT_CONFIG } from '../constants.js';

export class Config {
	constructor() {
		this.data = { ...DEFAULT_CONFIG };
	}

	load() {
		try {
			if (existsSync(CONFIG_FILE)) {
				const configData = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
				this.data = { ...DEFAULT_CONFIG, ...configData };
			} else {
				this.save(); // Create default config file if it doesn't exist
			}
		} catch (error) {
			console.error('Error loading config:', error);
		}
		return this.data;
	}

	save() {
		try {
			writeFileSync(CONFIG_FILE, `${JSON.stringify(this.data, null, 2)}\n`);
		} catch (error) {
			console.error('Error saving config:', error);
		}
	}

	get(key) {
		return this.data[key];
	}

	set(key, value) {
		this.data[key] = value;
		return value;
	}

	// Cycle a setting through its option list (wraps), persist, return the
	// new value. Unknown/missing current lands on options[0].
	cycle(key, options) {
		const index = options.indexOf(this.get(key));
		const value = options[(index + 1) % options.length];
		this.set(key, value);
		this.save();
		return value;
	}

	// Settings-panel rows: [path, label]. Interpolated labels re-evaluate
	// on each menu access, so cycled values show up on the next render.
	get menu() {
		return [
			['default_dir', 'Set default directory'],
			['theme', `Theme: ${this.get('theme')}`],
			['audio_engine', `Audio Engine: ${this.get('audioEngine')}`],
			['albumart_style', `Album Art Style: ${this.get('albumArtStyle')}`],
			[
				'visualizer_quality',
				`Visualizer Quality: ${this.get('visualizerQuality')}`,
			],
			['visualizer_fps', `Visualizer FPS: ${this.get('visualizerFPS')}`],
			[
				'visualizer_smoothing',
				`Visualizer Smoothing: ${this.get('visualizerSmoothing')}`,
			],
			['show_fps', `FPS Counter: ${this.get('showFPS') ? 'ON' : 'OFF'}`],
			['library_rescan', 'Rescan Library Now'],
			['library_dirs', `Library Dirs: ${this.get('libraryDirs').length}`],
			[
				'library_scan_start',
				`Scan on Start: ${this.get('libraryScanOnStart') ? 'ON' : 'OFF'}`,
			],
		].map(([path, name]) => ({ path, name }));
	}
}
