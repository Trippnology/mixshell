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
		];
	}
}
