import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { saveSession } from '../components/session.js';
import {
	AUDIO_ENGINES,
	extensionOf,
	FPS_OPTIONS,
	KEYS,
	PLAYLIST_FORMAT_OPTIONS,
	SCREENS,
	SEEK_STEP_OPTIONS,
	SMOOTHING_OPTIONS,
	VOLUME_STEP_OPTIONS,
} from '../constants.js';
import { AudioAnalyzer } from '../utils/audioAnalyzer.js';
import { DBG } from '../utils/debug.js';
import { formatTime } from '../utils/format.js';
import {
	filterLoadable,
	readPlaylistFile,
	serializeM3u,
	serializePls,
} from '../utils/playlistIO.js';
import { createArtPane } from './artPane.js';
import {
	ART_STYLES,
	GLOBAL_SHORTCUTS,
	SETTINGS_DIR_SHORTCUTS,
	TABS,
	THEMES,
	tabShortcuts,
	VIZ_BARS,
	VIZ_MODES,
} from './constants.js';
import { makeEl } from './dom.js';
import { createLibraryPanel } from './libraryPanel.js';
import { createListView } from './listView.js';
import { createSettingsPanel } from './settingsPanel.js';
import { Visualizer } from './visualizer.js';

// Keys the playlist save prompt swallows without acting — they would
// otherwise drive list navigation / tab switching mid-edit. Left/Right/
// Home/End are NOT here: the prompt's cursor consumes them.
const PROMPT_PARKED_KEYS = new Set([
	'ArrowUp',
	'ArrowDown',
	'PageUp',
	'PageDown',
]);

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
		trackMeta: $('#trackMeta'),
		noTrack: $('#noTrack'),
		browserPath: $('#browserPath'),
		browserList: $('#browserList'),
		playlistInfo: $('#playlistInfo'),
		playlistList: $('#playlistList'),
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
		currentSong: null,
		currentTime: 0,
		duration: 0,
		debugMessages: [],
		// Playlist save prompt (issues/028): null or { text } — while set,
		// printable keys edit the target path instead of firing shortcuts.
		savePrompt: null,
		toastTimer: null,
		vizInterval: null,
		vizHandler: null,
	};

	const analyzer = new AudioAnalyzer(config);
	player.setAnalyzer(analyzer);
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
			case SCREENS.BROWSER:
				return browser.entries.map((entry) => ({
					icon: entry.isDirectory
						? '▸'
						: entry.isPlaylist
							? '≡'
							: entry.isAudio
								? '♪'
								: '·',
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
				return libraryPanel.rows();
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

	function navigate(delta) {
		const length = listLength();
		if (length === 0) return;
		setCursor((cursor() + delta + length) % length);
	}

	// --- Rendering ---------------------------------------------------------------
	// Panels are static markup toggled via display (demo pattern); renderers
	// only update their contents. Shortcut rows and header info are plain text
	// and change only on tab switch / visualizer mode change.

	// --- Windowed lists ---------------------------------------------------------
	// Windowing, the scroll listeners and the wheel edge guard live in
	// listView.js; this switch resolves the active list container.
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
		win,
		getCursor: () => cursor(),
		setCursor,
		onSelectionChange: () => render(),
		activeContainer: activeListContainer,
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
		showMessage,
		refreshShortcuts: () => renderShortcuts(),
		renderList: listView.render,
	});

	// --- Settings panel -----------------------------------------------------------
	// Sub-screen grouping of config rows lives in settingsPanel.js
	// (issues/024); rows + labels come from Config's settingsViews. The
	// Library view drills into the scan roots (issues/031).
	const settingsPanel = createSettingsPanel({
		config,
		library,
		els,
		el,
		getCursor: () => cursor(),
		setCursor,
		showMessage,
		hideMessage,
		refreshShortcuts: () => renderShortcuts(),
		onScanError: handleError,
		renderList: listView.render,
	});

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
		artPane.setCellRatio(ratio);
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
		let local =
			state.activeTab === SCREENS.SETTINGS && settingsPanel.isDrilled()
				? SETTINGS_DIR_SHORTCUTS
				: tabShortcuts(config.get('seekStep'))[state.activeTab];
		// `t` only applies on the Most Played view (issues/032).
		if (
			state.activeTab === SCREENS.LIBRARY &&
			libraryPanel.isMostPlayedView()
		) {
			local = [...local, ['t', 'Timeframe']];
		}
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
		line += player.muted
			? ' | Vol: muted'
			: ` | Vol: ${Math.round(player.volume * 100)}%`;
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
			artPane.drawViz();
		} else {
			artPane.renderArt(state.currentSong);
		}
	}

	function renderBrowser() {
		els.browserPath.textContent = `Dir: ${browser.currentDirectory}`;
		listView.render(els.browserList, listItems());
	}

	function renderPlaylist() {
		if (state.savePrompt) {
			const { text, pos } = state.savePrompt;
			els.playlistInfo.textContent = `Save playlist (Enter: save · Esc: cancel): ${text.slice(0, pos)}▌${text.slice(pos)}`;
		} else {
			els.playlistInfo.textContent =
				`Playlist (${playlist.tracks.length} tracks) ` +
				`Shuffle: ${playlist.shuffle ? 'ON' : 'OFF'} ` +
				`Repeat: ${playlist.repeat ? 'ON' : 'OFF'}`;
		}
		listView.render(els.playlistList, listItems());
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
		listView.render(els.debugList, listItems());
	}

	// --- Tabs ---------------------------------------------------------------
	function switchTab(name) {
		if (state.activeTab === name) return;
		// Leaving the playlist tab cancels an open save prompt (issues/028).
		if (state.activeTab === SCREENS.PLAYLIST && state.savePrompt) {
			state.savePrompt = null;
		}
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
		renderShortcuts();
		log(`Switched to tab: ${name}`);
		render();
	}

	els.tabs.forEach((tab) => {
		tab.addEventListener('click', () => switchTab(tab.dataset.tab));
	});

	// --- Visualizer ---------------------------------------------------------------

	// Map config onto the viz stack: which modes need the spectrum, and the
	// render-detail bar cap for the current quality level. Future modes opt
	// into the spectrum by editing the mode check here; the analyzer stays
	// mode-agnostic.
	function syncVizNeeds() {
		analyzer.setSpectrumEnabled(vizMode() === 'bars');
		const quality = config.get('visualizerQuality');
		visualizer.setMaxBars(VIZ_BARS[quality] || VIZ_BARS.medium);
	}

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
	// (issues/031) need more than the standard 1.5s read time.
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
				}, 1500);
	}

	function hideMessage() {
		if (state.toastTimer) {
			clearTimeout(state.toastTimer);
			state.toastTimer = null;
		}
		els.toast?.classList.remove('show');
	}

	// --- Actions ---------------------------------------------------------------
	function quit() {
		stopVisualizer();
		artPane.hide();
		state.currentSong?.artBitmap?.close?.();
		// Snapshot the session before tearing the engine down — the stored
		// position is the engine's byte counter (issues/027).
		saveSession({ player, playlist });
		player.stop();
		config.save();
		library.close();
		win.close();
	}

	// Enter in the browser (issues/025): directories open, audio files
	// replace the queue with every audio file in the current listing and
	// play the selection. Playlist containers (issues/028) load into the
	// queue instead — open, not merge, never autoplay.
	function openBrowserEntry() {
		const selected = browser.getSelected();
		if (selected?.isPlaylist) {
			openPlaylistFile(selected.path);
			return;
		}
		const result = browser.openSelected();
		if (result && result.type === 'file') {
			const paths = browser.findAudioFiles().map((file) => file.path);
			playlist.replaceAll(paths);
			playlist.select(paths.indexOf(result.path));
			// When playing, the playlist trackChanged listener already
			// restarts the player; playing again here would emit a second
			// 'play' event and count the track twice in the library log.
			if (!player.isPlaying) player.play();
			showMessage(`Now playing: ${browser.getSelected()?.name ?? result.path}`);
		}
	}

	// Alt+Enter / Alt+J on audio files queue at the bottom / after the
	// playing track; non-audio rows do nothing.
	function queueBrowserSelection(afterCurrent) {
		const entry = browser.getSelected();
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

	function addAllAudio() {
		const audioFiles = browser.findAudioFiles();
		playlist.addMultiple(audioFiles.map((file) => file.path));
		showMessage(`Added ${audioFiles.length} files to playlist`);
	}

	// Add the browsed directory to the library scan roots (issues/023).
	function addLibraryDir() {
		const dir = browser.currentDirectory;
		const dirs = config.get('libraryDirs');
		if (dirs.includes(dir)) {
			showMessage('Directory already in library');
			return;
		}
		config.set('libraryDirs', [...dirs, dir]);
		config.save();
		showMessage(`Added to library: ${dir}`);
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

	// --- Playlist file I/O (issues/028) ---------------------------------------

	// YYYYMMDD-HHMMSS — unique, sortable, no metadata dependency.
	function timestampSlug() {
		const pad = (n) => String(n).padStart(2, '0');
		const now = new Date();
		return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	}

	function saveFormat() {
		const format = config.get('playlistSaveFormat');
		return PLAYLIST_FORMAT_OPTIONS.includes(format) ? format : 'm3u';
	}

	// `w` opens the save prompt pre-filled with the browsed directory; Enter
	// commits, Esc cancels. Editing mirrors the library search input mode,
	// plus a cursor so the pre-filled path can be edited in place.
	function startSavePrompt() {
		if (playlist.isEmpty) {
			showMessage('Playlist is empty — nothing to save');
			return;
		}
		const text = path.join(
			browser.currentDirectory,
			`playlist-${timestampSlug()}.${saveFormat()}`,
		);
		state.savePrompt = { text, pos: text.length };
		render();
	}

	function commitSavePrompt() {
		const target = state.savePrompt.text.trim();
		state.savePrompt = null;
		if (!target) {
			showMessage('Save cancelled');
			return;
		}
		const format = saveFormat();
		const filePath =
			extensionOf(target) === format ? target : `${target}.${format}`;
		try {
			const baseDir = path.dirname(filePath);
			mkdirSync(baseDir, { recursive: true });
			const lookup = library.trackInfoByPaths(
				playlist.tracks.map((track) => track.path),
			);
			const serialize = format === 'pls' ? serializePls : serializeM3u;
			writeFileSync(filePath, serialize(playlist.tracks, { baseDir, lookup }));
			DBG(`playlist saved: ${filePath} (${playlist.length} tracks, ${format})`);
			showMessage(`Saved ${playlist.length} tracks → ${filePath}`);
		} catch (error) {
			DBG(`playlist save failed: ${error?.message ?? error}`);
			showMessage(`Save failed: ${error.message}`);
		}
	}

	// Key capture for the save prompt. Returns true when consumed; run
	// before every other handler so filenames can contain q/w/s/d etc.
	// The prompt owns a cursor (state.savePrompt.pos): Left/Right move it,
	// Backspace/Delete edit around it, Home/End jump.
	function savePromptKey(e) {
		const key = e.key;
		const prompt = state.savePrompt;
		if (key === 'Enter') {
			commitSavePrompt();
			return true;
		}
		if (key === 'Escape') {
			state.savePrompt = null;
			showMessage('Save cancelled');
			return true;
		}
		if (key === 'Backspace') {
			if (prompt.pos > 0) {
				prompt.text =
					prompt.text.slice(0, prompt.pos - 1) + prompt.text.slice(prompt.pos);
				prompt.pos--;
			}
			return true;
		}
		if (key === 'Delete') {
			if (prompt.pos < prompt.text.length) {
				prompt.text =
					prompt.text.slice(0, prompt.pos) + prompt.text.slice(prompt.pos + 1);
			}
			return true;
		}
		if (key === 'ArrowLeft') {
			prompt.pos = Math.max(0, prompt.pos - 1);
			return true;
		}
		if (key === 'ArrowRight') {
			prompt.pos = Math.min(prompt.text.length, prompt.pos + 1);
			return true;
		}
		if (key === 'Home') {
			prompt.pos = 0;
			return true;
		}
		if (key === 'End') {
			prompt.pos = prompt.text.length;
			return true;
		}
		// Park the rest of the navigation keys so the list stays quiet.
		if (PROMPT_PARKED_KEYS.has(key)) return true;
		if (key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
			prompt.text =
				prompt.text.slice(0, prompt.pos) + key + prompt.text.slice(prompt.pos);
			prompt.pos++;
			return true;
		}
		return false;
	}

	// `o` opens the picker: the browser tab, wherever the user left it —
	// playlist files are visible (≡) and Enter loads them from any
	// directory (issues/028). Save defaults to the same browsed directory.
	// Re-read the listing first: a playlist written since the last
	// loadDirectory (e.g. by `w` moments ago) is not in stale entries.
	function openPlaylistBrowser() {
		browser.loadDirectory(browser.currentDirectory, true);
		switchTab(SCREENS.BROWSER);
	}

	// Open = replace the queue, park the cursor on track 1, never autoplay.
	// Missing/foreign entries skip with a count instead of failing.
	function openPlaylistFile(filePath) {
		try {
			const entries = readPlaylistFile(filePath);
			const { tracks, skipped } = filterLoadable(entries);
			playlist.loadTracks(tracks);
			const skippedNote = skipped > 0 ? `, skipped ${skipped}` : '';
			DBG(
				`playlist loaded: ${filePath} (${tracks.length} tracks${skippedNote})`,
			);
			showMessage(`Loaded ${tracks.length} tracks${skippedNote}`);
		} catch (error) {
			DBG(`playlist load failed: ${error?.message ?? error}`);
			showMessage(`Load failed: ${error.message}`);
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

	// Keyed on the selected settings row's path (settingsPanel resolves it
	// through the active sub-screen), not the positional index — positional
	// cases break silently when rows reorder.
	function applySetting() {
		const path = settingsPanel.selectedPath();
		if (!path) return;
		switch (path) {
			case 'default_dir':
				config.set('mediaDirectory', browser.currentDirectory);
				config.save();
				showMessage('Default directory set to current directory');
				break;
			case 'theme': {
				const v = config.cycle('theme', THEMES);
				applyTheme();
				showMessage(`Theme: ${v}`);
				break;
			}
			case 'audio_engine': {
				const v = config.cycle('audioEngine', AUDIO_ENGINES);
				showMessage(`Audio Engine: ${v} (next play)`);
				break;
			}
			case 'volume_step': {
				const v = config.cycle('volumeStep', VOLUME_STEP_OPTIONS);
				showMessage(`Volume Step: ${v}%`);
				break;
			}
			case 'seek_step': {
				const v = config.cycle('seekStep', SEEK_STEP_OPTIONS);
				renderShortcuts();
				showMessage(`Seek Step: ${v}s`);
				break;
			}
			case 'playlist_save_format': {
				const v = config.cycle('playlistSaveFormat', PLAYLIST_FORMAT_OPTIONS);
				showMessage(`Playlist Save Format: ${v}`);
				break;
			}
			case 'albumart_style': {
				const v = config.cycle('albumArtStyle', ART_STYLES);
				if (vizMode() === 'albumart' && state.currentSong?.images?.length) {
					artPane.renderArt(state.currentSong);
				}
				showMessage(`Album Art Style: ${v}`);
				break;
			}
			case 'visualizer_quality': {
				const v = config.cycle('visualizerQuality', Object.keys(VIZ_BARS));
				analyzer.updateQualitySettings();
				syncVizNeeds();
				showMessage(`Visualizer Quality: ${v}`);
				break;
			}
			case 'visualizer_fps': {
				const v = config.cycle('visualizerFPS', FPS_OPTIONS);
				if (player.isPlaying && !player.isPaused) {
					startVisualizer();
				}
				showMessage(`Visualizer FPS: ${v}`);
				break;
			}
			case 'visualizer_smoothing': {
				const v = config.cycle('visualizerSmoothing', SMOOTHING_OPTIONS);
				analyzer.updateQualitySettings();
				showMessage(`Visualizer Smoothing: ${v}`);
				break;
			}
			case 'show_fps': {
				const enabled = !config.get('showFPS');
				config.set('showFPS', enabled);
				config.save();
				showMessage(`FPS Counter: ${enabled ? 'ON' : 'OFF'}`);
				break;
			}
			case 'library_rescan': {
				if (!library.isConfigured()) {
					showMessage('No library dirs — press L in the browser first');
					break;
				}
				if (library.scanning) {
					showMessage('Scan already running');
					break;
				}
				showMessage('Scanning library…');
				library.scan().catch(handleError);
				break;
			}
			case 'library_dirs':
				settingsPanel.descendIntoDirs();
				break;
			case 'library_scan_start': {
				const enabled = !config.get('libraryScanOnStart');
				config.set('libraryScanOnStart', enabled);
				config.save();
				showMessage(`Scan on Start: ${enabled ? 'ON' : 'OFF'}`);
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
		if (state.activeTab === SCREENS.LIBRARY && libraryPanel.isSearchRoot()) {
			if (libraryPanel.searchKey(e)) {
				render();
				return;
			}
		}

		// Settings Y/N prompt (Library Dirs removal, issues/031): answers are
		// consumed here so `n` cancels the prompt instead of skipping tracks.
		if (state.activeTab === SCREENS.SETTINGS && settingsPanel.confirmKey(e)) {
			render();
			return;
		}

		// Playlist save prompt (issues/028): consumes everything so the
		// typed path can contain shortcut keys (q, w, s, digits…).
		if (state.activeTab === SCREENS.PLAYLIST && state.savePrompt) {
			if (savePromptKey(e)) {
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
			case KEYS.MUTE:
				player.toggleMuted();
				renderStatus();
				return;
		}

		if (isListTab() && (key === KEYS.PAGE_UP || key === KEYS.PAGE_DOWN)) {
			navigate(key === KEYS.PAGE_UP ? -10 : 10);
			render();
			return;
		}

		if (key === KEYS.VOLUME_UP || key === KEYS.VOLUME_DOWN) {
			const delta =
				(key === KEYS.VOLUME_UP ? 1 : -1) * (config.get('volumeStep') / 100);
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
				else if (key === KEYS.SELECT && e.altKey) queueBrowserSelection(false);
				else if (key === KEYS.SELECT) openBrowserEntry();
				else if (key === 'j' && e.altKey) queueBrowserSelection(true);
				else if (key === 'a') addAllAudio();
				else if (key === 'L') addLibraryDir();
				break;

			case SCREENS.PLAYLIST:
				if (key === KEYS.SELECT) playSelectedTrack();
				else if (key === KEYS.DELETE) deleteSelectedTrack();
				else if (key === 'u') moveTrack(-1);
				else if (key === 'd') moveTrack(1);
				else if (key === 'c') playlist.clear();
				else if (key === 'w') startSavePrompt();
				else if (key === 'o') openPlaylistBrowser();
				else if (key === 'r') playlist.toggleRepeat();
				else if (key === 'h') playlist.toggleShuffle();
				break;

			case SCREENS.LIBRARY:
				if (key === '[') libraryPanel.cycleView(-1);
				else if (key === ']') libraryPanel.cycleView(1);
				else if (key === KEYS.SELECT && e.altKey) libraryPanel.queueSelection();
				else if (key === 'j' && e.altKey) libraryPanel.queueNext();
				else if (key === KEYS.SELECT) libraryPanel.openEntry();
				else if (key === KEYS.NAVIGATE_LEFT) libraryPanel.ascend();
				else if (key === 'a') libraryPanel.addAll();
				else if (key === 't') libraryPanel.cycleWindow();
				else if (key === 'S') libraryPanel.cycleSort();
				else if (key === 'D') libraryPanel.flipSortDir();
				break;

			case SCREENS.SETTINGS:
				if (key === '[') settingsPanel.cycleView(-1);
				else if (key === ']') settingsPanel.cycleView(1);
				else if (key === KEYS.SELECT && settingsPanel.isDrilled())
					settingsPanel.openDirEntry();
				else if (key === KEYS.SELECT) applySetting();
				else if (key === KEYS.NAVIGATE_LEFT) settingsPanel.ascend();
				else if (key === KEYS.DELETE) settingsPanel.removeSelected();
				break;
		}

		render();
	});

	// --- Component events ---------------------------------------------------------------
	player.on('play', (track, detail) => {
		DBG(`play event: ${track.name}`);
		// Count the play Winamp-style: once per track start, skips included.
		// The resume-start of a restored session does not count (issues/027).
		if (track?.path && !detail?.resume) library.recordPlay(track.path);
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
	player.on('muteChange', renderStatus);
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
	player.on('error', handleError);
	player.on('debug', log);

	library.on('scanProgress', (done, total) => {
		showMessage(`Scanning library: ${done}/${total}`);
		if (state.activeTab === SCREENS.LIBRARY) render();
	});
	library.on('scanDone', ({ indexed, failed = 0 }) => {
		showMessage(
			`Library scan complete: ${indexed} tracks${failed ? ` (${failed} unreadable)` : ''}`,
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
	// Any index change (e.g. a play counted) refreshes the active view;
	// snapshots stay valid since track rows don't show play counts.
	library.on('updated', () => {
		if (
			state.activeTab === SCREENS.LIBRARY ||
			state.activeTab === SCREENS.SETTINGS
		) {
			render();
		}
	});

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
