import os from 'node:os';
import path from 'node:path';

export const KEYS = {
	PLAY_PAUSE: ' ',
	NEXT: 'n',
	PREVIOUS: 'p',
	STOP: 's',
	MUTE: 'm',
	QUIT: 'q',
	VOLUME_UP: 'ArrowUp',
	VOLUME_DOWN: 'ArrowDown',
	PAGE_UP: 'PageUp',
	PAGE_DOWN: 'PageDown',
	HOME: 'Home',
	END: 'End',
	NAVIGATE_LEFT: 'ArrowLeft',
	NAVIGATE_RIGHT: 'ArrowRight',
	SELECT: 'Enter',
	DELETE: 'Delete',
};

export const SCREENS = {
	MAIN: 'main',
	BROWSER: 'browser',
	PLAYLIST: 'playlist',
	LIBRARY: 'library',
	SETTINGS: 'settings',
	DEBUG: 'debug',
};

// Everything the ffmpeg engine can decode and we accept from the
// browser/playlist. Membership drives the `isAudio` flag everywhere.
export const AUDIO_EXTENSIONS = new Set([
	'mp3',
	'flac',
	'wav',
	'ogg',
	'oga',
	'opus',
	'm4a',
	'm4b',
	'aac',
	'wma',
	'aiff',
	'aif',
	'caf',
	'ape',
	'wv',
	'tta',
	'dsf',
]);

export function extensionOf(name) {
	return path.extname(name).slice(1).toLowerCase();
}

export function isAudioFile(name) {
	return AUDIO_EXTENSIONS.has(extensionOf(name));
}

// Playlist *container* formats (issues/028) — deliberately separate from
// AUDIO_EXTENSIONS, which gates decodeable audio. These are parse targets
// for load/save, never playable files.
export const PLAYLIST_EXTENSIONS = new Set(['m3u', 'm3u8', 'pls', 'json']);

export function isPlaylistFile(name) {
	return PLAYLIST_EXTENSIONS.has(extensionOf(name));
}

// Save formats offered in the UI (issues/028); JSON stays load-only.
export const PLAYLIST_FORMAT_OPTIONS = ['m3u', 'pls'];

// Settings-panel cycle options.
export const FPS_OPTIONS = [5, 7, 10, 15, 30, 60];
export const SMOOTHING_OPTIONS = [1, 0.9, 0.7, 0.5, 0.3, 0.1];
// Display names for SMOOTHING_OPTIONS (higher value = less smoothing).
export const SMOOTHING_LABELS = {
	1: 'Off',
	0.9: 'Very low',
	0.7: 'Low',
	0.5: 'Medium',
	0.3: 'High',
	0.1: 'Very high',
};
// Volume step is percent of full volume; seek step is seconds.
export const VOLUME_STEP_OPTIONS = [1, 2, 5, 10];
export const SEEK_STEP_OPTIONS = [5, 10, 15, 30];
// Audio backends (issues/020/021); takes effect on the next play.
export const AUDIO_ENGINES = ['ffmpeg', 'webaudio'];

// Repeat modes (issues/037): Playlist.repeat holds one of these strings;
// toggleRepeat() cycles through the array in this order.
export const REPEAT_MODES = ['off', 'all', 'one'];
export const REPEAT_LABELS = { off: 'OFF', all: 'ALL', one: 'ONE' };

export const DEFAULT_CONFIG = {
	mediaDirectory: process.env.HOME || process.env.USERPROFILE || '.',
	play_when_first_track_queued: true,
	theme: 'default',
	volume: 0.5,
	volumeStep: 5,
	seekStep: 5,
	// Audio backend ('ffmpeg' | 'webaudio', issues/020/021).
	audioEngine: 'ffmpeg',
	// Output device (issues/042): speaker backend string (ALSA
	// `hw:CARD=x,DEV=n` / `pulse:<sink>`), null = system default.
	// MIXSHELL_AUDIO_DEVICE overrides (Player resolves both).
	audioDevice: null,
	visualizerMode: 'albumart', // vu, bars, waveform, circles, cube, albumart
	// Album art style: 'blocks' drawImage's the bitmap onto the art
	// canvas's plain 2d context — the engine ships that bitmap as a kitty
	// graphics image on kitty/Ghostty and rasterizes it to half blocks
	// elsewhere (issues/035; there is no renderer setting — TermDOM's
	// auto fallback is the capability layer). The charset styles are
	// luminance glyphs drawn per cell on the shared cellgrid canvas.
	albumArtStyle: 'blocks',

	// Phase 2.1: Performance settings for visualizer
	visualizerQuality: 'medium', // 'low', 'medium', 'high' - controls FFT size and bar count
	visualizerFPS: 30, // Frame rate: 5, 7, 10, 15, 30, or 60 FPS. 30 suits the ~43Hz spectrum refresh (bars, waveform); 60 matches desktop monitors and feeds VU off the ~86Hz analysis stream
	visualizerSmoothing: 1, // Bar smoothing (SMOOTHING_LABELS): 1 = Off (instant) to 0.1 = Very high (slow, very smooth)
	showFPS: false, // FPS counter overlay on the visualizer canvas

	// Media library (issues/023): scanned roots and whether startup triggers
	// a scan of them.
	libraryDirs: [],
	libraryScanOnStart: false,

	// Playlist export container (issues/028): 'm3u' | 'pls'.
	playlistSaveFormat: 'm3u',

	// Media keys + Now Playing on macOS (issues/048): opt-in while the
	// bundled helper awaits validation on real hardware. Linux is served
	// by MPRIS regardless; Windows has no helper yet.
	mediaKeys: false,
};

// Luminance ramps, dark to bright, for the charset art modes. Block
// characters (░▒▓█) measure one cell on most Latin-configured terminals; if a
// font reports them ambiguous-wide the art's column alignment will skew.
// 'complex' is the classic 70-level density ramp plus 100% block.
export const CHARSETS = {
	binary: ' 10',
	basic: ' .:-=+*#%@',
	braille: ' ⠁⠒⠩⠷⡿',
	braille_plus: ' ⠁⠒⠩⠷⡿░▒▓█',
	medium: ` .·,-':;I=+"^/\\|_░*xoO0XH8#▒$@▓█`,
	complex:
		' .\'^":,;Il!i><~+_-?][}{1)(|/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$█',
};

// All user state lives in one directory (issues/030). MIXSHELL_DIR
// overrides it for tests, CI and portable setups.
export const STATE_DIR =
	process.env.MIXSHELL_DIR ?? path.join(os.homedir(), 'mixshell');

export const CONFIG_FILE = path.join(STATE_DIR, 'config.json');

// Session persistence (issues/027): queue + playback state across runs.
export const SESSION_FILE = path.join(STATE_DIR, 'session.json');

// SQLite index for the media library (issues/023).
export const LIBRARY_DB_FILE = path.join(STATE_DIR, 'library.db');
