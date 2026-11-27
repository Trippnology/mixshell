import {
	GROUP_SORTS,
	LIB_SMART,
	LIBRARY_VIEWS,
	PLAY_WINDOWS,
	TRACK_SORTS,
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
	selectedRow: getSelectedRow,
	showMessage,
	refreshShortcuts,
	renderList,
	pathSuffix = () => '',
	filterRows = (rows) => rows,
}) {
	const lib = {
		// Drilled levels: { baseLabel, query, rows, cursor } — the track list
		// snapshots at descend time (`query` remembers the view/group so a
		// sort cycle can re-query, issues/033); cursor is the position to
		// restore when this level becomes visible again. rootCursor plays
		// that role for the view root (whose live cursor is the controller's
		// per-tab state).
		stack: [],
		rootCursor: 0,
	};
	let libQuery = '';
	// Most Played time window (issues/032). Session-only — no config key.
	let libWindow = 'all';
	// Sort state (issues/033): one spec per view-kind — group roots vs every
	// track list. Session-only; survives view switches, drills and rescans
	// (sort is a lens, not navigation). Defaults reproduce the historical
	// hard-coded orders.
	let trackSort = { key: 'album', dir: 'asc' };
	let groupSort = { key: 'name', dir: 'asc' };

	// The active view lives entirely in the subtabs factory; this re-reads it.
	function libView() {
		return LIBRARY_VIEWS[subtabs.active()];
	}

	function trackRows(tracks) {
		return tracks.map((track) => ({
			kind: 'track',
			path: track.path,
			// Star glyph replaces ♪ on starred tracks (issues/045).
			icon: track.favourite ? '★' : '♪',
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
			const top = lib.stack[lib.stack.length - 1];
			return { label: top.baseLabel, rows: top.rows };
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
					library[LIB_SMART[view.key]](
						isMostPlayed ? libWindow : undefined,
						trackSort,
					),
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
					rows: library.groupBy(view.key, groupSort).map((group) => ({
						kind: 'group',
						value: group.value,
						icon: '▸',
						text: `${group.value} (${group.count})`,
					})),
				};
			case 'search':
				return {
					label: libQuery ? `Search: "${libQuery}"` : 'Search (type to filter)',
					rows: libQuery ? trackRows(library.search(libQuery, trackSort)) : [],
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
			baseLabel: `${view.label} › ${row.value}`,
			query: { viewKey: view.key, value: row.value },
			rows: trackRows(library.tracksWhere(view.key, row.value, trackSort)),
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

	// True while the screen shows a grouping view's root (the only place
	// GROUP_SORTS apply); every other level — smart views, search, drilled
	// group members — is a track list.
	function currentLevelIsGroup() {
		if (lib.stack.length > 0) return false;
		return ['artists', 'albums', 'genres', 'years'].includes(libView().key);
	}

	// Sort cycling (issues/033, S/D in the Library tab): S cycles the key,
	// landing on its natural direction, D flips it. Group roots cycle
	// Name·Count; every track list shares the track sort. Sort is a lens,
	// not navigation — the drill stack survives and the visible level
	// re-queries; the cursor parks at 0 because the old selection's
	// position is meaningless under a new order.
	function cycleSort() {
		const group = currentLevelIsGroup();
		const sorts = group ? GROUP_SORTS : TRACK_SORTS;
		const keys = Object.keys(sorts);
		const state = group ? groupSort : trackSort;
		const key = keys[(keys.indexOf(state.key) + 1) % keys.length];
		applySort({ key, dir: sorts[key].natural });
	}

	function flipSortDir() {
		const group = currentLevelIsGroup();
		const state = group ? groupSort : trackSort;
		applySort({ ...state, dir: state.dir === 'desc' ? 'asc' : 'desc' });
	}

	function applySort(next) {
		if (currentLevelIsGroup()) {
			groupSort = next;
		} else {
			trackSort = next;
			resliceTopLevel();
		}
		setCursor(0);
		render();
	}

	// Re-query the drilled level's snapshot under the new track sort. Root
	// levels re-query inside libraryLevel() on the next render.
	function resliceTopLevel() {
		const top = lib.stack[lib.stack.length - 1];
		if (!top) return;
		top.rows = trackRows(
			library.tracksWhere(top.query.viewKey, top.query.value, trackSort),
		);
	}

	// Breadcrumb suffix (issues/033): the active sort must always be
	// visible — `Library › Pink Floyd · ↓ Year`. Skipped on the search
	// view's empty pre-query state.
	function sortSuffix() {
		if (isSearchRoot() && !libQuery) return '';
		const group = currentLevelIsGroup();
		const sort = group ? groupSort : trackSort;
		const spec = (group ? GROUP_SORTS : TRACK_SORTS)[sort.key];
		return ` · ${sort.dir === 'desc' ? '↓' : '↑'} ${spec?.label ?? sort.key}`;
	}

	// Queue operations (issues/025): Enter replaces the queue with every
	// track in the current view and plays the selection; Alt+Enter queues at
	// the bottom; Alt+J queues after the playing track; Shift+Enter /
	// Ctrl+Enter / Ctrl+J mirror them (issues/036). replaceAll clears
	// the queue, so the selection's index is its position among the view's
	// track rows.
	function trackPaths(rows) {
		return rows.filter((row) => row.path).map((row) => row.path);
	}

	function selectedRow() {
		return getSelectedRow() ?? libraryLevel().rows[getCursor()];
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

	// Star the selected track (issues/045, `f` in the Library tab).
	function toggleFavourite() {
		const row = selectedRow();
		if (!row?.path) return;
		const starred = library.toggleFavourite(row.path);
		showMessage(starred ? `★ ${row.text}` : `Unstarred ${row.text}`);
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

	// Right arrow mirrors Enter only on group rows; on a track list Enter
	// already plays, so → stays inert.
	function openGroup() {
		const row = selectedRow();
		if (row?.kind === 'group') descend(row);
	}

	function addAll() {
		// Group roots show group rows, not tracks; empty search is the
		// existing all-tracks query (all tag columns are NOT NULL).
		// ponytail: add Library.all() if search semantics ever narrow.
		const paths = trackPaths(
			currentLevelIsGroup()
				? library.search('', trackSort)
				: libraryLevel().rows,
		);
		if (paths.length === 0) {
			showMessage('Nothing to add');
			return;
		}
		playlist.addMultiple(paths);
		showMessage(`Added ${paths.length} tracks to playlist`);
	}

	function render() {
		const level = libraryLevel();
		const viewKey = libView().key;
		subtabs.render();
		els.libraryPath.textContent = `Library › ${level.label}${sortSuffix()}${pathSuffix()}`;
		els.libraryEmpty.textContent =
			viewKey === 'search'
				? 'Type to search the library.'
				: viewKey === 'favourites'
					? 'No favourites yet. Press f on a track to star it.'
					: !library.isConfigured()
						? 'No library dirs. Press L in the browser to add one.'
						: library.scanning
							? 'Scanning library…'
							: 'Library is empty.';
		els.libraryEmpty.classList.toggle('hidden', level.rows.length > 0);
		renderList(els.libraryList, filterRows(level.rows));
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
	// shortcuts ([ and ] still switch views; Backspace edits, Esc clears or
	// exits when the query is empty).
	// Returns whether the key was consumed; everything else — Enter, arrows,
	// page keys — falls through to the controller's normal handling.
	function searchKey(e) {
		const key = e.key;
		if (key === 'Backspace') {
			libQuery = libQuery.slice(0, -1);
			return true;
		}
		if (key === 'Escape') {
			if (libQuery) {
				libQuery = '';
			} else {
				// ponytail: wraps to the first view; remember the previous one
				// only if exiting Search ever needs to land back there.
				subtabs.cycle(1);
			}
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
		cycleSort,
		flipSortDir,
		ascend,
		openEntry,
		openGroup,
		playViewSelection,
		queueSelection,
		queueNext,
		toggleFavourite,
		addAll,
		// Index changed under us (scan finished, play counted, star toggled —
		// issues/045): track rows now carry the favourite flag, so drilled
		// snapshots re-slice; the cursor position stays meaningful (sort and
		// membership rarely shift on a play count), unlike reset().
		reslice: resliceTopLevel,
		reset: () => {
			lib.stack = [];
			lib.rootCursor = 0;
			setCursor(0);
		},
	};
}
