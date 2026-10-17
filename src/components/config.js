import jetpack from 'fs-jetpack';
import { CONFIG_FILE, DEFAULT_CONFIG } from '../constants.js';

export class Config {
	constructor() {
		this.data = { ...DEFAULT_CONFIG };
	}

	load() {
		try {
			if (jetpack.exists(CONFIG_FILE)) {
				const configData = jetpack.read(CONFIG_FILE, 'json');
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
			jetpack.write(CONFIG_FILE, this.data);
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

	get menu() {
		return [
			{
				name: 'Set default directory',
				path: 'default_dir',
				isDirectory: false,
				isSetting: true,
			},
			{
				name: `Theme: ${this.get('theme')}`,
				path: 'theme',
				isDirectory: false,
				isSetting: true,
			},
			{
				name: `Audio Engine: ${this.get('audioEngine')}`,
				path: 'audio_engine',
				isDirectory: false,
				isSetting: true,
			},
			{
				name: `Album Art Style: ${this.get('albumArtStyle')}`,
				path: 'albumart_style',
				isDirectory: false,
				isSetting: true,
			},
			// Phase 2.3: Visualizer quality setting
			{
				name: `Visualizer Quality: ${this.get('visualizerQuality')}`,
				path: 'visualizer_quality',
				isDirectory: false,
				isSetting: true,
			},
			// Phase 2.3: Visualizer FPS setting
			{
				name: `Visualizer FPS: ${this.get('visualizerFPS')}`,
				path: 'visualizer_fps',
				isDirectory: false,
				isSetting: true,
			},
			// Phase 2.3: Visualizer smoothing setting
			{
				name: `Visualizer Smoothing: ${this.get('visualizerSmoothing')}`,
				path: 'visualizer_smoothing',
				isDirectory: false,
				isSetting: true,
			},
			{
				name: `FPS Counter: ${this.get('showFPS') ? 'ON' : 'OFF'}`,
				path: 'show_fps',
				isDirectory: false,
				isSetting: true,
			},
		];
	}
}
