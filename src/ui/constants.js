import { SCREENS } from '../constants.js';

export const VIZ_MODES = [
	'vu',
	'bars',
	'waveform',
	'circles',
	'cube',
	'albumart',
];

// Visualizer quality vocabulary. Analysis half (fftSize per level) lives
// in the analyzer's QUALITY_PRESETS; the render half is here: bar count
// per level (the keys are the quality levels), passed to
// visualizer.setMaxBars().
export const VIZ_BARS = { low: 16, medium: 32, high: 64 };

// Tab count varies with --debug; the footer range derives per render.
export const globalShortcuts = (tabCount) => [
	['Space', 'Play/Pause'],
	['s', 'Stop'],
	['n/p', 'Next/Prev'],
	['m', 'Mute'],
	[`1-${tabCount}`, 'Tabs'],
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
		['Alt+Enter/Alt+J', 'Queue/Queue next'],
		// Arrows share one entry so the footer stays one row (issues/051).
		['←/→', 'Back/Open'],
		['a', 'Add all'],
		['L', 'Add to Library'],
		['f', 'Favourite'],
		['Ctrl+F', 'Filter'],
		['g', 'Go to'],
	],
	[SCREENS.PLAYLIST]: [
		['↑/↓', 'Select'],
		['Enter', 'Play'],
		['Del', 'Remove'],
		['u/d', 'Move'],
		['c', 'Clear'],
		['w/o', 'Save/Open playlist'],
		['r/h', 'Rep/Shuf'],
		['f', 'Favourite'],
		['Ctrl+F', 'Filter'],
	],
	[SCREENS.LIBRARY]: [
		['[ / ]', 'View'],
		['↑/↓', 'Select'],
		['Enter', 'Play'],
		['Alt+Enter/Alt+J', 'Queue/Queue next'],
		['←/→', 'Up/Open'],
		['a', 'Add all'],
		['f', 'Favourite'],
		['S/D', 'Sort/Direction'],
		['Ctrl+F', 'Filter'],
	],
	[SCREENS.SETTINGS]: [
		['[ / ]', 'View'],
		['↑/↓', 'Select'],
		['←/→', 'Step ±1'],
		['Enter', 'Change'],
	],
});

// Settings → Library → Library Dirs drill level (issues/031) replaces the
// generic Settings row while the root list is on screen.
export const SETTINGS_DIR_SHORTCUTS = [
	['Del', 'Remove'],
	['Enter', 'Info'],
	['←', 'Back'],
];

// Settings → General → Output device list (issue 058): its own footer row.
export const SETTINGS_DEVICE_SHORTCUTS = [
	['↑/↓', 'Choose'],
	['Enter', 'Apply'],
	['←/Esc', 'Back'],
];

// Library › Search at root level eats plain typing, so its local row
// replaces the generic Library row and the global row goes quiet (issues/052).
export const SEARCH_SHORTCUTS = [
	['[ / ]', 'View'],
	['↑/↓', 'Select'],
	['Enter', 'Play'],
	['Alt+Enter', 'Queue'],
	['Alt+J', 'Queue next'],
	['a', 'Add all'],
	['type', 'Filter'],
	['Backspace', 'Delete'],
	['Esc', 'Clear/exit'],
];

// Theme: one class per palette (default is classless) — blocks in
// style.css; list must match the cycle order in applySetting().
export const THEMES = [
	'default',
	'terminal',
	'nord',
	'dracula',
	'gruvbox',
	'monokai',
	'tokyo-night',
	'solarized-dark',
	'night-owl',
];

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
