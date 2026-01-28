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
};

export const CONFIG_FILE = './config.json';
