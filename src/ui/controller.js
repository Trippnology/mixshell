import { appendFileSync } from 'node:fs';

import { LIBRARY_VIEWS } from '../components/library.js';
import { KEYS, SCREENS, SEEK_STEP } from '../constants.js';
import { AudioAnalyzer } from '../utils/audioAnalyzer.js';
import { cellAspect, sampleCells, sniffImageMime } from '../utils/cellart.js';
import { Visualizer } from './visualizer.js';

const DBG = (msg) => {
	if (process.env.MIXSHELL_DEBUG_FILE) {
		appendFileSync(process.env.MIXSHELL_DEBUG_FILE, `${Date.now()} ${msg}\n`);
	}
};

const TABS = [
	SCREENS.MAIN,
	SCREENS.BROWSER,
	SCREENS.PLAYLIST,
	SCREENS.LIBRARY,
	SCREENS.SETTINGS,
	SCREENS.DEBUG,
];
const VIZ_MODES = ['bars', 'waveform', 'minimal', 'albumart'];

const GLOBAL_SHORTCUTS = [
	['Space', 'Play/Pause'],
	['s', 'Stop'],
	['n/p', 'Next/Prev'],
	['1-6', 'Tabs'],
	['q', 'Quit'],
];

const TAB_SHORTCUTS = {
	[SCREENS.MAIN]: [
		['v', 'Visualizer'],
		['↑/↓', 'Volume'],
		['←/→', 'Seek ±5s'],
	],
	[SCREENS.BROWSER]: [
		['↑/↓', 'Select'],
		['Enter', 'Open'],
		['←', 'Back'],
		['a', 'Add all'],
	],
	[SCREENS.PLAYLIST]: [
		['↑/↓', 'Select'],
		['Enter', 'Play'],
		['Del', 'Remove'],
		['u/d', 'Move'],
		['c', 'Clear'],
		['w', 'Save'],
		['r/h', 'Rep/Shuf'],
	],
	[SCREENS.LIBRARY]: [
		['[ / ]', 'View'],
		['↑/↓', 'Select'],
		['Enter', 'Open'],
		['←', 'Up'],
		['a', 'Add all'],
	],
	[SCREENS.SETTINGS]: [
		['↑/↓', 'Select'],
		['Enter', 'Change'],
	],
	[SCREENS.DEBUG]: [],
};

export function init(term, app, attachReady) {
	const { document } = term;
	const win = term.window;
	const { player, playlist, browser, config, library } = app;

	const $ = (sel) => document.querySelector(sel);
	const els = {
		tabs: [...document.querySelectorAll('.tab')],
		panels: [...document.querySelectorAll('.panel')],
		headerInfo: $('#headerInfo'),
		artBox: $('#artBox'),
		artCanvas: $('#artCanvas'),
		vizCanvas: $('#vizCanvas'),
		trackMeta: $('#trackMeta'),
		noTrack: $('#noTrack'),
		browserPath: $('#browserPath'),
		browserList: $('#browserList'),
		playlistInfo: $('#playlistInfo'),
		playlistList: $('#playlistList'),
		librarySubtabs: $('#librarySubtabs'),
		libraryScroll: $('#libraryScroll'),
		libraryPath: $('#libraryPath'),
		libraryList: $('#libraryList'),
		libraryEmpty: $('#libraryEmpty'),
		settingsList: $('#settingsList'),
		systemInfo: $('#systemInfo'),
		debugList: $('#debugList'),
		shortcutsGlobal: $('#shortcutsGlobal'),
		shortcutsLocal: $('#shortcutsLocal'),
		status: $('#status'),
		toast: $('#toast'),
		toastMsg: $('#toastMsg'),
	};

	// --- State ---------------------------------------------------------------
	const state = {
		activeTab: SCREENS.MAIN,
		// Per-tab list cursors. The browser keeps its own (the Browser
		// component owns selectedIndex and resets it on loadDirectory);
		// every other list tab stores its cursor here.
		cursors: {
			[SCREENS.PLAYLIST]: 0,
			[SCREENS.LIBRARY]: 0,
			[SCREENS.SETTINGS]: 0,
			[SCREENS.DEBUG]: 0,
		},
		libQuery: '',
		currentSong: null,
		currentTime: 0,
		duration: 0,
		debugMessages: [],
		toastTimer: null,
		vizInterval: null,
		vizHandler: null,
		artToken: 0,
		cellRatio: 2,
		vizCells: null,
		vizKey: null,
		vizFrames: [],
		vizDrawMs: 0,
	};

	// Cellgrid context and the offscreen 2d sampler canvas, created lazily —
	// both live as long as the document.
	let artGrid = null;
	let artSampler = null;
	let viz2d = null;

	const analyzer = new AudioAnalyzer(config);
	player.setAnalyzer(analyzer);
	const visualizer = new Visualizer();
	visualizer.setMode(vizMode());

	function log(message) {
		state.debugMessages.push({ timestamp: new Date(), message });
		if (state.debugMessages.length > 100) {
			state.debugMessages.shift();
		}
		if (state.activeTab === SCREENS.DEBUG) {
			render();
		}
	}

	// --- Helpers ---------------------------------------------------------------
	function el(tag, cls, text) {
		const node = document.createElement(tag);
		if (cls) node.className = cls;
		if (text != null) node.textContent = text;
		return node;
	}

	function isListTab() {
		return (
			state.activeTab === SCREENS.BROWSER ||
			state.activeTab === SCREENS.PLAYLIST ||
			state.activeTab === SCREENS.LIBRARY ||
			state.activeTab === SCREENS.SETTINGS
		);
	}

	// --- List cursors ----------------------------------------------------------
	// The browser tab keeps the Browser component's own selectedIndex (it is
	// reset by loadDirectory); every other list tab uses state.cursors.
	// `tab` defaults to the active tab; pass one explicitly outside renders.
	function cursor(tab = state.activeTab) {
		return tab === SCREENS.BROWSER
			? browser.selectedIndex
			: (state.cursors[tab] ?? 0);
	}

	function setCursor(index, tab = state.activeTab) {
		if (tab === SCREENS.BROWSER) {
			browser.selectedIndex = index;
		} else {
			state.cursors[tab] = index;
		}
	}

	function vizMode() {
		const mode = config.get('visualizerMode');
		return VIZ_MODES.includes(mode) ? mode : 'albumart';
	}

	// Theme: one class per palette (default is classless) — blocks in
	// style.css; list must match the cycle order in applySetting().
	const THEMES = ['default', 'terminal', 'nord', 'dracula', 'gruvbox'];

	function applyTheme() {
		const theme = config.get('theme') || 'default';
		for (const name of THEMES) {
			document.body.classList.toggle(`theme-${name}`, name === theme);
		}
	}

	function listItems() {
		switch (state.activeTab) {
			case SCREENS.BROWSER:
				return browser.entries.map((entry) => ({
					icon: entry.isDirectory ? '▸' : entry.isAudio ? '♪' : '·',
					text: entry.isDirectory ? `${entry.name}/` : entry.name,
					audio: entry.isAudio,
				}));
			case SCREENS.PLAYLIST:
				return playlist.menu.map((entry, index) => ({
					icon: index === playlist.currentIndex ? '►' : '',
					text: entry.name,
					current: index === playlist.currentIndex,
					audio: true,
				}));
			case SCREENS.LIBRARY:
				return libraryLevel().rows;
			case SCREENS.SETTINGS:
				return config.menu.map((entry) => ({ icon: '·', text: entry.name }));
			case SCREENS.DEBUG:
				return [...state.debugMessages].reverse().map((entry) => ({
					icon: '',
					text: `[${entry.timestamp.toLocaleTimeString()}] ${entry.message}`,
				}));
			default:
				return [];
		}
	}

	function listLength() {
		return listItems().length;
	}

	function navigate(delta) {
		const length = listLength();
		if (length === 0) return;
		setCursor((cursor() + delta + length) % length);
	}

	// --- Library panel ----------------------------------------------------------
	// Views, drill navigation and the search input; listing data comes from
	// the Library stub until the scan/index backend lands (issues/023).
	const lib = {
		viewIndex: 0,
		// Drilled levels: { label, rows } — the track list snapshots at
		// descend time and the level remembers nothing else.
		stack: [],
	};
	// Smart views: view key → Library method (the row label is the view's).
	const LIB_SMART = {
		mostplayed: 'mostPlayed',
		recentadded: 'recentlyAdded',
		recentplayed: 'recentlyPlayed',
	};

	function libView() {
		return LIBRARY_VIEWS[lib.viewIndex];
	}

	function trackRows(tracks) {
		return tracks.map((track) => ({
			kind: 'track',
			path: track.path,
			icon: '♪',
			audio: true,
			text: `${track.artist} - ${track.title}`,
			current: playlist.current?.path === track.path,
		}));
	}

	// Rows + breadcrumb label for the level currently on screen. Root level
	// derives from the view (groups for the grouping views, tracks for the
	// smart views and search); drilled levels replay their snapshot.
	function libraryLevel() {
		const view = libView();
		if (lib.stack.length > 0) {
			return lib.stack[lib.stack.length - 1];
		}
		if (LIB_SMART[view.key]) {
			return {
				label: view.label,
				rows: trackRows(library[LIB_SMART[view.key]]()),
			};
		}
		switch (view.key) {
			case 'artists':
			case 'albums':
			case 'genres':
			case 'years':
				return {
					label: view.label,
					rows: library.groupBy(view.key).map((group) => ({
						kind: 'group',
						value: group.value,
						icon: '▸',
						text: `${group.value} (${group.count})`,
					})),
				};
			case 'search':
				return {
					label: state.libQuery
						? `Search: "${state.libQuery}"`
						: 'Search (type to filter)',
					rows: state.libQuery ? trackRows(library.search(state.libQuery)) : [],
				};
		}
	}

	function descendLib(row) {
		const view = libView();
		lib.stack.push({
			label: `${view.label} › ${row.value}`,
			rows: trackRows(library.tracksWhere(view.key, row.value)),
		});
		setCursor(0);
	}

	function ascendLib() {
		if (lib.stack.length === 0) return;
		lib.stack.pop();
		setCursor(0);
	}

	function setLibView(index) {
		lib.viewIndex = (index + LIBRARY_VIEWS.length) % LIBRARY_VIEWS.length;
		lib.stack = [];
		setCursor(0);
		renderLibrary();
	}

	function openLibraryEntry() {
		const row = libraryLevel().rows[cursor()];
		if (!row) return;
		if (row.kind === 'group') {
			descendLib(row);
		} else if (row.path) {
			playlist.add(row.path);
		}
	}

	function addAllLibrary() {
		const rows = libraryLevel().rows.filter((row) => row.path);
		playlist.addMultiple(rows.map((row) => row.path));
		showMessage(`Added ${rows.length} tracks to playlist`);
	}

	function renderLibrary() {
		const level = libraryLevel();
		const viewKey = libView().key;
		els.librarySubtabs.querySelectorAll('.subtab').forEach((sub) => {
			sub.classList.toggle('active', sub.dataset.view === viewKey);
		});
		els.libraryPath.textContent = `Library › ${level.label}`;
		els.libraryEmpty.textContent =
			viewKey === 'search'
				? 'Type to search the library.'
				: 'Library is empty. (Scan backend pending — issues/023.)';
		els.libraryEmpty.classList.toggle('hidden', level.rows.length > 0);
		renderList(els.libraryList, level.rows);
	}

	// --- Rendering ---------------------------------------------------------------
	// Panels are static markup toggled via display (demo pattern); renderers
	// only update their contents. Shortcut rows and header info are plain text
	// and change only on tab switch / visualizer mode change.

	// --- Windowed lists ---------------------------------------------------------
	// Only a slice of rows lives in the DOM; two spacers (px height == rows)
	// keep the active panel (the engine scroll container) at the full list
	// height so element scrollTop clamping and wheel chaining behave as with
	// a fully rendered list. Selection renders re-derive the window and
	// reveal via scrollIntoView; each panel's scroll listener re-derives the
	// window from the panel's scrollTop and never writes it (no loop).
	const OVERSCAN = 5;
	const EDGE = 2; // rows kept between the selection and the window edge
	const listWindows = new Map(); // container -> { first, top, scroll, items, selRow }

	// Viewport budget in rows for a list container. The library panel spends
	// its top rows on the pinned sub-tab bar; measured, not assumed, because
	// the view labels can wrap on narrow terminals (px == rows in the engine).
	function viewportRows(container) {
		let chrome = 0;
		if (container === els.libraryList) {
			chrome =
				Math.round(els.librarySubtabs.getBoundingClientRect().height) + 1;
		}
		return Math.max(8, win.innerHeight - 6 - chrome);
	}

	function listStateFor(container) {
		let st = listWindows.get(container);
		if (!st) {
			st = { first: 0, top: 0, scroll: 0, items: null, selRow: null };
			listWindows.set(container, st);
		}
		return st;
	}

	function activeListContainer() {
		switch (state.activeTab) {
			case SCREENS.BROWSER:
				return els.browserList;
			case SCREENS.PLAYLIST:
				return els.playlistList;
			case SCREENS.SETTINGS:
				return els.settingsList;
			case SCREENS.DEBUG:
				return els.debugList;
			case SCREENS.LIBRARY:
				return els.libraryList;
			default:
				return null;
		}
	}

	// Rebuild the visible window into `container`. No scrollTop writes.
	function paintWindow(container, items, first) {
		const len = items.length;
		const capacity = viewportRows(container);
		const st = listStateFor(container);
		const stop = Math.min(len, first + capacity + OVERSCAN);

		const topSpacer = el('div', 'list-spacer');
		topSpacer.style.height = `${first}px`;
		container.replaceChildren(topSpacer);
		let firstRow = null;
		let selRow = null;
		for (let i = first; i < stop; i++) {
			const item = items[i];
			const row = el('div', 'list-item');
			if (i === cursor()) {
				row.classList.add('selected');
				selRow = row;
			}
			if (item.current) row.classList.add('current');
			if (item.audio) row.classList.add('audio');
			row.appendChild(el('span', 'icon', item.icon || ''));
			row.appendChild(el('span', 'text', item.text));
			row.addEventListener('click', () => {
				if (cursor() === i) return;
				setCursor(i);
				render();
			});
			container.appendChild(row);
			if (!firstRow) firstRow = row;
		}
		const bottomSpacer = el('div', 'list-spacer');
		bottomSpacer.style.height = `${Math.max(0, len - stop)}px`;
		container.appendChild(bottomSpacer);

		st.first = first;
		st.items = items; // scroll reslicing reuses this (no per-event re-map)
		st.selRow = selRow;
		// Layout flushes on demand in TermDOM, so this reads fresh geometry.
		// The selected row sits at list offset `selected` regardless of the
		// window (topSpacer stands in for the rows above), so list offset ==
		// item index; `top` anchors the list inside its scrolling panel.
		const scroller = container.parentElement;
		const anchor = firstRow || topSpacer.nextSibling || container;
		st.top =
			anchor.getBoundingClientRect().top -
			scroller.getBoundingClientRect().top +
			scroller.scrollTop -
			first;
		// Baseline the scroll listener measures movement from.
		st.scroll = scroller.scrollTop;
	}

	// Selection-driven render: keep the selection at least EDGE rows inside
	// the window, then let the engine reveal the row in the panel scroller.
	function renderList(container, items) {
		const selected = cursor();
		const capacity = viewportRows(container);
		const len = items.length;
		const st = listStateFor(container);
		const maxFirst = Math.max(0, len - capacity);
		let first = Math.min(st.first, maxFirst);
		if (len > capacity) {
			if (selected < first + EDGE) {
				first = Math.max(0, selected - EDGE);
			} else if (selected > first + capacity - 1 - EDGE) {
				first = Math.min(maxFirst, selected - capacity + 1 + EDGE);
			}
		}
		paintWindow(container, items, first);
		st.selRow?.scrollIntoView({ block: 'nearest' });
		// The reveal scrolls; re-settle so it isn't read as user movement.
		st.scroll = container.parentElement.scrollTop;
	}

	// Wheel edge guard: a tick no scroll container can consume chains out of
	// the document to the terminal's own scrollback (TermDOM scrollByWheel),
	// which turns mouse reporting off — the terminal then scrolls MixShell's
	// frame off the screen, and since 0.1.10 the document also goes hidden
	// until the next keystroke. preventDefault opts out of the handoff, but
	// it also skips the engine's own scroll, so swallow only the ticks
	// nothing can move: either edge of the active panel's scroller, and
	// anywhere the pointer is not over a panel. The scroller is the panel
	// itself — except the library panel, whose scroll-container role lives
	// on the inner .panel-scroll wrapper (a non-scrolling panel would read
	// top=0/max=0 here and swallow every tick).
	document.addEventListener(
		'wheel',
		(event) => {
			const panel = event.target.closest('.panel.active');
			const scroller = panel?.querySelector('.panel-scroll') || panel;
			const top = scroller ? scroller.scrollTop : 0;
			const max = scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
			if (event.deltaY < 0 ? top <= 0 : top >= max) {
				event.preventDefault();
			}
		},
		{ passive: false },
	);

	// Terminal cell aspect (0.2.1 measureCell — issues/018 resolution):
	// measureCell never returns the engine's 8×16 guess — it resolves null
	// until the attach settles and when there is no answer, so the 2.0
	// default stands until a real answer lands; cellchange re-fires when
	// the measurement changes (first answer, font zoom).
	function setCellRatio(ratio, source, px) {
		DBG(`cell ratio ${ratio.toFixed(3)} via ${source}`);
		log(
			`Cell ${px.width}×${px.height} px → ratio ${ratio.toFixed(3)} (${source})`,
		);
		state.cellRatio = ratio;
		state.vizKey = null; // viz refits against the new ratio on next draw
		if (state.activeTab === SCREENS.MAIN) renderMain();
	}

	term.addEventListener('cellchange', (event) => {
		setCellRatio(event.height / event.width, 'cellchange', {
			width: event.width,
			height: event.height,
		});
	});
	attachReady
		.then(() => term.measureCell())
		.then((cell) => {
			if (cell) {
				setCellRatio(cell.height / cell.width, 'measureCell', cell);
			} else {
				log('measureCell: no answer, ratio stays 2.000');
			}
		});

	// Terminal resize: the art/viz box is budgeted from win.innerWidth/
	// innerHeight, so re-render main to refit it (drawViz refits itself via
	// the window-key check; renderArt refits via applyArtSize).
	win.addEventListener('resize', () => {
		if (state.activeTab === SCREENS.MAIN) renderMain();
	});

	// Scroll-driven render. The engine applies the offset synchronously in the
	// scrollTop setter and dispatches scroll after the paint, so scrollTop is
	// final here — no microtask. Element scroll does not bubble (only the
	// document's), hence one listener per scroll container; panels and the
	// library wrapper are static markup, so nothing rebinds on tab switch.
	// Reads scrollTop only. Items come from the last paintWindow; data
	// changes go through render() (renderList). The listener reads the list's
	// parent as the scroller, which is the panel everywhere except library
	// (there: the .panel-scroll wrapper — the element this listener is on).
	[...els.panels, els.libraryScroll].forEach((scrollEl) => {
		scrollEl.addEventListener('scroll', () => {
			const container = activeListContainer();
			if (!container) return;
			const st = listWindows.get(container);
			if (!st?.items) return;
			const scroller = container.parentElement;
			if (scroller.scrollTop === st.scroll) return;
			st.scroll = scroller.scrollTop; // settle even without a repaint
			const maxFirst = Math.max(0, st.items.length - viewportRows(container));
			const first = Math.max(
				0,
				Math.min(maxFirst, Math.floor(scroller.scrollTop - st.top) - OVERSCAN),
			);
			if (first !== st.first) {
				paintWindow(container, st.items, first);
			}
		});
	});

	function render() {
		renderStatus();
		switch (state.activeTab) {
			case SCREENS.MAIN:
				renderMain();
				break;
			case SCREENS.BROWSER:
				renderBrowser();
				break;
			case SCREENS.PLAYLIST:
				renderPlaylist();
				break;
			case SCREENS.LIBRARY:
				renderLibrary();
				break;
			case SCREENS.SETTINGS:
				renderSettings();
				break;
			case SCREENS.DEBUG:
				renderDebug();
				break;
		}
	}

	function updateHeaderInfo() {
		els.headerInfo.textContent = `viz: ${vizMode()}`;
	}

	function shortcutNodes(group) {
		const frag = document.createDocumentFragment();
		group.forEach(([key, label], i) => {
			if (i > 0) frag.appendChild(document.createTextNode(' · '));
			frag.appendChild(el('kbd', null, key));
			frag.appendChild(document.createTextNode(` ${label}`));
		});
		return frag;
	}

	function renderShortcuts() {
		els.shortcutsGlobal.replaceChildren(shortcutNodes(GLOBAL_SHORTCUTS));
		const local = TAB_SHORTCUTS[state.activeTab];
		els.shortcutsLocal.replaceChildren(
			local ? shortcutNodes(local) : document.createTextNode(''),
		);
	}

	function renderStatus() {
		let line;
		if (player.isPlaying) {
			const icon = player.isPaused ? '‖' : '▶';
			if (state.currentSong) {
				line = `${icon} ${state.currentSong.artist} - ${state.currentSong.title}`;
			} else {
				line = `${icon} Unknown track`;
			}
			line += ` | ${formatTime(state.currentTime)}/${formatTime(state.duration)}`;
		} else {
			line = `■ No track selected`;
		}
		line += ` | Vol: ${Math.round(player.volume * 100)}%`;
		els.status.textContent = line;
	}

	function renderMeta(container, pairs) {
		container.replaceChildren();
		for (const [label, value] of pairs) {
			const row = el('div', 'meta-row');
			row.appendChild(el('span', 'meta-label', label));
			row.appendChild(el('span', 'meta-value', value ?? ''));
			container.appendChild(row);
		}
	}

	// Two columns of label/value pairs (main panel track info). Each column
	// is its own block, so column 2 starts at one fixed offset no matter how
	// long the values in column 1 run.
	function renderMetaColumns(container, pairs) {
		container.replaceChildren();
		const wrap = el('div', 'meta-cols');
		const half = Math.ceil(pairs.length / 2);
		for (let i = 0; i < 2; i++) {
			const column = el('div', 'meta-col');
			for (const [label, value] of pairs.slice(i * half, (i + 1) * half)) {
				const pair = el('div', 'meta-pair');
				pair.appendChild(el('span', 'meta-label', label));
				pair.appendChild(el('span', 'meta-value', value ?? ''));
				column.appendChild(pair);
			}
			wrap.appendChild(column);
		}
		container.appendChild(wrap);
	}

	// --- Album art / visualizer canvases ---------------------------------------
	// #artCanvas carries the termdom-cellgrid context for album art ('blocks'
	// via drawImage — native half blocks — and charset art as per-cell
	// fillText). #vizCanvas carries the 2d context for the visualizer modes;
	// the engine samples its bitmap to half blocks. A canvas keeps its first
	// context type for life, hence two elements; exactly one is visible.
	function getArtGrid() {
		if (!artGrid) {
			artGrid = els.artCanvas.getContext('termdom-cellgrid');
		}
		return artGrid;
	}

	function getViz2d() {
		if (!viz2d) {
			viz2d = els.vizCanvas.getContext('2d');
		}
		return viz2d;
	}

	function showCanvas() {
		els.artBox.classList.remove('hidden');
		els.artCanvas.classList.remove('hidden');
		els.vizCanvas.classList.add('hidden');
	}

	function showViz() {
		els.artBox.classList.remove('hidden');
		els.vizCanvas.classList.remove('hidden');
		els.artCanvas.classList.add('hidden');
	}

	function hideArt() {
		state.artToken++;
		els.artBox.classList.add('hidden');
		els.artCanvas.classList.add('hidden');
		els.vizCanvas.classList.add('hidden');
	}

	// Fit an art aspect (w × h in cell space) into the main panel: 80% of
	// the usable width, capped by the full box height. The box itself fills
	// every row the panel has left under the track meta: panel height
	// (100vh - 6 = body padding 1+3 + #content border 2), meta block (3
	// text rows + margin 1+1), art border (2). Measured from the window,
	// not the DOM — reading the panel mid-layout is unstable. The art is
	// drawn centered in the box at the fitted size, so the box can be
	// taller than the art without stretching it (drawArt letterboxes;
	// flex-grow must stay off the wrapper — an unknown stretched height
	// makes the canvas grid unpredictable and distorts).
	// The width snaps to one of a few candidates below the maximum: single
	// rounding of rows is up to ±0.5 rows of error, worth 20-50% distortion
	// when the grid is only a few rows tall (narrow windows), so the pair
	// with the least aspect error wins. A candidate that exceeds the box
	// height is refit from the clamped rows instead.
	function fitArtSize(w, h) {
		const availW = Math.max(4, Math.floor((win.innerWidth - 8) * 0.8) - 4);
		const boxRows = Math.max(2, win.innerHeight - 13);
		let best = null;
		for (let cols = availW; cols >= Math.max(1, availW - 3); cols--) {
			let rows = Math.round((cols * h) / w);
			let fitCols = cols;
			if (rows > boxRows) {
				rows = boxRows;
				fitCols = Math.max(1, Math.round((rows * w) / h));
			}
			rows = Math.max(1, rows);
			const err = Math.abs(fitCols / rows - w / h) / (w / h);
			if (best === null || err < best.err) {
				best = { cols: fitCols, rows, err };
			}
		}
		return { cols: best.cols, rows: best.rows, boxRows };
	}

	// Size the wrapper: width snug around the art (border + side padding),
	// height the full leftover under the track meta (border only — .art has
	// no vertical padding). Returns the art fit plus the box grid the
	// canvas settles at: cols × boxRows.
	function applyArtSize(w, h) {
		const { cols, rows, boxRows } = fitArtSize(w, h);
		els.artBox.style.width = `${cols + 4}px`;
		els.artBox.style.height = `${boxRows + 2}px`;
		return { cols, rows, boxRows };
	}

	// Viz bitmap density: px per half-row. The engine samples the bitmap down
	// to cols × rows*2 half blocks regardless, so this only sets draw
	// resolution — 4 keeps the pure-JS rasterizer cheap at 15+ fps.
	const VIZ_DENSITY = 4;

	// Refit the wrapper and the bitmap to the window. The bitmap aspect must
	// match the box aspect in real terminal pixels (measured cell) or the
	// half-block sampling letterboxes/distorts, same as art sizing.
	function fitViz() {
		const { cols, boxRows } = applyArtSize(56, 14);
		state.vizCells = { cols, rows: boxRows };
		const ratio = state.cellRatio;
		const height = boxRows * 2 * VIZ_DENSITY;
		const width = Math.max(
			VIZ_DENSITY,
			Math.round((height * cols) / (boxRows * ratio)),
		);
		if (els.vizCanvas.width !== width) {
			els.vizCanvas.width = width;
		}
		if (els.vizCanvas.height !== height) {
			els.vizCanvas.height = height;
		}
	}

	// Colors resolve from the CSS vars each draw, so theme cycling recolors
	// the viz without extra wiring. System-color themes (terminal) return
	// names like "LinkText", which the engine's canvas color parser accepts.
	function vizColor(name, fallback) {
		const value = win
			.getComputedStyle(document.body)
			.getPropertyValue(name)
			.trim();
		return value || fallback;
	}

	function drawViz() {
		const ctx = getViz2d();
		if (!ctx) return;
		const key = `${win.innerWidth}x${win.innerHeight}`;
		if (!state.vizCells || state.vizKey !== key) {
			state.vizKey = key;
			fitViz();
		}
		const { cols, rows } = state.vizCells;
		const cell = {
			w: els.vizCanvas.width / cols,
			h: els.vizCanvas.height / rows,
		};
		const colors = {
			accent: vizColor('--accent', '#f87a52'),
			playing: vizColor('--playing', '#9ece6a'),
			muted: vizColor('--muted', 'gray'),
		};
		ctx.clearRect(0, 0, els.vizCanvas.width, els.vizCanvas.height);
		const t0 = performance.now();
		visualizer.draw(
			ctx,
			els.vizCanvas.width,
			els.vizCanvas.height,
			colors,
			cell,
		);
		const drawMs = performance.now() - t0;

		// Rolling 1s window of draw timestamps = achieved fps; draw cost is
		// an EMA so single slow frames don't flicker the readout.
		state.vizFrames.push(t0);
		while (state.vizFrames.length && t0 - state.vizFrames[0] >= 1000) {
			state.vizFrames.shift();
		}
		if (config.get('showFPS')) {
			state.vizDrawMs = state.vizDrawMs * 0.9 + drawMs * 0.1;
			drawFPSOverlay(ctx, colors, cell);
		}
	}

	function drawFPSOverlay(ctx, colors, cell) {
		ctx.font = `${Math.max(8, Math.round(cell.h * 0.9))}px monospace`;
		ctx.textAlign = 'right';
		ctx.textBaseline = 'top';
		ctx.fillStyle = colors.muted;
		ctx.fillText(
			`${state.vizFrames.length} fps ${state.vizDrawMs.toFixed(1)} ms`,
			els.vizCanvas.width - cell.w,
			Math.round(cell.h * 0.2),
		);
		ctx.textAlign = 'start';
		ctx.textBaseline = 'alphabetic';
	}

	function decodeArtBitmap(song) {
		if (song.artBitmap) return Promise.resolve(song.artBitmap);
		const bytes = song.images[0].data;
		const blob = new Blob([bytes], { type: sniffImageMime(bytes) });
		return win.createImageBitmap(blob).then((bitmap) => {
			song.artBitmap = bitmap;
			return bitmap;
		});
	}

	// Draw the bitmap at the fitted cols × rows, centered vertically at
	// `dy` inside the (possibly taller) box grid — never stretched to the
	// grid, or the letterbox rows become image distortion.
	function drawArt(bitmap, style, cols, rows, dy) {
		const ctx = getArtGrid();
		if (cols < 1 || rows < 1) return;
		ctx.clearRect(0, 0, ctx.cols, ctx.rows);

		if (style === 'blocks') {
			// The fit already matches the bitmap's cell aspect; the engine
			// draws it as native half blocks, two pixels a cell.
			ctx.drawImage(bitmap, 0, dy, cols, rows);
			return;
		}

		// Upstream #82 sampler: one pixel per cell — drawImage averages the
		// bitmap pixels each pixel covers — then luminance picks the charset
		// glyph and the pixel color paints it.
		if (!artSampler) artSampler = document.createElement('canvas');
		artSampler.width = cols;
		artSampler.height = rows;
		const sctx = artSampler.getContext('2d');
		sctx.drawImage(bitmap, 0, 0, cols, rows);
		const cells = sampleCells(sctx.getImageData(0, 0, cols, rows), style);
		for (let y = 0; y < rows; y++) {
			for (let x = 0; x < cols; x++) {
				const cell = cells[y][x];
				if (cell.color) {
					ctx.fillStyle = cell.color;
					ctx.fillText(cell.ch, x, y + dy);
				}
			}
		}
	}

	function renderArt() {
		const song = state.currentSong;
		if (!song?.images?.length) {
			hideArt();
			return;
		}
		showCanvas();
		const ctx = getArtGrid();
		ctx.clearRect(0, 0, ctx.cols, ctx.rows);
		const token = ++state.artToken;
		const style = config.get('albumArtStyle') || 'blocks';
		decodeArtBitmap(song).then(
			(bitmap) => {
				if (token !== state.artToken) return;
				// Bitmap pixels map to cells at the terminal's measured cell
				// aspect (measureCell/cellchange; 2:1 until the terminal's
				// cell-size answer lands — or forever if it never does).
				const aspect = cellAspect(bitmap.width, bitmap.height, state.cellRatio);
				const { cols, rows, boxRows } = applyArtSize(
					aspect.width,
					aspect.height,
				);
				const dy = (boxRows - rows) >> 1;
				// The engine relayouts the replaced canvas a frame or more after
				// the wrapper resizes; wait for the grid to match the box before
				// painting or the glyphs land in the previous box's grid.
				let tries = 0;
				const paint = () => {
					if (token !== state.artToken) return;
					const ctx = getArtGrid();
					if ((ctx.cols !== cols || ctx.rows !== boxRows) && ++tries < 30) {
						win.requestAnimationFrame(paint);
						return;
					}
					drawArt(bitmap, style, cols, rows, dy);
				};
				win.requestAnimationFrame(paint);
			},
			(err) => {
				if (token !== state.artToken) return;
				const reason = err?.message || String(err);
				log(`Album art decode failed: ${reason}`);
				DBG(`album art error: ${reason}`);
			},
		);
	}

	function renderMain() {
		const mode = vizMode();
		const playing = player.isPlaying && !player.isPaused;

		els.trackMeta.classList.toggle('hidden', !state.currentSong);
		els.noTrack.classList.toggle('hidden', Boolean(state.currentSong));

		if (state.currentSong) {
			// Column-major: first half fills column 1, second half column 2.
			renderMetaColumns(els.trackMeta, [
				['Artist', state.currentSong.artist],
				['Album', state.currentSong.album],
				['Genre', state.currentSong.genre],
				['Title', state.currentSong.title],
				['Track', state.currentSong.trackNumber],
				['Year', state.currentSong.year],
			]);
		}

		if (mode !== 'albumart' && playing) {
			state.artToken++;
			showViz();
			drawViz();
		} else if (state.currentSong?.images?.length) {
			renderArt();
		} else {
			hideArt();
		}
	}

	function renderBrowser() {
		els.browserPath.textContent = `Dir: ${browser.currentDirectory}`;
		renderList(els.browserList, listItems());
	}

	function renderPlaylist() {
		els.playlistInfo.textContent =
			`Playlist (${playlist.tracks.length} tracks) ` +
			`Shuffle: ${playlist.shuffle ? 'ON' : 'OFF'} ` +
			`Repeat: ${playlist.repeat ? 'ON' : 'OFF'}`;
		renderList(els.playlistList, listItems());
	}

	function renderSettings() {
		renderList(els.settingsList, listItems());
	}

	function renderDebug() {
		renderMeta(els.systemInfo, [
			['Node', process.version],
			['Platform', process.platform],
			[
				'Memory',
				`${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)} MB`,
			],
			['Messages', String(state.debugMessages.length)],
		]);
		renderList(els.debugList, listItems());
	}

	// --- Tabs ---------------------------------------------------------------
	function switchTab(name) {
		if (state.activeTab === name) return;
		state.activeTab = name;
		els.tabs.forEach((tab) => {
			tab.classList.toggle('active', tab.dataset.tab === name);
		});
		els.panels.forEach((panel) => {
			panel.classList.toggle('active', panel.id === `panel-${name}`);
		});
		if (name === SCREENS.PLAYLIST) {
			setCursor(playlist.currentIndex !== -1 ? playlist.currentIndex : 0, name);
		} else if (name === SCREENS.SETTINGS) {
			setCursor(0, name);
		} else if (name === SCREENS.BROWSER) {
			browser.selectedIndex = Math.max(
				0,
				Math.min(browser.selectedIndex, browser.entries.length - 1),
			);
		} else if (name === SCREENS.LIBRARY) {
			const max = libraryLevel().rows.length - 1;
			setCursor(Math.max(0, Math.min(cursor(name), max)), name);
		}
		if (name === SCREENS.MAIN) {
			if (player.isPlaying && !player.isPaused) startVisualizer();
		} else {
			stopVisualizer();
		}
		renderShortcuts();
		log(`Switched to tab: ${name}`);
		render();
	}

	els.tabs.forEach((tab) => {
		tab.addEventListener('click', () => switchTab(tab.dataset.tab));
	});

	// Library sub-tab row: static buttons like the header tabs; click or
	// the [ / ] keys switch views (renderLibrary keeps .active in step).
	LIBRARY_VIEWS.forEach((view, index) => {
		const sub = el('button', 'subtab', view.label);
		sub.dataset.view = view.key;
		sub.addEventListener('click', () => setLibView(index));
		els.librarySubtabs.appendChild(sub);
	});

	// --- Visualizer ---------------------------------------------------------------
	function startVisualizer() {
		stopVisualizer();
		if (vizMode() === 'albumart') return;

		state.vizHandler = (data) => visualizer.update(data);
		analyzer.on('analysis', state.vizHandler);

		const fps = config.get('visualizerFPS') || 30;
		state.vizInterval = setInterval(
			() => {
				if (
					state.activeTab === SCREENS.MAIN &&
					player.isPlaying &&
					!player.isPaused
				) {
					if (vizMode() !== 'albumart') {
						drawViz();
					}
				}
			},
			Math.round(1000 / fps),
		);
	}

	function stopVisualizer() {
		if (state.vizInterval) {
			clearInterval(state.vizInterval);
			state.vizInterval = null;
		}
		if (state.vizHandler) {
			analyzer.off('analysis', state.vizHandler);
			state.vizHandler = null;
		}
	}

	function cycleVisualizerMode() {
		const nextMode =
			VIZ_MODES[(VIZ_MODES.indexOf(vizMode()) + 1) % VIZ_MODES.length];
		config.set('visualizerMode', nextMode);
		visualizer.setMode(nextMode);
		log(`Visualizer mode: ${nextMode}`);
		if (player.isPlaying && !player.isPaused) {
			startVisualizer();
		} else {
			stopVisualizer();
		}
		updateHeaderInfo();
		render();
	}

	// --- Toast ---------------------------------------------------------------
	function showMessage(message) {
		if (!els.toast || !els.toastMsg) return;
		els.toastMsg.textContent = message;
		els.toast.classList.add('show');
		if (state.toastTimer) clearTimeout(state.toastTimer);
		state.toastTimer = setTimeout(() => {
			els.toast.classList.remove('show');
			state.toastTimer = null;
		}, 1500);
	}

	// --- Actions ---------------------------------------------------------------
	function quit() {
		stopVisualizer();
		state.artToken++;
		state.currentSong?.artBitmap?.close?.();
		player.stop();
		config.save();
		win.close();
	}

	function openBrowserEntry() {
		const result = browser.openSelected();
		if (result && result.type === 'file') {
			playlist.add(result.path);
		}
	}

	function addAllAudio() {
		const audioFiles = browser.findAudioFiles();
		playlist.addMultiple(audioFiles.map((file) => file.path));
		showMessage(`Added ${audioFiles.length} files to playlist`);
	}

	function playSelectedTrack() {
		const index = cursor();
		if (index >= 0 && index < playlist.length) {
			playlist.select(index);
			player.play();
		}
	}

	function deleteSelectedTrack() {
		const index = cursor();
		if (index >= 0 && index < playlist.length) {
			playlist.remove(index);
		}
	}

	function moveTrack(delta) {
		const index = cursor();
		if (delta < 0 && index > 0) {
			playlist.moveUp(index);
			setCursor(index - 1);
		} else if (delta > 0 && index >= 0 && index < playlist.length - 1) {
			playlist.moveDown(index);
			setCursor(index + 1);
		}
	}

	// Keyed on the selected config.menu entry's path, not the positional
	// index — positional cases break silently when rows reorder.
	function applySetting(index) {
		const entry = config.menu[index];
		if (!entry) return;
		switch (entry.path) {
			case 'default_dir':
				config.set('mediaDirectory', browser.currentDirectory);
				config.save();
				showMessage('Default directory set to current directory');
				break;
			case 'theme': {
				const themes = THEMES;
				const currentTheme = config.get('theme') || 'default';
				const newTheme =
					themes[(themes.indexOf(currentTheme) + 1) % themes.length];
				config.set('theme', newTheme);
				config.save();
				applyTheme();
				showMessage(`Theme: ${newTheme}`);
				break;
			}
			case 'audio_engine': {
				// One engine until 021 adds 'webaudio' — restore the cycle then.
				config.set('audioEngine', 'ffmpeg');
				config.save();
				showMessage('Audio Engine: ffmpeg (restart to apply)');
				break;
			}
			case 'albumart_style': {
				const styles = [
					'blocks',
					'basic',
					'binary',
					'braille',
					'braille_plus',
					'medium',
					'complex',
				];
				const current = config.get('albumArtStyle') || 'blocks';
				const newStyle = styles[(styles.indexOf(current) + 1) % styles.length];
				config.set('albumArtStyle', newStyle);
				config.save();
				if (vizMode() === 'albumart' && state.currentSong?.images?.length) {
					renderArt();
				}
				showMessage(`Album Art Style: ${newStyle}`);
				break;
			}
			case 'visualizer_quality': {
				const qualities = ['low', 'medium', 'high'];
				const current = config.get('visualizerQuality') || 'medium';
				const newQuality =
					qualities[(qualities.indexOf(current) + 1) % qualities.length];
				config.set('visualizerQuality', newQuality);
				config.save();
				analyzer.updateQualitySettings();
				showMessage(`Visualizer Quality: ${newQuality}`);
				break;
			}
			case 'visualizer_fps': {
				const fpsOptions = [5, 7, 10, 15, 30, 60];
				const current = config.get('visualizerFPS') || 30;
				const newFPS =
					fpsOptions[(fpsOptions.indexOf(current) + 1) % fpsOptions.length];
				config.set('visualizerFPS', newFPS);
				config.save();
				if (player.isPlaying && !player.isPaused) {
					startVisualizer();
				}
				showMessage(`Visualizer FPS: ${newFPS}`);
				break;
			}
			case 'visualizer_smoothing': {
				const smoothingOptions = [0.1, 0.3, 0.5, 0.7, 0.9];
				const current = config.get('visualizerSmoothing') || 0.3;
				const newSmoothing =
					smoothingOptions[
						(smoothingOptions.indexOf(current) + 1) % smoothingOptions.length
					];
				config.set('visualizerSmoothing', newSmoothing);
				config.save();
				analyzer.updateQualitySettings();
				showMessage(`Visualizer Smoothing: ${newSmoothing}`);
				break;
			}
			case 'show_fps': {
				const enabled = !config.get('showFPS');
				config.set('showFPS', enabled);
				config.save();
				showMessage(`FPS Counter: ${enabled ? 'ON' : 'OFF'}`);
				break;
			}
		}
	}

	// --- Keyboard ---------------------------------------------------------------
	document.addEventListener('keydown', (e) => {
		const key = e.key;

		// TermDOM 0.2.0 scrolls the active panel (or the document) on Space and
		// the up/down/page keys unless the keydown handler cancels them. We own
		// the screen: cancel every key we consume so lists don't scroll under
		// the app. Load-bearing, like the wheel guard below — without this the
		// engine double-actions play/volume/page presses with panel scrolls.
		// Ctrl/alt/meta combos are left alone so Ctrl-C/Ctrl-Z keep their
		// engine defaults (exit 130 / suspend).
		if (
			!e.ctrlKey &&
			!e.metaKey &&
			!e.altKey &&
			(key === KEYS.PLAY_PAUSE ||
				key === KEYS.VOLUME_UP ||
				key === KEYS.VOLUME_DOWN ||
				key === KEYS.PAGE_UP ||
				key === KEYS.PAGE_DOWN ||
				(e.target && e.target.tagName === 'BUTTON' && key === KEYS.SELECT))
		) {
			e.preventDefault();
		}

		// Library search input mode: printable keys build the query instead of
		// firing shortcuts ([ and ] still switch views; Backspace edits, Esc
		// clears). Everything else — Enter, arrows, page keys — falls through
		// to the normal handling below.
		if (
			state.activeTab === SCREENS.LIBRARY &&
			lib.stack.length === 0 &&
			libView().key === 'search'
		) {
			if (key === 'Backspace') {
				state.libQuery = state.libQuery.slice(0, -1);
				render();
				return;
			}
			if (key === 'Escape') {
				state.libQuery = '';
				render();
				return;
			}
			if (
				key.length === 1 &&
				!e.ctrlKey &&
				!e.metaKey &&
				!e.altKey &&
				key !== '[' &&
				key !== ']'
			) {
				state.libQuery += key;
				render();
				return;
			}
		}

		if (key >= '1' && key <= '6') {
			switchTab(TABS[Number(key) - 1]);
			return;
		}

		switch (key) {
			case KEYS.QUIT:
				quit();
				return;
			case KEYS.PLAY_PAUSE:
				player.togglePlayPause();
				render();
				return;
			case KEYS.STOP:
				player.stop();
				render();
				return;
			case KEYS.NEXT:
				player.next();
				render();
				return;
			case KEYS.PREVIOUS:
				player.previous();
				render();
				return;
		}

		if (isListTab() && (key === KEYS.PAGE_UP || key === KEYS.PAGE_DOWN)) {
			navigate(key === KEYS.PAGE_UP ? -10 : 10);
			render();
			return;
		}

		if (key === KEYS.VOLUME_UP || key === KEYS.VOLUME_DOWN) {
			const delta = key === KEYS.VOLUME_UP ? 0.05 : -0.05;
			if (state.activeTab === SCREENS.MAIN) {
				player.setVolume(Math.min(1, Math.max(0, player.volume + delta)));
			} else if (isListTab()) {
				navigate(delta > 0 ? -1 : 1);
			}
			render();
			return;
		}

		switch (state.activeTab) {
			case SCREENS.MAIN:
				if (key === KEYS.NAVIGATE_LEFT || key === KEYS.NAVIGATE_RIGHT) {
					// Seek-only during playback; idle = no-op. Tab switching
					// stays on 1-6 and mouse.
					if (player.isPlaying) {
						const delta = key === KEYS.NAVIGATE_LEFT ? -SEEK_STEP : SEEK_STEP;
						player.seek(player.position + delta);
					}
					return;
				}
				if (key === 'v') cycleVisualizerMode();
				break;

			case SCREENS.BROWSER:
				if (key === KEYS.NAVIGATE_LEFT) browser.goBack();
				else if (key === KEYS.SELECT) openBrowserEntry();
				else if (key === 'a') addAllAudio();
				break;

			case SCREENS.PLAYLIST:
				if (key === KEYS.SELECT) playSelectedTrack();
				else if (key === KEYS.DELETE) deleteSelectedTrack();
				else if (key === 'u') moveTrack(-1);
				else if (key === 'd') moveTrack(1);
				else if (key === 'c') playlist.clear();
				else if (key === 'w') {
					playlist.save('./playlist.json');
					showMessage('Playlist saved to playlist.json');
				} else if (key === 'r') playlist.toggleRepeat();
				else if (key === 'h') playlist.toggleShuffle();
				break;

			case SCREENS.LIBRARY:
				if (key === '[') setLibView(lib.viewIndex - 1);
				else if (key === ']') setLibView(lib.viewIndex + 1);
				else if (key === KEYS.SELECT) openLibraryEntry();
				else if (key === KEYS.NAVIGATE_LEFT) ascendLib();
				else if (key === 'a') addAllLibrary();
				break;

			case SCREENS.SETTINGS:
				if (key === KEYS.SELECT) applySetting(cursor());
				break;
		}

		render();
	});

	// --- Component events ---------------------------------------------------------------
	player.on('play', (track) => {
		DBG(`play event: ${track.name}`);
		log(`Now playing: ${track.name}`);
		startVisualizer();
		render();
	});
	player.on('pause', () => {
		stopVisualizer();
		render();
	});
	player.on('resume', () => {
		startVisualizer();
		render();
	});
	player.on('stop', () => {
		stopVisualizer();
		analyzer.reset();
		render();
	});
	player.on('timeUpdate', (currentTime, duration) => {
		state.currentTime = currentTime;
		state.duration = duration;
		renderStatus();
	});
	player.on('metadataUpdate', handleMetadataUpdate);
	player.on('error', handleError);
	player.on('debug', log);

	playlist.on('updated', () => {
		if (state.activeTab === SCREENS.PLAYLIST) {
			setCursor(
				playlist.currentIndex !== -1 ? playlist.currentIndex : 0,
				SCREENS.PLAYLIST,
			);
		}
		render();
	});
	playlist.on('trackChanged', () => {
		if (state.activeTab === SCREENS.PLAYLIST) {
			setCursor(playlist.currentIndex, SCREENS.PLAYLIST);
		}
		render();
	});

	browser.on('directoryLoaded', (directory) => {
		log(`Loaded directory: ${directory}`);
		render();
	});
	browser.on('fileSelected', (file) => {
		log(`Selected file: ${file.name}`);
	});

	// --- Metadata ---------------------------------------------------------------
	function handleMetadataUpdate(metadata) {
		DBG(`metadataUpdate: ${metadata.title}`);
		state.currentSong = metadata;
		const { images, ...meta } = metadata;
		log(`Loaded metadata: ${JSON.stringify(meta)}`);
		render();
	}

	function handleError(error) {
		DBG(`error event: ${error?.message}`);
		stopVisualizer();
		term.dispose().then(() => {
			console.error(error);
			process.exit(1);
		});
	}

	// --- Resize ---------------------------------------------------------------
	// Sizing is CSS-driven: the <img> reflows via object-fit, the cellgrid
	// canvas re-derives cols/rows from its box and repaints through render().
	new win.ResizeObserver(() => {
		render();
	}).observe(document.body);

	// --- Initial paint ---------------------------------------------------------------
	applyTheme();
	updateHeaderInfo();
	renderShortcuts();
	render();

	return { log, showMessage, cleanup: quit };
}

function formatTime(seconds) {
	const mins = Math.floor(seconds / 60);
	const secs = Math.floor(seconds % 60);
	return `${mins}:${secs.toString().padStart(2, '0')}`;
}
