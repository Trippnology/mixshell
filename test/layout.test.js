// Headless layout checks (issues/066). TermDOM paints the real CSS box
// model in px-as-cells, so row counts, wrapping and the one-viewport rule
// can be asserted without a terminal. The injected `win` makes rAF call
// back synchronously — headless the real one never fires. A Proxy (not
// Object.create) keeps getComputedStyle's brand check happy.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import { TermDOM, transportFromProcess } from '@b9g/termdom';
import { Config } from '../src/components/config.js';
import { SCREENS } from '../src/constants.js';
import {
	globalShortcuts,
	SEARCH_SHORTCUTS,
	THEMES,
	tabShortcuts,
} from '../src/ui/constants.js';
import { init } from '../src/ui/controller.js';

const html = readFileSync(
	new URL('../src/ui/index.html', import.meta.url),
	'utf8',
);
const css = readFileSync(
	new URL('../src/ui/style.css', import.meta.url),
	'utf8',
);
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const noAnsi = (line) => line.replace(ANSI, '');

function stripWhitespace(node) {
	for (const child of [...node.childNodes]) {
		if (child.nodeType === 3 && child.textContent.trim() === '') {
			child.remove();
		} else {
			stripWhitespace(child);
		}
	}
}

function makeUI(
	cols,
	rows,
	{ fresh = false, startupNotices = [], theme } = {},
) {
	const proc = {
		stdout: {
			columns: cols,
			rows,
			isTTY: true,
			write: () => true,
		},
		stderr: { isTTY: false, write: () => true },
		stdin: { isTTY: false, on() {}, resume() {}, pause() {} },
		on() {},
		removeListener() {},
		exit() {},
	};
	const term = new TermDOM({
		transport: transportFromProcess(proc, { sharesScreen: true }),
	});
	const { document } = term;
	document.body.innerHTML = html;
	stripWhitespace(document.body);
	const style = document.createElement('style');
	style.textContent = css;
	document.head.appendChild(style);
	const win = term.window;
	term.window = new Proxy(win, {
		get(target, prop) {
			if (prop === 'requestAnimationFrame') {
				return (cb) => {
					cb(performance.now());
					return 1;
				};
			}
			if (prop === 'cancelAnimationFrame') return () => {};
			const value = Reflect.get(target, prop, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});

	const emitter = () => new EventEmitter();
	const empty = () => [];
	const player = Object.assign(emitter(), {
		isPlaying: false,
		isPaused: false,
		muted: false,
		volume: 0.5,
		duration: 0,
		position: 0,
	});
	// Object.assign would copy a getter's value, not the getter.
	Object.defineProperty(player, 'isActive', {
		get() {
			return this.isPlaying;
		},
	});
	const playlist = Object.assign(emitter(), {
		tracks: [],
		currentIndex: -1,
		shuffle: false,
		repeat: 'off',
		length: 0,
		current: null,
	});
	const browser = Object.assign(emitter(), {
		entries: [],
		selectedIndex: 0,
		currentDirectory: '/music',
	});
	const library = Object.assign(emitter(), {
		favouritePaths: empty,
		durationsByPaths: () => new Map(),
		learnDurations() {},
		recordPlay() {},
		groupBy: empty,
		tracksWhere: empty,
		search: empty,
		mostPlayed: empty,
		recentlyAdded: empty,
		recentlyPlayed: empty,
		favourites: empty,
		countForRoot: () => 0,
		isConfigured: () => false,
		trackInfoByPaths: () => new Map(),
		toggleFavourite: () => false,
	});
	const analyzer = Object.assign(emitter(), {
		setSpectrumEnabled() {},
		reset() {},
	});
	const config = new Config();
	// Finishing onboarding (Escape on a fresh config) persists `onboarded`
	// through config.save(); keep this Config in memory only.
	config.save = () => {};
	config.fresh = fresh;
	// In-memory only: set() never touches the config file.
	if (theme) config.set('theme', theme);
	const app = {
		player,
		playlist,
		browser,
		library,
		analyzer,
		config,
		debug: false,
		startDirectory: '/music',
		startupNotices,
	};
	// An unresolved attach promise skips measureCell: no cellchange noise.
	init(term, app, new Promise(() => {}));

	const root = document.documentElement;
	const rowsOf = () =>
		term.renderANSI().replace(/\n$/, '').split('\n').map(noAnsi);
	const footerRows = () =>
		parseInt(root.style.getPropertyValue('--footer-rows'), 10);
	const headerRows = () =>
		parseInt(root.style.getPropertyValue('--header-rows'), 10);

	function withTrack(meta = {}) {
		const bitmap = document.createElement('canvas');
		bitmap.width = 40;
		bitmap.height = 40;
		player.isPlaying = true;
		player.emit('metadataUpdate', {
			title: 'Song',
			artist: 'Artist',
			album: 'Album',
			genre: 'Rock',
			trackNumber: '1/12',
			year: '2020',
			images: [{ data: new Uint8Array() }],
			artBitmap: bitmap,
			...meta,
		});
	}

	function footerTokens(screen) {
		return screen
			.slice(rows - footerRows(), rows)
			.join(' · ')
			.split(' · ')
			.map((token) => token.trim())
			.filter(Boolean);
	}

	return {
		term,
		document,
		library,
		player,
		playlist,
		rowsOf,
		footerRows,
		headerRows,
		withTrack,
		footerTokens,
		switchTab: (tab) => document.querySelector(`[data-tab="${tab}"]`).click(),
	};
}

function pressKey(ui, name, mods = {}) {
	const ev = new ui.term.window.Event('keydown');
	for (const [prop, value] of Object.entries({
		key: name,
		ctrlKey: false,
		metaKey: false,
		altKey: false,
		...mods,
	})) {
		Object.defineProperty(ev, prop, { value });
	}
	ui.document.dispatchEvent(ev);
}

const TABS = [
	SCREENS.MAIN,
	SCREENS.PLAYLIST,
	SCREENS.LIBRARY,
	SCREENS.BROWSER,
	SCREENS.SETTINGS,
];

describe('headless layout (issues/066)', () => {
	it('toasts load advice after onboarding skip, never on ordinary launch (060)', () => {
		const ordinary = makeUI(80, 39);
		assert.equal(ordinary.document.querySelector('#toastMsg').textContent, '');
		const ui = makeUI(80, 39, { fresh: true });
		pressKey(ui, 'Escape');
		assert.equal(
			ui.document.querySelector('#toastMsg').textContent,
			'Visit the Library or Browser to load music',
		);
	});

	it('shows the playlist placeholder only for an empty queue (060)', () => {
		const ui = makeUI(80, 39);
		ui.switchTab(SCREENS.PLAYLIST);
		const placeholder = ui.document.querySelector('#playlistEmpty');
		assert.ok(!placeholder.classList.contains('hidden'));
		ui.playlist.tracks = [{ path: '/music/a.mp3' }];
		ui.playlist.emit('updated');
		assert.ok(placeholder.classList.contains('hidden'));
		ui.playlist.tracks = [];
		ui.playlist.emit('updated');
		assert.ok(!placeholder.classList.contains('hidden'));
	});

	it('keeps the footer row count when the seek row hides or shows', () => {
		const ui = makeUI(80, 39);
		assert.equal(ui.footerRows(), 4);
		assert.ok(
			ui.document.querySelector('#seekRow').classList.contains('hidden'),
		);
		const idle = ui.footerRows();

		ui.player.isPlaying = true;
		ui.player.emit('metadataUpdate', {
			title: 'Song',
			artist: 'Artist',
			images: null,
		});
		assert.ok(
			!ui.document.querySelector('#seekRow').classList.contains('hidden'),
		);
		assert.equal(ui.footerRows(), idle);
	});

	it('adds one footer row per extra packed line', () => {
		const ui = makeUI(80, 39);
		const lines = (host) =>
			ui.document.querySelectorAll(`#${host} .shortcut-line`).length;
		const count = () => lines('shortcutsLocal') + lines('shortcutsGlobal') + 2;
		assert.equal(ui.footerRows(), count());
		const main = ui.footerRows();

		ui.switchTab(SCREENS.BROWSER);
		assert.equal(lines('shortcutsLocal'), 2);
		assert.equal(ui.footerRows(), count());
		assert.equal(ui.footerRows(), main + 1);

		ui.switchTab(SCREENS.MAIN);
		assert.equal(ui.footerRows(), main);
	});

	it('swaps to an honest footer on Library › Search at root', () => {
		const ui = makeUI(80, 39);
		ui.switchTab(SCREENS.LIBRARY);
		const sub = (label) =>
			[...ui.document.querySelectorAll('#librarySubtabs button')].find(
				(b) => b.textContent === label,
			);
		const entries = (host) =>
			[...ui.document.querySelectorAll(`#${host} .shortcut-line`)]
				.flatMap((line) => line.textContent.split(' · '))
				.map((entry) => entry.trim())
				.filter(Boolean);
		sub('Search').click();
		const local = entries('shortcutsLocal');
		const global = entries('shortcutsGlobal');
		// Local row is exactly the Search set; global row is empty (issues/052).
		assert.deepEqual(
			local,
			SEARCH_SHORTCUTS.map(([key, label]) => `${key} ${label}`),
			'local row is the Search set',
		);
		assert.deepEqual(global, [], 'global row is empty while Search is root');

		// Esc clears a non-empty query, exits Search on an empty one.
		const key = (name, mods = {}) => {
			const ev = new ui.term.window.Event('keydown');
			for (const [prop, value] of Object.entries({
				key: name,
				ctrlKey: false,
				metaKey: false,
				altKey: false,
				...mods,
			})) {
				Object.defineProperty(ev, prop, { value });
			}
			ui.document.dispatchEvent(ev);
		};
		const active = () =>
			ui.document.querySelector('#librarySubtabs .active')?.textContent;
		key('q');
		key('Escape');
		assert.equal(active(), 'Search', 'first Esc keeps the view');
		key('Escape');
		assert.equal(active(), 'Artists', 'second Esc exits Search');

		// Ctrl+F still filters Library views that aren't Search.
		sub('Search').click();
		sub('Artists').click();
		const rows = () =>
			[...ui.document.querySelectorAll('#libraryList .list-item')].map((row) =>
				row.textContent.trim().replace(/\s+/g, ' '),
			);
		ui.library.groupBy = () => [
			{ value: 'Artist1', count: 2 },
			{ value: 'AlbumX', count: 3 },
			{ value: 'AlbumY', count: 4 },
			{ value: 'Zebra', count: 5 },
		];
		const selected = () =>
			[...ui.document.querySelectorAll('#libraryList .list-item')].findIndex(
				(row) => row.classList.contains('selected'),
			);
		key('ArrowDown'); // select AlbumX before filtering
		key('f', { ctrlKey: true });
		for (const ch of 'AlbumY') key(ch); // filters AlbumX away
		assert.deepEqual(rows(), ['▸AlbumY (4)'], 'Ctrl+F filters in place');
		assert.equal(
			selected(),
			0,
			'cursor jumps to top result when selection is filtered away',
		);
		key('Escape');
		assert.equal(rows().length, 4, 'Esc clears the Library filter');
		assert.equal(selected(), 2, 'cursor stays on the chosen result after Esc');

		for (const [key, label] of globalShortcuts(TABS.length)) {
			assert.ok(
				entries('shortcutsGlobal').includes(`${key} ${label}`),
				`restored ${key} ${label}`,
			);
		}
	});

	it('moves the Library cursor without re-querying the library', () => {
		const ui = makeUI(80, 39);
		let queries = 0;
		ui.library.groupBy = () => {
			queries++;
			return Array.from({ length: 20 }, (_, i) => ({
				value: `Artist ${i}`,
				count: 1,
			}));
		};
		ui.switchTab(SCREENS.LIBRARY);
		queries = 0;
		for (let i = 0; i < 10; i++) pressKey(ui, 'ArrowDown');
		assert.equal(queries, 0, 'cursor moves reuse the painted rows');
	});

	it('shows every shortcut exactly once on every tab, idle and playing', () => {
		const ui = makeUI(80, 39);
		const check = () => {
			for (const tab of TABS) {
				ui.switchTab(tab);
				const screen = ui.rowsOf();
				assert.equal(screen.length, 39, `${tab}: one screen line per row`);
				assert.ok(
					screen.every((line) => line.length <= 80),
					`${tab}: no screen line longer than the terminal`,
				);
				const tokens = ui.footerTokens(screen);
				const entries = [
					...globalShortcuts(TABS.length),
					...tabShortcuts(5)[tab],
				];
				for (const [key, label] of entries) {
					assert.equal(
						tokens.filter((token) => token === `${key} ${label}`).length,
						1,
						`${tab}: ${key} ${label} once on screen`,
					);
				}
			}
		};
		check();
		ui.switchTab(SCREENS.MAIN);
		ui.withTrack();
		check();
	});

	it('keeps all tabs on row 0 down to 71 columns, then wraps the header', () => {
		for (const cols of [95, 80, 71]) {
			const ui = makeUI(cols, 39);
			const screen = ui.rowsOf();
			assert.equal(ui.headerRows(), 1);
			for (const tab of TABS) {
				assert.ok(
					screen[0].includes(`[ ${tab[0].toUpperCase()}${tab.slice(1)} ]`),
				);
			}
			assert.ok(screen[1].startsWith('╭'));
			assert.equal(screen.length, 39);
		}
		const wrapped = makeUI(60, 39);
		const screen = wrapped.rowsOf();
		assert.equal(wrapped.headerRows(), 2);
		assert.ok(screen[1].includes('[ Settings ]'));
		assert.ok(screen[2].startsWith('╭'));
		assert.equal(screen.length, 39);
	});

	it('shows tabs in order and maps digits 1-5 to the visible bar', () => {
		const ui = makeUI(80, 39);
		const header = ui.rowsOf()[0];
		let at = -1;
		for (const tab of TABS) {
			const label = `[ ${tab[0].toUpperCase()}${tab.slice(1)} ]`;
			const found = header.indexOf(label, at + 1);
			assert.ok(found > at, `${label}: visible in header order`);
			at = found;
		}
		for (const [i, tab] of TABS.entries()) {
			ui.switchTab(SCREENS.MAIN);
			pressKey(ui, String(i + 1));
			assert.equal(
				ui.document.querySelector('.tab.active')?.dataset.tab,
				tab,
				`key ${i + 1} opens ${tab}`,
			);
		}
	});

	it('keeps the art box and meta block inside the panel', () => {
		const short = {};
		const long = {
			title: 'A Very Long Song Title That Keeps Going And Going',
			artist: 'An Extremely Long Artist Name Here',
			album: 'An Extremely Long Album Name Here',
			genre: 'Progressive Rock',
		};
		const longer = {
			title:
				'A Very Long Song Title That Keeps Going And Going And Going And Going',
			artist:
				'An Extremely Long Artist Name That Goes On For Several Lines Here',
			album:
				'An Extremely Long Album Name That Also Goes On For Several Lines Here',
			genre: 'Progressive Experimental Rock Fusion',
		};
		const cases = [
			[180, 39, [short, long, longer]],
			[80, 24, [short, long, longer]],
			[60, 20, [short, long]],
		];
		for (const [cols, rows, metas] of cases) {
			for (const meta of metas) {
				const ui = makeUI(cols, rows);
				ui.withTrack(meta);
				const { document } = ui;
				const box = document.querySelector('#artBox').getBoundingClientRect();
				const metaBox = document
					.querySelector('#trackMeta')
					.getBoundingClientRect();
				const panel = document
					.querySelector('#panel-main')
					.getBoundingClientRect();
				const canvas = document.querySelector('#artCanvas');
				const grid = canvas.getContext('termdom-cellgrid');
				const canvasBox = canvas.getBoundingClientRect();

				assert.ok(
					box.bottom <= panel.bottom,
					`${cols}×${rows}: art box inside panel`,
				);
				assert.ok(
					metaBox.bottom <= panel.bottom,
					`${cols}×${rows}: meta last row inside panel`,
				);
				assert.equal(
					grid.rows,
					Math.max(0, Math.round(canvasBox.height)),
					`${cols}×${rows}: cellgrid rows equal the canvas's`,
				);
				assert.equal(
					grid.cols,
					Math.max(0, Math.round(canvasBox.width)),
					`${cols}×${rows}: cellgrid cols equal the canvas's`,
				);
				assert.equal(ui.rowsOf().length, rows);
			}
		}
	});

	it('sizes the idle splash from its own box', () => {
		for (const [cols, rows] of [
			[40, 12],
			[60, 20],
			[80, 24],
			[71, 39],
			[180, 39],
		]) {
			const ui = makeUI(cols, rows);
			const { document } = ui;
			const canvas = document.querySelector('#splashCanvas');
			const grid = canvas.getContext('termdom-cellgrid');
			const box = canvas.getBoundingClientRect();
			const hint = document.querySelector('#noTrack').getBoundingClientRect();
			const panel = document
				.querySelector('#panel-main')
				.getBoundingClientRect();

			assert.equal(grid.cols, Math.max(0, Math.round(box.width)));
			assert.equal(grid.rows, Math.max(0, Math.round(box.height)));
			// At 40 columns the packed footer takes seven rows and the header
			// three, leaving a zero-height panel: the engine clips the hint.
			// The one-viewport and cellgrid rules still hold there.
			if (panel.height > 0) {
				assert.ok(
					hint.top >= panel.top,
					`${cols}×${rows}: hint below panel top`,
				);
				assert.ok(
					hint.bottom <= panel.bottom,
					`${cols}×${rows}: hint inside panel`,
				);
				const screen = ui.rowsOf();
				assert.ok(
					screen[Math.floor(hint.top)].includes('No song playing'),
					`${cols}×${rows}: placeholder text on its row`,
				);
			}
			assert.equal(ui.rowsOf().length, rows);
		}
	});
});

describe('Startup notices (issues/063)', () => {
	const notice = 'Playlist load failed: missing.m3u — ENOENT';

	it('toasts a queued notice once the UI is up', () => {
		const ui = makeUI(80, 39, { startupNotices: [notice] });
		assert.equal(ui.document.querySelector('#toastMsg').textContent, notice);
	});

	it('waits for onboarding to close before toasting', () => {
		const ui = makeUI(80, 39, {
			fresh: true,
			startupNotices: [notice],
		});
		const toast = ui.document.querySelector('#toastMsg');
		assert.equal(toast.textContent, '');
		pressKey(ui, 'Escape');
		assert.equal(toast.textContent, notice);
	});
});

describe('Themes', () => {
	// A mistyped class, or a name listed in THEMES without a CSS block,
	// falls back to the default palette silently — so every entry is
	// resolved through the real engine.
	const PALETTE = [
		'--fg',
		'--bg',
		'--accent',
		'--muted',
		'--playing',
		'--sel-bg',
		'--sel-fg',
		'--border',
	];
	// System colour keywords, not hex.
	const KEYWORD_THEMES = new Set(['default', 'terminal']);

	for (const theme of THEMES) {
		it(`${theme}: applies as the only body theme class`, () => {
			const ui = makeUI(80, 39, { theme });
			const classes = [...ui.document.body.classList]
				.filter((name) => name.startsWith('theme-'))
				.sort();
			assert.deepEqual(classes, [`theme-${theme}`]);
		});

		if (!KEYWORD_THEMES.has(theme)) {
			it(`${theme}: resolves all eight palette vars`, () => {
				const ui = makeUI(80, 39, { theme });
				const style = ui.term.window.getComputedStyle(ui.document.body);
				for (const v of PALETTE) {
					assert.match(
						style.getPropertyValue(v).trim(),
						/^#[0-9a-f]{6}$/,
						`${theme} ${v}`,
					);
				}
			});
		}
	}
});
