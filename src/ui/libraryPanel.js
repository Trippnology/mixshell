import { LIB_SMART, LIBRARY_VIEWS } from '../components/library.js';

// Library panel: views, drill navigation and the search input; listing
// data comes from the Library component's SQLite backend (issues/023).
export function createLibraryPanel({
	library,
	playlist,
	els,
	el,
	getCursor,
	setCursor,
	showMessage,
	renderList,
}) {
	const lib = {
		viewIndex: 0,
		// Drilled levels: { label, rows, cursor } — the track list snapshots
		// at descend time; cursor is the position to restore when this level
		// becomes visible again. rootCursor plays that role for the view root
		// (whose live cursor is the controller's per-tab state).
		stack: [],
		rootCursor: 0,
	};
	let libQuery = '';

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

	function setLibView(index) {
		lib.viewIndex = (index + LIBRARY_VIEWS.length) % LIBRARY_VIEWS.length;
		lib.stack = [];
		lib.rootCursor = 0;
		setCursor(0);
		render();
	}

	function openEntry() {
		const row = libraryLevel().rows[getCursor()];
		if (!row) return;
		if (row.kind === 'group') {
			descend(row);
		} else if (row.path) {
			playlist.add(row.path);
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
		els.librarySubtabs.querySelectorAll('.subtab').forEach((sub) => {
			sub.classList.toggle('active', sub.dataset.view === viewKey);
		});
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

	// Library sub-tab row: static buttons like the header tabs; click or
	// the [ / ] keys switch views (render keeps .active in step).
	LIBRARY_VIEWS.forEach((view, index) => {
		const sub = el('button', 'subtab', view.label);
		sub.dataset.view = view.key;
		sub.addEventListener('click', () => setLibView(index));
		els.librarySubtabs.appendChild(sub);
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
		searchKey,
		cycleView: (delta) => setLibView(lib.viewIndex + delta),
		ascend,
		openEntry,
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
