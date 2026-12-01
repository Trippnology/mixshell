import path from 'node:path';
import { createDurationService } from '../components/durations.js';
import { saveSession } from '../components/session.js';
import { KEYS, REPEAT_LABELS, SCREENS } from '../constants.js';
import { friendlyDeviceName } from '../utils/audioDevices.js';
import { DBG } from '../utils/debug.js';
import { findFolderArt } from '../utils/folderArt.js';
import { formatLongTime, formatTime } from '../utils/format.js';
import { graphicsLabel } from '../utils/terminalGraphics.js';
import { createArtPane } from './artPane.js';
import { createConfirm } from './confirmPrompt.js';
import {
	globalShortcuts,
	SEARCH_SHORTCUTS,
	SETTINGS_DEVICE_SHORTCUTS,
	SETTINGS_DIR_SHORTCUTS,
	THEMES,
	tabShortcuts,
	VIZ_BARS,
	VIZ_MODES,
} from './constants.js';
import { makeEl } from './dom.js';
import { createGoToPrompt } from './goToPrompt.js';
import { createLibraryPanel } from './libraryPanel.js';
import { createListView } from './listView.js';
import { createOnboarding } from './onboarding.js';
import { createPlaylistPanel } from './playlistPanel.js';
import { createSettingsPanel } from './settingsPanel.js';
import { isPlain, packShortcuts } from './shortcuts.js';
import { createSplash } from './splash.js';
import { MODES, Visualizer } from './visualizer/index.js';

export function init(term, app, attachReady) {
	const { document } = term;
	const win = term.window;
	const {
		player,
		playlist,
		browser,
		config,
		library,
		analyzer,
		debug,
		startDirectory,
		startupNotices = [],
	} = app;

	const $ = (sel) => document.querySelector(sel);

	// Debug tab is developer tooling: hidden without --debug, stripped
	// before the els snapshot so every tab list derives from clean markup.
	if (!debug) {
		$('[data-tab="debug"]')?.remove();
		$('#panel-debug')?.remove();
	}

	const els = {
		tabbar: $('#tabs'),
		tabs: [...document.querySelectorAll('.tab')],
		panels: [...document.querySelectorAll('.panel')],
		headerInfo: $('#headerInfo'),
		artBox: $('#artBox'),
		artCanvas: $('#artCanvas'),
		vizCanvas: $('#vizCanvas'),
		trackMeta: $('#trackMeta'),
		noTrack: $('#noTrack'),
		splash: $('#splashCanvas'),
		browserPath: $('#browserPath'),
		browserList: $('#browserList'),
		playlistInfo: $('#playlistInfo'),
		playlistList: $('#playlistList'),
		playlistEmpty: $('#playlistEmpty'),
		librarySubtabs: $('#librarySubtabs'),
		libraryPath: $('#libraryPath'),
		libraryList: $('#libraryList'),
		libraryEmpty: $('#libraryEmpty'),
		settingsSubtabs: $('#settingsSubtabs'),
		settingsPath: $('#settingsPath'),
		settingsList: $('#settingsList'),
		systemInfo: $('#systemInfo'),
		debugList: $('#debugList'),
		shortcutsGlobal: $('#shortcutsGlobal'),
		shortcutsLocal: $('#shortcutsLocal'),
		seekRow: $('#seekRow'),
		seekBar: $('#seekBar'),
		seekClock: $('#seekClock'),
		status: $('#status'),
		toast: $('#toast'),
		toastMsg: $('#toastMsg'),
	};

	const tabs = els.tabs.map((tab) => tab.dataset.tab);

	// Chrome row counts (issues/066). The footer's count is computed from
	// the packed lines — never measured, so it cannot change when the seek
	// row hides. The header's is measured from the tab bar's content height.
	// Both are handed to CSS as custom properties; every chrome size and
	// every panel budget derives from them.
	let footerRows = 4;
	let headerRows = 1;

	// Library › Search at root level captures plain typing, so its footer
	// uses a dedicated row and drops the global row (issues/052).
	function isSearchRoot() {
		return state.activeTab === SCREENS.LIBRARY && libraryPanel.isSearchRoot();
	}

	// Local shortcuts depend on the tab and its current view/drill state.
	function localShortcutEntries() {
		let local = isSearchRoot()
			? SEARCH_SHORTCUTS
			: state.activeTab === SCREENS.SETTINGS && settingsPanel.isDeviceList()
				? SETTINGS_DEVICE_SHORTCUTS
				: state.activeTab === SCREENS.SETTINGS && settingsPanel.isDrilled()
					? SETTINGS_DIR_SHORTCUTS
					: tabShortcuts(config.get('seekStep'))[state.activeTab];
		// `t` only applies on the Most Played view (issues/032).
		if (
			state.activeTab === SCREENS.LIBRARY &&
			libraryPanel.isMostPlayedView()
		) {
			local = [...local, ['t', 'Timeframe']];
		}
		return local ?? [];
	}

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
		currentSong: null,
		currentTime: 0,
		duration: 0,
		// Starred track paths (issues/045) — refreshed from the library on
		// every 'updated'; the browser/playlist icons read this set.
		favPaths: new Set(),
		debugMessages: [],
		toastTimer: null,
		// Onboarding advice waits for scanDone when a scan was started:
		// scanProgress owns the single toast slot until then (issues/060).
		adviceAfterScan: false,
		vizInterval: null,
		vizHandler: null,
	};

	// Filter mode (issues/040): Ctrl+F on the browser/playlist lists opens
	// a key-capture input (deviation from the issue's type-to-search —
	// plain typing must keep firing the tab shortcuts). One mode at a
	// time; the query lives only while the mode is open. `map` is the
	// filtered index -> real index the render-time slice produces.
	const filter = {
		open: false,
		query: '',
		pos: 0,
		baseCursor: 0,
		map: [],
	};

	// Go-to prompt for the browser tab; owns its keys while open, above
	// digits/globals and the filter (issues/051).
	const goToBrowser = createGoToPrompt();

	const visualizer = new Visualizer();
	visualizer.setMode(vizMode());
	syncVizNeeds();
	const artPane = createArtPane({
		els,
		win,
		document,
		config,
		visualizer,
		log,
	});
	// Idle letter field (issues/049): shown by renderMain while nothing is
	// playing, hidden the moment a track loads or resumes.
	const splash = createSplash({ els, win, document });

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
	const el = makeEl(document);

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

	function applyTheme() {
		const theme = config.get('theme') || 'default';
		for (const name of THEMES) {
			document.body.classList.toggle(`theme-${name}`, name === theme);
		}
	}

	function listItems() {
		switch (state.activeTab) {
			case SCREENS.BROWSER: {
				const items = browser.entries.map((entry) => ({
					icon: entry.isDirectory
						? '▸'
						: entry.isPlaylist
							? '≡'
							: entry.isAudio
								? state.favPaths.has(entry.path)
									? '★'
									: '♪'
								: '·',
					text: entry.isDirectory ? `${entry.name}/` : entry.name,
					audio: entry.isAudio,
				}));
				// Filter matches file and directory names (issues/040).
				return applyFilter(items, (item) => item.text);
			}
			case SCREENS.PLAYLIST: {
				// Per-row durations (issues/046): one cache read per render,
				// suffix after the track details — unknown tracks get none.
				const durations = library.durationsByPaths(
					playlist.tracks.map((track) => track.path),
				);
				const items = playlist.tracks.map((track, index) => {
					const seconds = durations.get(track.path);
					return {
						icon:
							index === playlist.currentIndex
								? '►'
								: state.favPaths.has(track.path)
									? '★'
									: '',
						text: track.name,
						// Own span, default text colour (listView suffix).
						suffix: seconds > 0 ? ` · ${formatTime(seconds)}` : '',
						current: index === playlist.currentIndex,
						audio: true,
					};
				});
				// Filter matches whatever the row renders plus the path, so
				// title/artist in folder-structured names still hit
				// (issues/040).
				return applyFilter(
					items,
					(_item, i) => `${playlist.tracks[i].name} ${playlist.tracks[i].path}`,
				);
			}
			case SCREENS.LIBRARY:
				// Keep filter.map/length in step while typing (the panel's
				// render applies the same filter to the visible rows).
				return applyFilter(libraryPanel.rows(), (item) => item.text);
			case SCREENS.SETTINGS:
				return settingsPanel.rows();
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

	// --- Filter mode (issues/040, Library in issues/052) -----------------------
	// Opened by Ctrl+F on Browser/Playlist/Library and cleared by switchTab,
	// so filter.open alone means "filtering".

	function openFilter() {
		filter.open = true;
		filter.query = '';
		filter.pos = 0;
		// The real cursor when the mode opened — closeFilter falls back to
		// it when the filtered view ends with nothing selected.
		filter.baseCursor = cursor();
		filter.map = [];
	}

	// Exit filter mode: put the real cursor on the row the filtered view
	// had selected ("clearing the filter restores the unfiltered list with
	// the cursor on the selected row"), then clear the state.
	function closeFilter() {
		const real = filter.map[cursor()];
		setCursor(real === undefined ? filter.baseCursor : real);
		filter.open = false;
		filter.query = '';
		filter.pos = 0;
		filter.map = [];
	}

	// Render-time slice over the full row arrays — the underlying
	// Browser.entries / Playlist.tracks are never spliced. Recomputes the
	// index map, so mid-filter actions and closeFilter can resolve back to
	// the real rows. An empty query matches everything ("x".includes(""))
	// and the map comes out an identity.
	function applyFilter(items, haystack) {
		if (!filter.open) {
			filter.map = [];
			return items;
		}
		const query = filter.query.toLowerCase();
		filter.map = [];
		const filtered = [];
		for (let i = 0; i < items.length; i++) {
			if (haystack(items[i], i).toLowerCase().includes(query)) {
				filtered.push(items[i]);
				filter.map.push(i);
			}
		}
		return filtered;
	}

	// Typing shrinks the filtered list — keep the selection on the same real
	// row. If that row was filtered away, jump to the top result (issues/052).
	function clampFilteredCursor() {
		// filter.map still reflects the previous query (render runs after
		// key handling) — resolve the selected row to its real index first.
		const current = filter.map[cursor()];
		const length = listLength(); // re-applies filter, rebuilding map
		if (length === 0 || current === undefined) {
			setCursor(0);
		} else {
			setCursor(Math.max(0, filter.map.indexOf(current)));
		}
	}

	// Title-line feedback: query + text cursor, save-prompt style.
	function filterSuffix() {
		if (!filter.open) return '';
		return ` · Filter: "${filter.query.slice(0, filter.pos)}▌${filter.query.slice(filter.pos)}"`;
	}

	// Mid-filter actions resolve the real row through the index map (the
	// cursor indexes the filtered view while filtering). Plain Enter doesn't
	// come through here — closeFilter() restores the real cursor first.
	function realIndex() {
		return filter.open ? (filter.map[cursor()] ?? -1) : cursor();
	}

	function filteredBrowserEntry() {
		return browser.entries[realIndex()] ?? null;
	}

	// Key capture while filtering (issues/040): printable and editing keys
	// build the query; Esc closes and clears it; plain Enter closes so the
	// fall-through action runs on the restored real cursor, while the
	// Alt/Shift/Ctrl+Enter queue variants keep the filter open and resolve
	// through the index map. Arrows/PageUp/PageDown also fall through so
	// the filtered list stays walkable while typing — the save-prompt
	// precedent parks those, but a filter you can't navigate is useless.
	// Runs in the save prompt's slot, before the digit/global handlers.
	function filterKey(e) {
		const keyName = e.key;
		if (keyName === 'Escape') {
			closeFilter();
			return true;
		}
		if (keyName === 'Enter') {
			if (!e.altKey && !e.shiftKey && !e.ctrlKey) closeFilter();
			return false;
		}
		if (keyName === 'Backspace') {
			if (filter.pos > 0) {
				filter.query =
					filter.query.slice(0, filter.pos - 1) +
					filter.query.slice(filter.pos);
				filter.pos--;
				clampFilteredCursor();
			}
			return true;
		}
		if (keyName === 'Delete') {
			if (filter.pos < filter.query.length) {
				filter.query =
					filter.query.slice(0, filter.pos) +
					filter.query.slice(filter.pos + 1);
				clampFilteredCursor();
			}
			return true;
		}
		if (keyName === 'ArrowLeft') {
			filter.pos = Math.max(0, filter.pos - 1);
			return true;
		}
		if (keyName === 'ArrowRight') {
			filter.pos = Math.min(filter.query.length, filter.pos + 1);
			return true;
		}
		if (keyName === 'Home') {
			filter.pos = 0;
			return true;
		}
		if (keyName === 'End') {
			filter.pos = filter.query.length;
			return true;
		}
		if (keyName.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
			filter.query =
				filter.query.slice(0, filter.pos) +
				keyName +
				filter.query.slice(filter.pos);
			filter.pos++;
			clampFilteredCursor();
			return true;
		}
		return false;
	}

	// --- Rendering ---------------------------------------------------------------
	// Panels are static markup toggled via display (demo pattern); renderers
	// only update their contents. Shortcut rows and header info are plain text
	// and change only on tab switch / visualizer mode change.

	// --- Windowed lists ---------------------------------------------------------
	// Windowing and the scroll listeners live in listView.js; this switch
	// resolves the active list container.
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

	const listView = createListView({
		document,
		getViewportBase: () => win.innerHeight - footerRows - headerRows - 2,
		getCursor: () => cursor(),
		setCursor,
		onSelectionChange: () => render(),
		onActivate: activateRow,
		activeContainer: activeListContainer,
	});

	// --- Onboarding (issues/041) -------------------------------------------------
	const LOAD_ADVICE = 'Visit the Library or Browser to load music';
	// First-run setup as a real top-layer <dialog> (termdom showModal — the
	// page behind is inert, so nothing else needs parking). Completion hands
	// back the chosen directory + scan answer: the app browser follows the
	// new media directory and the scan runs through the same toast/error
	// path as the settings rescan.
	// Shared with Settings › Media Directory (issues/055): a failed reload
	// keeps the current listing and toasts the reason (issues/054).
	function reloadBrowserDirectory(dir) {
		if (!browser.loadDirectory(dir)) {
			showMessage(browser.lastError.error);
		}
	}
	const onboarding = createOnboarding({
		document,
		el,
		config,
		log,
		startDirectory,
		onFinished: ({ dir, scan }) => {
			state.adviceAfterScan = scan && playlist.tracks.length === 0;
			if (!scan && playlist.tracks.length === 0) showMessage(LOAD_ADVICE);
			if (dir) reloadBrowserDirectory(dir);
			if (scan) {
				showMessage('Scanning library…');
				library.scan().catch((error) => {
					state.adviceAfterScan = false;
					handleError(error);
				});
			}
			// The modal is closed now: queued startup notices can finally own
			// the toast slot (issues/063). Goes last so a real failure wins
			// over the follow-up advice/scan messages.
			showStartupNotice();
		},
	});

	// --- Library panel ----------------------------------------------------------
	// View stack, drill navigation and search input live in libraryPanel.js.
	const libraryPanel = createLibraryPanel({
		library,
		player,
		playlist,
		els,
		el,
		getCursor: () => cursor(),
		setCursor,
		// While filtering the cursor is an index into the filtered view;
		// resolve it through the map so Library actions hit the real row.
		selectedRow: () => libraryPanel.rows()[realIndex()],
		// Ctrl+F filter, wired here because the filter state lives in the
		// controller (issues/040). Library renders its list itself.
		filterRows: (rows) => applyFilter(rows, (item) => item.text),
		showMessage,
		refreshShortcuts: () => renderShortcuts(),
		renderList: listView.render,
		pathSuffix: filterSuffix,
	});

	// One Y/N prompt for every host (issues/031, /053, /057): the newest
	// question replaces the old one, and the controller routes its keys
	// ahead of the per-tab prompts.
	const confirm = createConfirm({ showMessage, hideMessage });

	// --- Settings panel -----------------------------------------------------------
	// Sub-screen grouping of config rows lives in settingsPanel.js
	// (issues/024); rows + labels come from Config's settingsViews. The
	// Library view drills into the scan roots (issues/031).
	const settingsPanel = createSettingsPanel({
		config,
		library,
		analyzer,
		syncVizNeeds,
		els,
		el,
		getCursor: () => cursor(),
		setCursor,
		showMessage,
		hideMessage,
		confirm,
		refreshShortcuts: () => renderShortcuts(),
		onScanError: handleError,
		renderList: listView.render,
		applyTheme,
		runOnboarding: () => onboarding.start(),
		onMediaDirectoryChanged: reloadBrowserDirectory,
		onArtStyleChanged: () => {
			if (vizMode() === 'albumart' && state.currentSong?.images?.length) {
				artPane.renderArt(state.currentSong);
			}
		},
		startVisualizer,
	});

	// --- Playlist panel -----------------------------------------------------------
	// Save prompt + open flow (issues/028) live in playlistPanel.js; the
	// controller renders the prompt line and routes keys through the panel.
	const playlistPanel = createPlaylistPanel({
		playlist,
		library,
		browser,
		config,
		showMessage,
		hideMessage,
		confirm,
		switchTab,
	});

	// --- Playlist totals (issues/046) ----------------------------------------------
	// Duration cache + totals for the playlist header. The service probes
	// only the tracks currently queued (playlist 'updated'), never the
	// library; playback fills its own duration in via the 'play' handler.
	const durations = createDurationService({ library, playlist });
	durations.refresh();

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
		artPane.setCellRatio(ratio, px);
		visualizer.setCellRatio(ratio);
		splash.setCellRatio(ratio);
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
	// innerHeight, so re-render to refit it (drawViz refits itself via the
	// window-key check; renderArt refits via applyArtSize). The body
	// ResizeObserver below covers this — body is min-height: 100vh, so it
	// resizes with the terminal.
	function render() {
		// Repack the footer and remeasure the header first: every budget
		// below (and the art box's flex height) reads the counts set here.
		renderShortcuts();
		renderStatus();
		// Leaving the Main tab stops the splash (its rAF loop and mouse
		// listeners only run while the field is on screen).
		if (state.activeTab !== SCREENS.MAIN) splash.hide();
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
				libraryPanel.render();
				break;
			case SCREENS.SETTINGS:
				settingsPanel.render();
				break;
			case SCREENS.DEBUG:
				renderDebug();
				break;
		}
	}

	function updateHeaderInfo() {
		const vol = player.muted ? 'muted' : `${Math.round(player.volume * 100)}%`;
		els.headerInfo.textContent = `Viz: ${vizMode()} · Vol: ${vol}`;
	}

	// One line of shortcuts: keys and labels separated by middle dots.
	function shortcutLine(line) {
		const div = el('div', 'shortcut-line');
		line.forEach(([key, label], i) => {
			if (i > 0) div.appendChild(document.createTextNode(' · '));
			div.appendChild(el('kbd', null, key));
			div.appendChild(document.createTextNode(` ${label}`));
		});
		return div;
	}

	// Pack both rows, measure the header, publish the sizes, draw. Called on
	// tab switch, view change, drill and resize.
	function renderShortcuts() {
		const cols = Math.max(0, win.innerWidth - 2);
		const globalLines = isSearchRoot()
			? []
			: packShortcuts(globalShortcuts(tabs.length), cols);
		const localLines = packShortcuts(localShortcutEntries(), cols);
		footerRows = localLines.length + globalLines.length + 2;
		headerRows = Math.max(
			1,
			Math.round(els.tabbar.getBoundingClientRect().height),
		);
		const root = document.documentElement.style;
		root.setProperty('--footer-rows', `${footerRows}px`);
		root.setProperty('--header-rows', `${headerRows}px`);
		els.shortcutsGlobal.replaceChildren(...globalLines.map(shortcutLine));
		els.shortcutsLocal.replaceChildren(...localLines.map(shortcutLine));
	}

	function renderStatus() {
		let line;
		if (player.isActive) {
			const icon = player.isPaused ? '‖' : '▶';
			if (state.currentSong) {
				line = `${icon} ${state.currentSong.artist} - ${state.currentSong.title}`;
			} else {
				line = `${icon} Unknown track`;
			}
		} else {
			line = `■ No track selected`;
		}
		els.status.textContent = line;
		renderSeekBar();
	}

	// Seek bar row (issues/038): <progress> + clock, plain DOM updated per
	// timeUpdate (1 Hz while playing, frozen while paused — timeUpdate does
	// not fire then). Unknown duration → no fraction to fill: bar hidden,
	// elapsed-only clock. The footer pins rows to the bottom, so hiding the
	// row leaves the old three-row footer geometry.
	function renderSeekBar() {
		const playing = player.isActive;
		els.seekRow.classList.toggle('hidden', !playing);
		if (!playing) return;
		const known = state.duration > 0;
		els.seekBar.classList.toggle('hidden', !known);
		if (known) {
			els.seekClock.textContent = `${formatTime(state.currentTime)} / ${formatTime(state.duration)}`;
			els.seekBar.max = state.duration;
			els.seekBar.value = state.currentTime;
		} else {
			els.seekClock.textContent = formatTime(state.currentTime);
		}
	}

	// Label/value rows. columns=2 renders the main panel's two-column
	// block layout — each column is its own block, so column 2 starts at
	// one fixed offset no matter how long the values in column 1 run.
	function renderMeta(container, pairs, columns = 1) {
		container.replaceChildren();
		const two = columns === 2;
		const wrap = two ? el('div', 'meta-cols') : container;
		const half = Math.ceil(pairs.length / columns);
		for (let c = 0; c < columns; c++) {
			const column = two ? el('div', 'meta-col') : wrap;
			for (const [label, value] of pairs.slice(c * half, (c + 1) * half)) {
				const pair = el('div', two ? 'meta-pair' : 'meta-row');
				pair.appendChild(el('span', 'meta-label', label));
				pair.appendChild(el('span', 'meta-value', value ?? ''));
				column.appendChild(pair);
			}
			if (two) wrap.appendChild(column);
		}
		if (two) container.appendChild(wrap);
	}

	function renderMain() {
		const mode = vizMode();
		const playing = player.isPlaying && !player.isPaused;

		// Idle splash (issues/049): the letter field stands in for the art
		// box when nothing is loaded or playback stopped; a paused track
		// keeps its art and meta, and so does one the next is replacing.
		const idle = !player.isActive && !player.isPaused;
		els.noTrack.classList.toggle('hidden', !idle);
		els.trackMeta.classList.toggle('hidden', idle || !state.currentSong);

		if (idle) {
			artPane.hide();
			splash.show();
			return;
		}
		splash.hide();

		if (state.currentSong) {
			// Column-major: first half fills column 1, second half column 2.
			renderMeta(
				els.trackMeta,
				[
					['Artist', state.currentSong.artist],
					['Album', state.currentSong.album],
					['Genre', state.currentSong.genre],
					['Title', state.currentSong.title],
					['Track', state.currentSong.trackNumber],
					['Year', state.currentSong.year],
				],
				2,
			);
		}

		if (mode !== 'albumart' && playing) {
			artPane.drawViz();
		} else {
			artPane.renderArt(state.currentSong);
		}
	}

	function renderBrowser() {
		els.browserPath.textContent = `Dir: ${browser.currentDirectory}${filterSuffix()}${goToBrowser.suffix()}`;
		listView.render(els.browserList, listItems());
	}

	// Totals suffix (issues/046): ` · 12:43:11 total · 9:12 left · 3
	// unknown`. Elapsed of the playing track comes out of `left`; with
	// nothing playing the full pass remains. Unknown durations are
	// counted, never guessed; an all-unknown queue skips the time parts.
	function playlistTotalsSuffix() {
		const { total, left, unknown } = durations.totals({
			elapsed: player.isPlaying ? state.currentTime : 0,
		});
		const parts = [];
		if (total > 0) {
			parts.push(`${formatLongTime(total)} total`);
			parts.push(`${formatLongTime(left)} left`);
		}
		if (unknown > 0) parts.push(`${unknown} unknown`);
		return parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
	}

	function renderPlaylistHeader() {
		const prompt = playlistPanel.getPrompt();
		if (prompt) {
			const { text, pos, base } = prompt;
			els.playlistInfo.textContent = `Save playlist (from ${base}; Enter: save · Esc: cancel): ${text.slice(0, pos)}▌${text.slice(pos)}`;
		} else {
			els.playlistInfo.textContent =
				`Playlist (${playlist.tracks.length} tracks${playlistTotalsSuffix()}) ` +
				`Shuffle: ${playlist.shuffle ? 'ON' : 'OFF'} ` +
				`Repeat: ${REPEAT_LABELS[playlist.repeat] ?? 'OFF'}${filterSuffix()}`;
		}
	}

	function renderPlaylist() {
		renderPlaylistHeader();
		els.playlistEmpty.classList.toggle('hidden', playlist.tracks.length > 0);
		listView.render(els.playlistList, listItems());
	}

	function renderDebug() {
		renderMeta(els.systemInfo, [
			['Node', process.version],
			['Platform', process.platform],
			['Graphics', graphicsLabel()],
			[
				'Memory',
				`${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)} MB`,
			],
			['Messages', String(state.debugMessages.length)],
		]);
		listView.render(els.debugList, listItems());
	}

	// --- Tabs ---------------------------------------------------------------
	function switchTab(name) {
		if (state.activeTab === name) return;
		// Leaving the playlist tab cancels an open save prompt (issues/028).
		if (state.activeTab === SCREENS.PLAYLIST) {
			playlistPanel.cancelPrompt();
		}
		// Leaving the tab clears the filter (issues/040) — closeFilter's
		// cursor restore is overwritten by the per-tab cursor resets below.
		if (filter.open) closeFilter();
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
			const max = libraryPanel.rows().length - 1;
			setCursor(Math.max(0, Math.min(cursor(name), max)), name);
		}
		if (name === SCREENS.MAIN) {
			if (player.isPlaying && !player.isPaused) startVisualizer();
		} else {
			stopVisualizer();
		}
		log(`Switched to tab: ${name}`);
		render();
	}

	els.tabs.forEach((tab) => {
		tab.addEventListener('click', () => switchTab(tab.dataset.tab));
	});

	// Click-to-seek (issues/038): the fraction math is ours — the engine's
	// <progress> carries no click-to-value behaviour. Compare clientX with
	// the host's own rect: the hit target may retarget out of the shadow
	// bar/track parts, so the host box is the only stable denominator.
	// Player.seek clamps the seconds (paused seeks and no-track no-ops
	// included).
	els.seekBar.addEventListener('click', (e) => {
		if (!player.isPlaying || !(state.duration > 0)) return;
		const rect = els.seekBar.getBoundingClientRect();
		if (!(rect.width > 0)) return;
		player.seek(((e.clientX - rect.left) / rect.width) * state.duration);
	});

	// --- Visualizer ---------------------------------------------------------------

	// Map config onto the viz stack: which modes need the spectrum, and the
	// render-detail bar cap for the current quality level. Future modes opt
	// into the spectrum via their registry entry; the analyzer stays
	// mode-agnostic.
	function syncVizNeeds() {
		analyzer.setSpectrumEnabled(Boolean(MODES[vizMode()]?.needsSpectrum));
		const quality = config.get('visualizerQuality');
		visualizer.setMaxBars(VIZ_BARS[quality] || VIZ_BARS.medium);
	}

	function startVisualizer() {
		// Paused/idle starts are no-ops (settings FPS row, event handlers).
		DBG(
			`viz start: playing=${player.isPlaying} paused=${player.isPaused} tab=${state.activeTab} mode=${vizMode()}`,
		);
		if (!player.isPlaying || player.isPaused) return;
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
						artPane.drawViz();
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
		syncVizNeeds();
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
	// Sticky toasts stay up until hideMessage() — the settings Y/N prompts
	// (issues/031) need more than the standard 5s read time.
	function showMessage(message, { sticky = false } = {}) {
		if (!els.toast || !els.toastMsg) return;
		els.toastMsg.textContent = message;
		els.toast.classList.add('show');
		if (state.toastTimer) clearTimeout(state.toastTimer);
		state.toastTimer = sticky
			? null
			: setTimeout(() => {
					els.toast.classList.remove('show');
					state.toastTimer = null;
				}, 5000);
	}

	function hideMessage() {
		if (state.toastTimer) {
			clearTimeout(state.toastTimer);
			state.toastTimer = null;
		}
		els.toast?.classList.remove('show');
	}

	// One toast slot: stagger notices by the toast's own lifetime so a
	// directory fallback can't bury a playlist failure (issues/063).
	function showStartupNotice() {
		if (!startupNotices.length) return;
		showMessage(startupNotices.shift());
		if (startupNotices.length) setTimeout(showStartupNotice, 5000);
	}

	// --- Actions ---------------------------------------------------------------
	function quit() {
		stopVisualizer();
		artPane.hide();
		splash.hide();
		state.currentSong?.artBitmap?.close?.();
		// Snapshot the session before tearing the engine down — the stored
		// position is the engine's byte counter (issues/027).
		saveSession({ player, playlist });
		player.stop();
		config.save();
		// Kill pending duration probes before the DB closes (issues/046).
		durations.stop();
		library.close();
		win.close();
	}

	// Enter in the browser (issues/025): directories open (drill-in),
	// audio files replace the queue with every audio file in the current
	// listing and play the selection. Playlist containers (issues/028)
	// load into the queue instead — open, not merge, never autoplay.
	// Folder trees queue via `a` (issues/039). While the filter (issues/040)
	// is open the selection resolves through the index map, so Enter acts
	// on the filtered row, not the unfiltered position.
	function openBrowserEntry() {
		const selected = filteredBrowserEntry();
		if (!selected) return;
		if (selected.isPlaylist) {
			playlistPanel.openFile(selected.path);
			return;
		}
		// Entry-based on purpose: browser.openSelected() reads
		// browser.selectedIndex, which during filtering holds a filtered
		// index. Drill-in and playback use the resolved entry directly.
		if (selected.isDirectory) {
			if (!browser.loadDirectory(selected.path)) {
				showMessage(browser.lastError.error);
			}
			return;
		}
		if (selected.isAudio) {
			const paths = browser.findAudioFiles().map((file) => file.path);
			playlist.replaceAll(paths);
			playlist.select(paths.indexOf(selected.path));
			// When playing, the playlist trackChanged listener already
			// restarts the player; playing again here would emit a second
			// 'play' event and count the track twice in the library log.
			if (!player.isPlaying) player.play();
			showMessage(`Now playing: ${selected.name}`);
		}
	}

	// Alt+Enter / Alt+J on audio files queue at the bottom / after the
	// playing track; non-audio rows do nothing. Shift+Enter / Ctrl+Enter /
	// Ctrl+J are alternates (termdom 0.2.6, issues/036); legacy terminals
	// send bare \r / \n which keeps meaning play / ctrl+j.
	function queueBrowserSelection(afterCurrent) {
		const entry = filteredBrowserEntry();
		if (!entry?.isAudio) return;
		if (playlist.tracks.some((track) => track.path === entry.path)) {
			showMessage('Already queued');
			return;
		}
		if (afterCurrent) {
			const playing = playlist.currentIndex !== -1;
			playlist.insertNext(entry.path);
			showMessage(
				playing ? `Playing next: ${entry.name}` : `Queued: ${entry.name}`,
			);
		} else {
			playlist.add(entry.path);
			showMessage(`Queued: ${entry.name}`);
		}
	}

	// `a` (issues/039): add every audio file under the browsed directory,
	// recursing into subdirectories.
	async function addAllAudio() {
		const audioFiles = await browser.collectAudioFiles();
		if (audioFiles.length === 0) {
			showMessage('No audio files');
			return;
		}
		playlist.addMultiple(audioFiles.map((file) => file.path));
		showMessage(`Added ${audioFiles.length} files to playlist`);
	}

	// Add the browsed directory to the library scan roots (issues/023), then
	// offer a scan (issues/053) — even when it was already configured.
	function addLibraryDir() {
		settingsPanel.addDirAndAskScan(browser.currentDirectory);
	}

	// Star the selected track (issues/045, `f`).
	function toggleBrowserFavourite() {
		const entry = filteredBrowserEntry();
		if (!entry?.isAudio) return;
		const starred = library.toggleFavourite(entry.path);
		showMessage(starred ? `★ ${entry.name}` : `Unstarred ${entry.name}`);
	}

	function togglePlaylistFavourite() {
		const index = realIndex();
		const track = playlist.tracks[index];
		if (!track) return;
		const starred = library.toggleFavourite(track.path);
		showMessage(starred ? `★ ${track.name}` : `Unstarred ${track.name}`);
	}

	function playSelectedTrack() {
		const index = realIndex();
		if (index >= 0 && index < playlist.length) {
			playlist.select(index);
			player.play();
		}
	}

	function deleteSelectedTrack() {
		const index = realIndex();
		if (index >= 0 && index < playlist.length) {
			playlist.remove(index);
		}
	}

	function moveTrack(delta) {
		// Filter mode (issues/040): the swap runs on the real index, the
		// filtered cursor stays put — the filtered order never changes.
		const index = realIndex();
		if (playlist.move(index, delta) && !filter.open) {
			setCursor(index + delta);
		}
	}

	// Double-click on a list row (issues/044): same action as Enter on the
	// tab, modifiers mirroring Alt+Enter / Ctrl+Enter. Settings/debug rows
	// stay click-only — an accidental double-click must not apply a
	// setting, and the issue only asks for the three playback tabs.
	function activateRow(e) {
		switch (state.activeTab) {
			case SCREENS.BROWSER:
				if (e.altKey || e.shiftKey) queueBrowserSelection(false);
				else if (e.ctrlKey) queueBrowserSelection(true);
				else openBrowserEntry();
				break;
			case SCREENS.PLAYLIST:
				// The save prompt owns Enter (issues/028) — double-click
				// must not play under it either.
				if (!playlistPanel.getPrompt()) playSelectedTrack();
				break;
			case SCREENS.LIBRARY:
				if (e.altKey || e.shiftKey) libraryPanel.queueSelection();
				else if (e.ctrlKey) libraryPanel.queueNext();
				else libraryPanel.openEntry();
				break;
		}
		render();
	}

	// --- Keyboard ---------------------------------------------------------------
	document.addEventListener('keydown', (e) => {
		const key = e.key;
		const plain = isPlain(e);

		// TermDOM 0.2.0 scrolls the active panel (or the document) on Space and
		// the up/down/page keys unless the keydown handler cancels them. We own
		// the screen: cancel every key we consume so lists don't scroll under
		// the app — without this the engine double-actions play/volume/page
		// presses with panel scrolls.
		// Ctrl/alt/meta combos are left alone so Ctrl-C/Ctrl-Z keep their
		// engine defaults (exit 130 / suspend).
		if (
			plain &&
			(key === KEYS.PLAY_PAUSE ||
				key === KEYS.VOLUME_UP ||
				key === KEYS.VOLUME_DOWN ||
				key === KEYS.PAGE_UP ||
				key === KEYS.PAGE_DOWN ||
				key === KEYS.HOME ||
				key === KEYS.END ||
				(e.target && e.target.tagName === 'BUTTON' && key === KEYS.SELECT))
		) {
			e.preventDefault();
		}

		// Onboarding modal (issues/041): while the dialog is up the flow
		// owns every key — Esc skips, arrows/Enter drive the steps; nothing
		// falls through to the tab handlers. key() always consumes once
		// isOpen() passed.
		if (onboarding.isOpen()) {
			onboarding.key(e);
			render();
			return;
		}

		// Library search input mode: printable keys build the query instead of
		// firing shortcuts ([ and ] still switch views; Backspace edits, Esc
		// clears/exits). Everything else — Enter, arrows, page keys — falls
		// through to the normal handling below.
		if (state.activeTab === SCREENS.LIBRARY && libraryPanel.isSearchRoot()) {
			if (libraryPanel.searchKey(e)) {
				render();
				return;
			}
		}

		// Filter mode entry (issues/040): Ctrl+F on the browser/playlist
		// lists. Gated off while the playlist save prompt owns the tab.
		// While a filter is already open Ctrl+F is swallowed — Esc is the
		// exit, and falling through would fire the tab's favourite toggle.
		if (
			e.ctrlKey &&
			!e.metaKey &&
			!e.altKey &&
			key === 'f' &&
			!goToBrowser.isOpen() &&
			(state.activeTab === SCREENS.BROWSER ||
				state.activeTab === SCREENS.LIBRARY ||
				(state.activeTab === SCREENS.PLAYLIST && !playlistPanel.getPrompt()))
		) {
			if (!filter.open) openFilter();
			render();
			return;
		}

		// Media Directory prompt owns keys ahead of digits/globals and the
		// settings Y/N prompt (invariant 5).
		if (state.activeTab === SCREENS.SETTINGS && settingsPanel.promptKey(e)) {
			render();
			return;
		}

		// Y/N prompt (Library Dirs removal, issues/031; scan question,
		// issues/053): answers are consumed here wherever the question was
		// asked, so `n` declines instead of skipping tracks.
		if (settingsPanel.confirmKey(e)) {
			render();
			return;
		}

		// Playlist save prompt (issues/028): consumes everything so the
		// typed path can contain shortcut keys (q, w, s, digits…). key()
		// is false when no prompt is open.
		if (state.activeTab === SCREENS.PLAYLIST && playlistPanel.key(e)) {
			render();
			return;
		}

		// Browser go-to prompt (issues/051): typed paths may contain
		// shortcut letters/digits without firing them.
		if (goToBrowser.key(e)) {
			render();
			return;
		}

		// Filter input mode (issues/040): owns printable/editing keys while
		// open; navigation keys and the modified Enter variants fall
		// through to the handlers below.
		if (filter.open && filterKey(e)) {
			render();
			return;
		}

		// Issue 062: plain only; Ctrl+F and the Enter/J combos were handled above.
		if (!plain && key !== KEYS.SELECT && key !== 'j') return;

		if (key >= '1' && key <= String(tabs.length)) {
			switchTab(tabs[Number(key) - 1]);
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
			case KEYS.MUTE:
				player.toggleMuted();
				renderStatus();
				return;
		}

		if (isListTab() && (key === KEYS.PAGE_UP || key === KEYS.PAGE_DOWN)) {
			listView.selectBy(key === KEYS.PAGE_UP ? -10 : 10);
			return;
		}

		// Home/End (issues/043): jump the cursor to the first/last row;
		// input modes (save prompt, filter) intercept above for their text
		// cursor.
		if (isListTab() && (key === KEYS.HOME || key === KEYS.END)) {
			listView.selectAt(key === KEYS.HOME ? 0 : Infinity);
			return;
		}

		if (key === KEYS.VOLUME_UP || key === KEYS.VOLUME_DOWN) {
			const delta =
				(key === KEYS.VOLUME_UP ? 1 : -1) * (config.get('volumeStep') / 100);
			if (state.activeTab === SCREENS.MAIN) {
				player.setVolume(Math.min(1, Math.max(0, player.volume + delta)));
				render();
			} else if (isListTab()) {
				listView.selectBy(delta > 0 ? -1 : 1);
			}
			return;
		}

		switch (state.activeTab) {
			case SCREENS.MAIN:
				if (key === KEYS.NAVIGATE_LEFT || key === KEYS.NAVIGATE_RIGHT) {
					// Seek-only during playback; idle = no-op. Tab switching
					// stays on 1-6 and mouse.
					if (player.isPlaying) {
						const delta =
							(key === KEYS.NAVIGATE_LEFT ? -1 : 1) * config.get('seekStep');
						player.seek(player.position + delta);
					}
					return;
				}
				if (key === 'v') cycleVisualizerMode();
				break;

			case SCREENS.BROWSER:
				if (key === KEYS.NAVIGATE_LEFT) browser.goBack();
				else if (key === KEYS.NAVIGATE_RIGHT) {
					const selected = browser.getSelected();
					if (selected?.isDirectory && !browser.loadDirectory(selected.path)) {
						showMessage(browser.lastError.error);
					}
				} else if (key === 'g') {
					goToBrowser.start({
						base: browser.currentDirectory,
						onConfirm: (dir) => {
							if (!browser.loadDirectory(dir)) {
								return browser.lastError.error;
							}
						},
					});
				} else if (key === KEYS.SELECT && (e.altKey || e.shiftKey))
					queueBrowserSelection(false);
				else if (key === KEYS.SELECT && e.ctrlKey) queueBrowserSelection(true);
				else if (key === KEYS.SELECT) openBrowserEntry();
				else if (key === 'j' && (e.altKey || e.ctrlKey))
					queueBrowserSelection(true);
				else if (key === 'a') addAllAudio();
				else if (key === 'L') addLibraryDir();
				else if (key === 'f') toggleBrowserFavourite();
				break;

			case SCREENS.PLAYLIST:
				if (key === KEYS.SELECT) playSelectedTrack();
				else if (key === KEYS.DELETE) deleteSelectedTrack();
				else if (key === 'u') moveTrack(-1);
				else if (key === 'd') moveTrack(1);
				else if (key === 'c') playlist.clear();
				else if (key === 'w') playlistPanel.startSavePrompt();
				else if (key === 'o') playlistPanel.openBrowser();
				else if (key === 'r') playlist.toggleRepeat();
				else if (key === 'h') playlist.toggleShuffle();
				else if (key === 'f') togglePlaylistFavourite();
				break;

			case SCREENS.LIBRARY:
				if (key === '[') libraryPanel.cycleView(-1);
				else if (key === ']') libraryPanel.cycleView(1);
				else if (key === KEYS.SELECT && (e.altKey || e.shiftKey))
					libraryPanel.queueSelection();
				else if (
					key === 'j' ? e.altKey || e.ctrlKey : key === KEYS.SELECT && e.ctrlKey
				)
					libraryPanel.queueNext();
				else if (key === KEYS.SELECT) libraryPanel.openEntry();
				else if (key === KEYS.NAVIGATE_LEFT) libraryPanel.ascend();
				else if (
					key === KEYS.NAVIGATE_RIGHT &&
					!e.ctrlKey &&
					!e.altKey &&
					!e.metaKey
				)
					libraryPanel.openGroup();
				else if (key === 'a') {
					showMessage('Adding tracks...');
					// Paint the toast before the synchronous query + queue blocks
					// the event loop on a large library.
					win.requestAnimationFrame(() =>
						setTimeout(() => libraryPanel.addAll(), 0),
					);
				} else if (key === 'f') libraryPanel.toggleFavourite();
				else if (key === 't') libraryPanel.cycleWindow();
				else if (key === 'S') libraryPanel.cycleSort();
				else if (key === 'D') libraryPanel.flipSortDir();
				break;

			case SCREENS.SETTINGS:
				if (key === '[') settingsPanel.cycleView(-1);
				else if (key === ']') settingsPanel.cycleView(1);
				else if (key === 'Escape' && settingsPanel.isDeviceList())
					settingsPanel.ascend();
				else if (key === KEYS.SELECT && settingsPanel.isDeviceList())
					settingsPanel.chooseDevice();
				else if (key === KEYS.SELECT && settingsPanel.isDrilled())
					settingsPanel.openDirEntry();
				else if (key === KEYS.SELECT) settingsPanel.applySelected();
				else if (key === KEYS.NAVIGATE_LEFT && settingsPanel.isDrilled())
					settingsPanel.ascend();
				else if (key === KEYS.NAVIGATE_LEFT) {
					// Value rows step back; action rows keep ← as Back/no-op.
					if (!settingsPanel.applySelected(-1)) settingsPanel.ascend();
				} else if (key === KEYS.NAVIGATE_RIGHT && !settingsPanel.isDrilled())
					settingsPanel.applySelected(1);
				else if (key === KEYS.DELETE) settingsPanel.removeSelected();
				break;
		}

		render();
	});

	// --- Component events ---------------------------------------------------------------
	// Star set for the browser/playlist icon columns (issues/045).
	function refreshFavPaths() {
		state.favPaths = new Set(library.favouritePaths());
	}

	player.on('play', (track, detail) => {
		DBG(`play event: ${track.name}`);
		// Count the play Winamp-style: once per track start, skips included.
		// The resume-start of a restored session does not count (issues/027).
		if (track?.path && !detail?.resume) library.recordPlay(track.path);
		// Learn the played duration (issues/046): metadata read on play
		// carries it; fills the cache for files outside scanned roots.
		if (track?.path && player.duration > 0) {
			library.learnDurations([{ path: track.path, seconds: player.duration }]);
		}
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
		// Remaining time (issues/046) shifts with the elapsed part —
		// header text only, the list window does not move.
		if (state.activeTab === SCREENS.PLAYLIST) renderPlaylistHeader();
	});
	player.on('metadataUpdate', handleMetadataUpdate);
	player.on('muteChange', updateHeaderInfo);
	player.on('volumeChange', updateHeaderInfo);
	// Playback failures skip the track and keep the app alive (issues/026);
	// handleError stays wired only as the last-resort handler for
	// non-playback faults.
	player.on('trackError', (track, err) => {
		DBG(`trackError: ${track?.name}: ${err?.message}`);
		log(`Playback error (${track?.name}): ${err?.message}`);
		showMessage(`Skipped unreadable: ${track?.name}`);
	});
	player.on('playbackStalled', (count) => {
		DBG(`playbackStalled: ${count}`);
		log(`${count} unreadable tracks — stopped`);
		showMessage(`${count} unreadable tracks — stopped`);
	});
	// Unplayable selected device (issues/047): one toast per id, playback
	// falls back to the system default.
	player.on('deviceUnavailable', (id) => {
		log(`Audio device unavailable (${id}) — using system default`);
		showMessage(
			`Audio device ${friendlyDeviceName(id) ?? id} unavailable — using system default`,
		);
	});
	// speaker load canary (player): the ffmpeg engine cannot run on systems
	// whose system default the binding cannot open — play continues on
	// webaudio for the session.
	player.on('engineFallback', (from, reason) => {
		if (reason === 'speaker-unavailable') {
			const tools =
				process.platform === 'win32'
					? ' (Visual Studio Build Tools + Python)'
					: '';
			log(
				`Audio engine ${from} could not load speaker${tools} — using WebAudio`,
			);
			showMessage(
				`Default audio engine did not install${tools} — using WebAudio; see README → Troubleshooting`,
			);
			return;
		}
		log(`Audio engine ${from} unusable (system default) — using WebAudio`);
		showMessage('System audio default unusable — using WebAudio output');
	});
	player.on('error', handleError);
	// Engine/player debug chatter (spawn lines, format, sync-lead
	// estimates, viz pool stats) goes to the debug file only — the footer
	// is for user-visible status.
	player.on('debug', (msg) => DBG(msg));

	library.on('scanProgress', (done, total) => {
		showMessage(`Scanning library: ${done}/${total}`);
		if (state.activeTab === SCREENS.LIBRARY) render();
	});
	library.on('scanDone', ({ indexed, failed = 0 }) => {
		const empty = !playlist.tracks.length;
		const advice = state.adviceAfterScan && empty ? ` — ${LOAD_ADVICE}` : '';
		state.adviceAfterScan = false;
		showMessage(
			`Library scan complete: ${indexed} tracks${failed ? ` (${failed} unreadable)` : ''}${advice}`,
		);
		// Scan changed list membership; drilled snapshots are stale. The
		// settings dir list shows index counts, so it refreshes too.
		if (state.activeTab === SCREENS.LIBRARY) {
			libraryPanel.reset();
			render();
		} else if (state.activeTab === SCREENS.SETTINGS) {
			render();
		}
	});
	// Any index change (play counted, star toggled — issues/045) refreshes
	// the star set and the active view; drilled snapshots re-slice since
	// track rows carry the favourite flag (Favourites membership shifts).
	refreshFavPaths();
	library.on('updated', () => {
		refreshFavPaths();
		if (state.activeTab === SCREENS.LIBRARY) libraryPanel.reslice();
		if (isListTab()) render();
	});

	playlist.on('updated', () => {
		if (state.activeTab === SCREENS.PLAYLIST) {
			// Filter mode (issues/040) owns the cursor as a filtered index;
			// a real-index sync here would corrupt it.
			if (!filter.open) {
				setCursor(
					playlist.currentIndex !== -1 ? playlist.currentIndex : 0,
					SCREENS.PLAYLIST,
				);
			}
		}
		render();
	});
	playlist.on('trackChanged', () => {
		if (state.activeTab === SCREENS.PLAYLIST) {
			if (!filter.open) {
				setCursor(playlist.currentIndex, SCREENS.PLAYLIST);
			}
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
		lookupFolderArt(metadata);
	}

	// Folder-art fallback (display only): a track without an embedded
	// picture borrows Cover.jpg/Folder.jpg from its own directory. The
	// lookup is fire-and-forget — the metadata paint above never waits for
	// the disk — and a stale song is dropped, not repainted.
	async function lookupFolderArt(metadata) {
		if (metadata.images?.length) return;
		const track = playlist.current;
		if (!track?.path) return;
		const img = await findFolderArt(path.dirname(track.path));
		if (!img || state.currentSong !== metadata || playlist.current !== track) {
			return;
		}
		metadata.images = [img];
		DBG(`folder art: ${track.path}`);
		if (state.activeTab === SCREENS.MAIN) renderMain();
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
	render();

	// First run (issues/041): a freshly created config.json, or an explicit
	// `onboarded: false` re-arming the flow. Legacy configs (file exists,
	// flag absent) never nag.
	if (config.needsOnboarding()) {
		onboarding.start();
	} else {
		showStartupNotice();
	}

	return { cleanup: quit };
}
