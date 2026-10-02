import path from 'node:path';

export const KEYS = {
	PLAY_PAUSE: ' ',
	NEXT: 'n',
	PREVIOUS: 'p',
	STOP: 's',
	QUIT: 'q',
	VOLUME_UP: 'ArrowUp',
	VOLUME_DOWN: 'ArrowDown',
	PAGE_UP: 'PageUp',
	PAGE_DOWN: 'PageDown',
	NAVIGATE_LEFT: 'ArrowLeft',
	NAVIGATE_RIGHT: 'ArrowRight',
	SELECT: 'Enter',
	DELETE: 'Delete',
};

export const SCREENS = {
	MAIN: 'main',
	BROWSER: 'browser',
	PLAYLIST: 'playlist',
	SETTINGS: 'settings',
	DEBUG: 'debug',
};

export const DEFAULT_CONFIG = {
	mediaDirectory: process.env.HOME || process.env.USERPROFILE || '.',
	play_when_first_track_queued: true,
	theme: 'default',
	volume: 0.5,
	visualizerMode: 'albumart', // bars, waveform, minimal, albumart
	albumArtStyle: 'blocks', // art charset: blocks, basic, binary, braille, braille_plus, medium, complex

	// Phase 2.1: Performance settings for visualizer
	visualizerQuality: 'medium', // 'low', 'medium', 'high' - controls FFT size and bar count
	visualizerFPS: 7, // Frame rate: 5, 7, 10, 15, or 30 FPS
	visualizerSmoothing: 0.15, // Smoothing factor: 0.1 (less smooth) to 0.9 (more smooth)
};

export const CONFIG_FILE = path.join(
	process.env.HOME || process.env.USERPROFILE || '.',
	'.mixshell-config.json',
);
