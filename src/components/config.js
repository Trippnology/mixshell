import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { CONFIG_FILE, DEFAULT_CONFIG, SMOOTHING_LABELS } from '../constants.js';
import { friendlyDeviceName } from '../utils/audioDevices.js';

export class Config {
	constructor({ platform = process.platform } = {}) {
		this.data = { ...DEFAULT_CONFIG };
		// Injectable for the settings rows that depend on the OS (issues/048).
		this.platform = platform;
		// True when load() created the file fresh — the first-run gate
		// (issues/041) keys on this, not merely on the onboarded flag, so
		// legacy installs that already have a config.json are never nagged.
		this.fresh = false;
	}

	load() {
		try {
			if (existsSync(CONFIG_FILE)) {
				const configData = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
				this.data = { ...DEFAULT_CONFIG, ...configData };
			} else {
				this.fresh = true;
				this.save(); // Create default config file if it doesn't exist
			}
		} catch (error) {
			console.error('Error loading config:', error);
		}
		return this.data;
	}

	// First-run onboarding gate (issues/041): run when the config file was
	// just created, or when an explicit `onboarded: false` re-arms the
	// flow ("Run setup again" sets it). An absent flag on an existing file
	// means a legacy install — keep the defaults, never nag.
	needsOnboarding() {
		return this.fresh || this.get('onboarded') === false;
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
		return this.step(key, options, 1);
	}

	// Step a setting through its options, wrapping in either direction.
	// Missing/stale values land on the first option forward, the last back.
	step(key, options, direction = 1) {
		const index = options.indexOf(this.get(key));
		const next =
			index === -1
				? direction > 0
					? 0
					: options.length - 1
				: (index + direction + options.length) % options.length;
		const value = options[next];
		this.set(key, value);
		this.save();
		return value;
	}

	// Settings sub-screens (issues/024): grouped rows per view. Rows are
	// [path, name] pairs; interpolated labels re-evaluate on each access, so
	// cycled values show up on the next render. Paths key the applySetting
	// switch, not positions.
	get settingsViews() {
		return [
			{
				key: 'general',
				label: 'General',
				rows: [
					// First item under Settings > General (issues/042). Stored
					// value is the speaker backend string; the label shows the
					// friendly enumeration name, falling back to the raw string
					// when the cache has not warmed yet.
					[
						'audio_device',
						`Output device: ${
							this.get('audioDevice')
								? (friendlyDeviceName(this.get('audioDevice')) ??
									this.get('audioDevice'))
								: 'Default'
						}`,
					],
					['default_dir', `Media Directory: ${this.get('mediaDirectory')}`],
					['audio_engine', `Audio Engine: ${this.get('audioEngine')}`],
					['volume_step', `Volume Step: ${this.get('volumeStep')}%`],
					['seek_step', `Seek Step: ${this.get('seekStep')}s`],
					[
						'playlist_save_format',
						`Playlist Save Format: ${this.get('playlistSaveFormat')}`,
					],
					[
						'auto_play_first',
						`Auto-play First Queued: ${this.get('play_when_first_track_queued') ? 'ON' : 'OFF'}`,
					],
					// Only where a helper is bundled (issues/048); Linux media
					// keys ride MPRIS and need no setting.
					...(this.platform === 'darwin'
						? [
								[
									'media_keys',
									`Media Keys: ${this.get('mediaKeys') ? 'ON' : 'OFF'}`,
								],
							]
						: []),
				],
			},
			{
				key: 'ui',
				label: 'UI',
				rows: [
					['theme', `Theme: ${this.get('theme')}`],
					['albumart_style', `Album Art Style: ${this.get('albumArtStyle')}`],
				],
			},
			{
				key: 'visualizer',
				label: 'Visualiser',
				rows: [
					[
						'visualizer_quality',
						`Visualizer Quality: ${this.get('visualizerQuality')}`,
					],
					['visualizer_fps', `Visualizer FPS: ${this.get('visualizerFPS')}`],
					[
						'visualizer_smoothing',
						`Visualizer Smoothing: ${
							SMOOTHING_LABELS[this.get('visualizerSmoothing')] ??
							this.get('visualizerSmoothing')
						}`,
					],
					['show_fps', `FPS Counter: ${this.get('showFPS') ? 'ON' : 'OFF'}`],
				],
			},
			{
				key: 'library',
				label: 'Library',
				rows: [
					['library_rescan', 'Rescan Library Now'],
					[
						'library_scan_start',
						`Scan on Start: ${this.get('libraryScanOnStart') ? 'ON' : 'OFF'}`,
					],
					['library_dirs', `Library Dirs: ${this.get('libraryDirs').length}`],
					['run_setup', 'Run setup again'],
				],
			},
		];
	}
}
