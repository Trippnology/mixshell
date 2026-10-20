import { createSubtabs } from './subtabs.js';

// Settings panel (issues/024): the Library panel's sub-screen pattern
// applied to settings. Views + rows come from Config's settingsViews
// getter; labels interpolate config values, so every render re-maps them.
export function createSettingsPanel({
	config,
	library,
	els,
	el,
	getCursor,
	setCursor,
	showMessage,
	hideMessage,
	refreshShortcuts,
	onScanError,
	renderList,
}) {
	// Library Dirs drill level (issues/031): one level below the Library
	// settings rows, mirroring the library panel's stack/cursor-restore
	// pattern. `pending` holds the Y/N prompt awaiting an answer.
	const drill = { active: false, rootCursor: 0, pending: null };

	const subtabs = createSubtabs({
		views: config.settingsViews,
		el,
		mount: els.settingsSubtabs,
		onChange: () => {
			drill.active = false;
			if (drill.pending) {
				drill.pending = null;
				hideMessage();
			}
			setCursor(0);
			refreshShortcuts();
			render();
		},
	});

	// Fresh each call: view labels are static, but row labels interpolate
	// config values, so cycled values show up on the next render.
	function activeView() {
		return config.settingsViews[subtabs.active()];
	}

	// Root rows derive live from config so an L-add in the browser shows up
	// without stale snapshots; counts come from the index. The hint row is
	// permanent, so the list keeps its "how to add" state even when empty.
	function dirRows() {
		const rows = config.get('libraryDirs').map((dir) => ({
			kind: 'dir',
			dir,
			icon: '·',
			text: `${dir} (${library.countForRoot(dir)} tracks)`,
		}));
		rows.push({
			kind: 'hint',
			icon: '+',
			text: 'Add directory… (press L in the browser)',
		});
		return rows;
	}

	function render() {
		subtabs.render();
		els.settingsPath.textContent = drill.active
			? `Settings › ${activeView().label} › Library Dirs`
			: `Settings › ${activeView().label}`;
		renderList(els.settingsList, rows());
	}

	// Rows are [path, label] pairs at the root level; the label is what the
	// list shows. Drilled levels supply their own row objects.
	function rows() {
		if (drill.active) return dirRows();
		return activeView().rows.map(([, name]) => ({ icon: '·', text: name }));
	}

	// Keep the cursor on a real row after a removal shrinks the list (the
	// hint row guarantees at least one row remains).
	function clampCursor() {
		const max = rows().length - 1;
		if (getCursor() > max) setCursor(max);
	}

	function descendIntoDirs() {
		drill.active = true;
		drill.rootCursor = getCursor();
		setCursor(0);
		refreshShortcuts();
	}

	function ascend() {
		if (!drill.active) return;
		drill.active = false;
		if (drill.pending) {
			drill.pending = null;
			hideMessage();
		}
		setCursor(drill.rootCursor);
		refreshShortcuts();
	}

	function isDrilled() {
		return drill.active;
	}

	function openDirEntry() {
		const row = dirRows()[getCursor()];
		if (!row) return;
		if (row.kind === 'hint') {
			showMessage('Press L in the browser to add a directory');
			return;
		}
		showMessage(`${row.dir} — ${library.countForRoot(row.dir)} indexed tracks`);
	}

	function removeSelected() {
		if (!drill.active) return;
		drill.pending = null;
		const row = dirRows()[getCursor()];
		if (!row) return;
		if (row.kind === 'hint') {
			showMessage('Press L in the browser to add a directory');
			return;
		}
		drill.pending = { kind: 'remove', dir: row.dir };
		showMessage(
			'Are you sure you want to remove this item from the library? Y/N',
			{ sticky: true },
		);
	}

	// Removal is config-only: pruning stays the scan's job, so the follow-up
	// prompt offers the manual rescan.
	function removeDir(dir) {
		const dirs = config.get('libraryDirs').filter((entry) => entry !== dir);
		config.set('libraryDirs', dirs);
		config.save();
		clampCursor();
		drill.pending = { kind: 'rescan' };
		showMessage(
			'Would you like to rescan the library to clear removed items? Y/N',
			{ sticky: true },
		);
	}

	function rescanLibrary() {
		if (library.scanning) {
			showMessage('Scan already running');
			return;
		}
		// Toast first: scan()'s walk/stat pass is event-loop work, and the
		// sticky prompt must be replaced before the pass can hold the frame.
		showMessage('Scanning library…');
		library.scan().catch(onScanError);
	}

	// Y/N prompts: y/Y answers yes; n/N/Escape/Enter answer no. Other keys
	// leave the prompt up and handle normally, so global playback and quit
	// shortcuts keep working while it is visible.
	function confirmKey(e) {
		if (!drill.pending) return false;
		const key = e.key;
		if (key === 'y' || key === 'Y') {
			const pending = drill.pending;
			drill.pending = null;
			if (pending.kind === 'remove') removeDir(pending.dir);
			else rescanLibrary();
			return true;
		}
		if (key === 'n' || key === 'N' || key === 'Escape' || key === 'Enter') {
			drill.pending = null;
			hideMessage();
			return true;
		}
		return false;
	}

	return {
		render,
		rows,
		// Path of the row under the cursor — applySetting keys on it. Undefined
		// while drilled: root rows are not settings paths.
		selectedPath: () =>
			drill.active ? undefined : activeView().rows[getCursor()]?.[0],
		cycleView: (delta) => subtabs.cycle(delta),
		descendIntoDirs,
		ascend,
		isDrilled,
		openDirEntry,
		removeSelected,
		confirmKey,
	};
}
