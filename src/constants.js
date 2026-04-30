import path from 'path';

export const KEYS = {
	PLAY_PAUSE: 'SPACE',
	NEXT: 'n',
	PREVIOUS: 'p',
	STOP: 's',
	QUIT: 'q',
	VOLUME_UP: 'UP',
	VOLUME_DOWN: 'DOWN',
	PAGE_UP: 'PAGE_UP',
	PAGE_DOWN: 'PAGE_DOWN',
	NAVIGATE_LEFT: 'LEFT',
	NAVIGATE_RIGHT: 'RIGHT',
	SELECT: 'ENTER',
	DELETE: 'DELETE',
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
	visualizerMode: 'albumart', // bars, waveform, circle, minimal, albumart

	// Phase 2.1: Performance settings for visualizer
	visualizerQuality: 'medium', // 'low', 'medium', 'high' - controls FFT size and bar count
	visualizerFPS: 7, // Frame rate: 5, 7, 10, 15, or 30 FPS
	visualizerSmoothing: 0.15, // Smoothing factor: 0.1 (less smooth) to 0.9 (more smooth)
};

export const CONFIG_FILE = path.join(
	process.env.HOME || process.env.USERPROFILE || '.',
	'.mixshell-config.json'
);
