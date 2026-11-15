import { SCREENS } from '../constants.js';

export const TABS = [
	SCREENS.MAIN,
	SCREENS.BROWSER,
	SCREENS.PLAYLIST,
	SCREENS.LIBRARY,
	SCREENS.SETTINGS,
	SCREENS.DEBUG,
];
export const VIZ_MODES = ['bars', 'waveform', 'minimal', 'circles', 'albumart'];

// Visualizer quality vocabulary. Analysis half (fftSize per level) lives
// in the analyzer's QUALITY_PRESETS; the render half is here: bar count
// per level (the keys are the quality levels), passed to
// visualizer.setMaxBars().
export const VIZ_BARS = { low: 16, medium: 32, high: 64 };

export const GLOBAL_SHORTCUTS = [
	['Space', 'Play/Pause'],
	['s', 'Stop'],
	['n/p', 'Next/Prev'],
	['m', 'Mute'],
	['1-6', 'Tabs'],
	['q', 'Quit'],
];

// Function so the Main tab's seek label carries the configured step
// (config key `seekStep`); everything else is static. Call per render.
export const tabShortcuts = (seekStep) => ({
	[SCREENS.MAIN]: [
		['v', 'Visualizer'],
		['↑/↓', 'Volume'],
		['←/→', `Seek ±${seekStep}s`],
	],
	[SCREENS.BROWSER]: [
		['↑/↓', 'Select'],
		['Enter', 'Play'],
		['Alt+Enter', 'Queue'],
		['Alt+J', 'Queue next'],
		['←', 'Back'],
		['a', 'Add all'],
		['L', 'Add to Library'],
		['f', 'Favourite'],
		['Ctrl+F', 'Filter'],
	],
	[SCREENS.PLAYLIST]: [
		['↑/↓', 'Select'],
		['Enter', 'Play'],
		['Del', 'Remove'],
		['u/d', 'Move'],
		['c', 'Clear'],
		['w', 'Save'],
		['o', 'Open'],
		['r/h', 'Rep/Shuf'],
		['f', 'Favourite'],
		['Ctrl+F', 'Filter'],
	],
	[SCREENS.LIBRARY]: [
		['[ / ]', 'View'],
		['↑/↓', 'Select'],
		['Enter', 'Play'],
		['Alt+Enter', 'Queue'],
		['Alt+J', 'Queue next'],
		['←', 'Up'],
		['a', 'Add all'],
		['f', 'Favourite'],
		['S', 'Sort'],
		['D', 'Sort Direction'],
	],
	[SCREENS.SETTINGS]: [
		['[ / ]', 'View'],
		['↑/↓', 'Select'],
		['Enter', 'Change'],
	],
	[SCREENS.DEBUG]: [],
});

// Settings → Library → Library Dirs drill level (issues/031) replaces the
// generic Settings row while the root list is on screen.
export const SETTINGS_DIR_SHORTCUTS = [
	['Del', 'Remove'],
	['Enter', 'Info'],
	['←', 'Back'],
];

// Theme: one class per palette (default is classless) — blocks in
// style.css; list must match the cycle order in applySetting().
export const THEMES = ['default', 'terminal', 'nord', 'dracula', 'gruvbox'];

// Album art style cycle order for the settings panel (applySetting).
export const ART_STYLES = [
	'blocks',
	'basic',
	'binary',
	'braille',
	'braille_plus',
	'medium',
	'complex',
];

export const OVERSCAN = 5;
export const EDGE = 2; // rows kept between the selection and the window edge
