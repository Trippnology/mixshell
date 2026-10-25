import {
	LIB_SMART,
	LIBRARY_VIEWS,
	PLAY_WINDOWS,
} from '../components/library.js';
import { createSubtabs } from './subtabs.js';

// Library panel: views, drill navigation and the search input; listing
// data comes from the Library component's SQLite backend (issues/023).
export function createLibraryPanel({
	library,
	player,
	playlist,
	els,
	el,
	getCursor,
	setCursor,
	showMessage,
	refreshShortcuts,
	renderList,
}) {
	const lib = {
		// Drilled levels: { label, rows, cursor } — the track list snapshots
		// at descend time; cursor is the position to restore when this level
		// becomes visible again. rootCursor plays that role for the view root
		// (whose live cursor is the controller's per-tab state).
		stack: [],
		rootCursor: 0,
	};
	let libQuery = '';
	// Most Played time window (issues/032). Session-only — no config key.
	let libWindow = 'all';

	// The active view lives entirely in the subtabs factory; this re-reads it.
	function libView() {
		return LIBRARY_VIEWS[subtabs.active()];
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
			const isMostPlayed = view.key === 'mostplayed';
			return {
				label: isMostPlayed
					? `${view.label} · ${
							PLAY_WINDOWS.find((w) => w.key === libWindow)?.label
						}`
					: view.label,
				rows: trackRows(
					library[LIB_SMART[view.key]](isMostPlayed ? libWindow : undefined),
				),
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
					label: libQuery ? `Search: "${libQuery}"` : 'Search (type to filter)',
					rows: libQuery ? trackRows(library.search(libQuery)) : [],
				};
		}
	}

	function descend(row) {
		const view = libView();
		const cursor = getCursor();
		// Remember where we sat on the level we're leaving so ascend()
		// can put the selection back on the group we drilled out of.
		if (lib.stack.length > 0) {
			lib.stack[lib.stack.length - 1].cursor = cursor;
		} else {
			lib.rootCursor = cursor;
		}
		lib.stack.push({
			label: `${view.label} › ${row.value}`,
			rows: trackRows(library.tracksWhere(view.key, row.value)),
			cursor: 0,
		});
		setCursor(0);
	}

	function ascend() {
		if (lib.stack.length === 0) return;
		lib.stack.pop();
		const parent = lib.stack[lib.stack.length - 1];
		setCursor(parent ? parent.cursor : lib.rootCursor);
	}

	// Cycle the Most Played time window (issues/032, `t` in the Library
	// tab). Only meaningful on that view; switching drops the drill stack
	// and parks the cursor, like a subtab change.
	function cycleWindow() {
		if (libView().key !== 'mostplayed') return;
		const next =
			PLAY_WINDOWS[
				(PLAY_WINDOWS.findIndex((w) => w.key === libWindow) + 1) %
					PLAY_WINDOWS.length
			];
		libWindow = next.key;
		lib.stack = [];
		lib.rootCursor = 0;
		setCursor(0);
		render();
	}

	// Queue operations (issues/025): Enter replaces the queue with every
	// track in the current view and plays the selection; Alt+Enter queues at
	// the bottom; Alt+J queues after the playing track. replaceAll clears
	// the queue, so the selection's index is its position among the view's
	// track rows.
	function trackPaths(rows) {
		return rows.filter((row) => row.path).map((row) => row.path);
	}

	function selectedRow() {
		return libraryLevel().rows[getCursor()];
	}

	// Selected queueable row, or null after toasting "Already queued"
	// (add()/insertNext() dedup silently otherwise).
	function selectedTrack() {
		const row = selectedRow();
		if (!row?.path) return null;
		if (playlist.tracks.some((track) => track.path === row.path)) {
			showMessage('Already queued');
			return null;
		}
		return row;
	}

	function playViewSelection() {
		const row = selectedRow();
		if (!row?.path) return;
		const paths = trackPaths(libraryLevel().rows);
		playlist.replaceAll(paths);
		playlist.select(paths.indexOf(row.path));
		// When playing, the playlist trackChanged listener already restarts
		// the player; playing again here would emit a second 'play' event and
		// count the track twice in the library log.
		if (!player.isPlaying) player.play();
		showMessage(`Now playing: ${row.text}`);
	}

	function queueSelection() {
		const row = selectedTrack();
		if (!row) return;
		playlist.add(row.path);
		showMessage(`Queued: ${row.text}`);
	}

	function queueNext() {
		const row = selectedTrack();
		if (!row) return;
		const playing = playlist.currentIndex !== -1;
		playlist.insertNext(row.path);
		showMessage(playing ? `Playing next: ${row.text}` : `Queued: ${row.text}`);
	}

	function openEntry() {
		const row = selectedRow();
		if (!row) return;
		if (row.kind === 'group') {
			descend(row);
		} else if (row.path) {
			playViewSelection();
		}
	}

	function addAll() {
		const rows = libraryLevel().rows.filter((row) => row.path);
		playlist.addMultiple(rows.map((row) => row.path));
		showMessage(`Added ${rows.length} tracks to playlist`);
	}

	function render() {
		const level = libraryLevel();
		const viewKey = libView().key;
		subtabs.render();
		els.libraryPath.textContent = `Library › ${level.label}`;
		els.libraryEmpty.textContent =
			viewKey === 'search'
				? 'Type to search the library.'
				: !library.isConfigured()
					? 'No library dirs. Press L in the browser to add one, then rescan in Settings.'
					: library.scanning
						? 'Scanning library…'
						: 'Library is empty.';
		els.libraryEmpty.classList.toggle('hidden', level.rows.length > 0);
		renderList(els.libraryList, level.rows);
	}

	// Library sub-tab row (shared factory, issues/024): click or the [ / ]
	// keys switch views; render() keeps .active in step. Every switch —
	// click or key — drops the drill stack and parks the cursor.
	const subtabs = createSubtabs({
		views: LIBRARY_VIEWS,
		el,
		mount: els.librarySubtabs,
		onChange: () => {
			lib.stack = [];
			lib.rootCursor = 0;
			setCursor(0);
			render();
			// Footer carries `t` only on Most Played (issues/032).
			refreshShortcuts();
		},
	});

	// Search input mode: printable keys build the query instead of firing
	// shortcuts ([ and ] still switch views; Backspace edits, Esc clears).
	// Returns whether the key was consumed; everything else — Enter, arrows,
	// page keys — falls through to the controller's normal handling.
	function searchKey(e) {
		const key = e.key;
		if (key === 'Backspace') {
			libQuery = libQuery.slice(0, -1);
			return true;
		}
		if (key === 'Escape') {
			libQuery = '';
			return true;
		}
		if (
			key.length === 1 &&
			!e.ctrlKey &&
			!e.metaKey &&
			!e.altKey &&
			key !== '[' &&
			key !== ']'
		) {
			libQuery += key;
			return true;
		}
		return false;
	}

	function isSearchRoot() {
		return lib.stack.length === 0 && libView().key === 'search';
	}

	return {
		render,
		rows: () => libraryLevel().rows,
		isSearchRoot,
		isMostPlayedView: () => libView().key === 'mostplayed',
		searchKey,
		cycleView: (delta) => subtabs.cycle(delta),
		cycleWindow,
		ascend,
		openEntry,
		playViewSelection,
		queueSelection,
		queueNext,
		addAll,
		// Index changed under us (scan finished, play counted): drop the
		// stale drill snapshots and park the cursor.
		reset: () => {
			lib.stack = [];
			lib.rootCursor = 0;
			setCursor(0);
		},
	};
}
