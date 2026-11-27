import {
	AUDIO_ENGINES,
	FPS_OPTIONS,
	PLAYLIST_FORMAT_OPTIONS,
	SEEK_STEP_OPTIONS,
	SMOOTHING_LABELS,
	SMOOTHING_OPTIONS,
	VOLUME_STEP_OPTIONS,
} from '../constants.js';
import {
	friendlyDeviceName,
	listOutputDevices,
	resetDeviceProbe,
} from '../utils/audioDevices.js';
import { ART_STYLES, THEMES, VIZ_BARS } from './constants.js';
import { createGoToPrompt } from './goToPrompt.js';
import { createSubtabs } from './subtabs.js';

// Settings panel (issues/024): the Library panel's sub-screen pattern
// applied to settings. Views + rows come from Config's settingsViews
// getter; labels interpolate config values, so every render re-maps them.
export function createSettingsPanel({
	config,
	library,
	analyzer,
	syncVizNeeds,
	els,
	el,
	getCursor,
	setCursor,
	showMessage,
	hideMessage,
	confirm,
	refreshShortcuts,
	onScanError,
	renderList,
	applyTheme,
	onArtStyleChanged,
	startVisualizer,
	runOnboarding,
	onMediaDirectoryChanged,
	listDevices = listOutputDevices,
	resetProbe = resetDeviceProbe,
}) {
	// Drilled levels (issues/031, /058), mirroring the library panel's
	// stack/cursor-restore pattern: `dirs` for scan roots, `devices` for the
	// output-device picker. Y/N prompts live in the controller's shared
	// confirm, so the Browser's scan question (issues/053) and the playlist
	// overwrite question (issues/057) can be answered from any tab.
	const drill = { level: null, rootCursor: 0 };
	// Media Directory row's inline prompt (issues/051), based on the
	// current value; Enter saves the typed directory.
	const goTo = createGoToPrompt();

	// Rows that act rather than hold a steppable value (issue 058): ←/→
	// leave these alone so ← keeps its Back/no-op meaning.
	const ACTION_PATHS = new Set([
		'default_dir',
		'library_dirs',
		'library_rescan',
		'run_setup',
	]);
	// Null while enumeration runs: deviceRows shows the listing hint.
	const deviceList = { devices: null };

	const subtabs = createSubtabs({
		views: config.settingsViews,
		el,
		mount: els.settingsSubtabs,
		onChange: () => {
			drill.active = false;
			if (confirm.isOpen()) confirm.cancel();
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
		els.settingsPath.textContent = `${
			drill.level
				? `Settings › ${activeView().label} › ${
						drill.level === 'dirs' ? 'Library Dirs' : 'Output Device'
					}`
				: `Settings › ${activeView().label}`
		}${goTo.suffix()}`;
		renderList(els.settingsList, rows());
	}

	// Rows are [path, label] pairs at the root level; the label is what the
	// list shows. Drilled levels supply their own row objects.
	function rows() {
		if (drill.level === 'dirs') return dirRows();
		if (drill.level === 'devices') return deviceRows();
		return activeView().rows.map(([, name]) => ({ icon: '·', text: name }));
	}

	// Keep the cursor on a real row after a removal shrinks the list (the
	// hint row guarantees at least one row remains).
	function clampCursor() {
		const max = rows().length - 1;
		if (getCursor() > max) setCursor(max);
	}

	function descendIntoDirs() {
		drill.level = 'dirs';
		drill.rootCursor = getCursor();
		setCursor(0);
		refreshShortcuts();
	}

	function ascend() {
		if (!drill.level) return;
		drill.level = null;
		if (confirm.isOpen()) confirm.cancel();
		setCursor(drill.rootCursor);
		refreshShortcuts();
	}

	function isDrilled() {
		return drill.level !== null;
	}

	function isDeviceList() {
		return drill.level === 'devices';
	}

	function openDirEntry() {
		const row = dirRows()[getCursor()];
		if (!row) return;
		if (row.kind === 'hint') {
			openAddDirPrompt();
			return;
		}
		showMessage(`${row.dir} — ${library.countForRoot(row.dir)} indexed tracks`);
	}

	// Add a scan root from Settings (issues/053), based at the current media
	// directory. The Browser's `L` asks through the same helper.
	function addDirAndAskScan(dir) {
		const dirs = config.get('libraryDirs');
		if (!dirs.includes(dir)) {
			config.set('libraryDirs', [...dirs, dir]);
			config.save();
		}
		render();
		confirm.ask(
			`Scan "${dir}" into the library now? Y/N`,
			() => rescanLibrary(),
			() =>
				showMessage(`Added to library: ${dir} — rescan in Settings › Library`),
		);
	}

	function openAddDirPrompt() {
		goTo.start({
			base: config.get('mediaDirectory'),
			onConfirm: addDirAndAskScan,
		});
	}

	function removeSelected() {
		if (drill.level !== 'dirs') return;
		if (confirm.isOpen()) confirm.cancel();
		const row = dirRows()[getCursor()];
		if (!row) return;
		if (row.kind === 'hint') {
			showMessage('Press L in the browser to add a directory');
			return;
		}
		confirm.ask(
			'Are you sure you want to remove this item from the library? Y/N',
			() => removeDir(row.dir),
			hideMessage,
		);
	}

	// Removal is config-only: pruning stays the scan's job, so the follow-up
	// prompt offers the manual rescan.
	function removeDir(dir) {
		const dirs = config.get('libraryDirs').filter((entry) => entry !== dir);
		config.set('libraryDirs', dirs);
		config.save();
		clampCursor();
		confirm.ask(
			'Would you like to rescan the library to clear removed items? Y/N',
			() => rescanLibrary(),
			hideMessage,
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

	// Output device (issues/042, /058). Arrows step through the same
	// `[Default, …devices]` options Enter used to cycle; Enter opens a list.
	// Enumeration is async, so the list shows a hint row until it lands.
	// A stored id no longer attached stays visible, marked as such.
	function announceDevice(value, devices) {
		// Re-picking a device clears its probe verdict (issues/047) so the
		// next play re-probes it — a replugged device heals instead of
		// staying on the system default until restart.
		if (value) resetProbe(value);
		const label = value
			? (friendlyDeviceName(value) ??
				devices.find((device) => device.id === value)?.name ??
				value)
			: 'Default';
		showMessage(
			devices.length || value
				? `Output device: ${label} (next play)`
				: 'No output devices detected — using Default',
		);
	}

	function deviceRows() {
		if (!deviceList.devices) {
			return [{ icon: ' ', text: 'Listing output devices…' }];
		}
		const devices = deviceList.devices;
		const rows = [
			{ icon: ' ', text: 'Default (system output)' },
			...devices.map((device) => ({
				icon: ' ',
				text: device.name || device.id,
			})),
		];
		const stored = config.get('audioDevice');
		if (stored && !devices.some((device) => device.id === stored)) {
			rows.push({
				icon: ' ',
				text: `${friendlyDeviceName(stored) ?? stored} (not connected)`,
			});
		}
		return rows;
	}

	function openDeviceList() {
		drill.level = 'devices';
		drill.rootCursor = getCursor();
		setCursor(0);
		deviceList.devices = null;
		refreshShortcuts();
		listDevices().then((devices) => {
			if (!isDeviceList()) return; // left while the probes ran
			deviceList.devices = devices;
			render();
		});
	}

	function stepAudioDevice(direction) {
		showMessage('Listing output devices…');
		listDevices().then((devices) => {
			const options = [null, ...devices.map((d) => d.id)];
			const value = config.step('audioDevice', options, direction);
			announceDevice(value, devices);
			render();
		});
	}

	function chooseDevice() {
		if (!isDeviceList() || !deviceList.devices) return;
		const devices = deviceList.devices;
		const index = getCursor() - 1;
		// Below row 0 is Default; a row past the enumerated devices is the
		// stored (disconnected) id.
		const value =
			index < 0 ? null : (devices[index]?.id ?? config.get('audioDevice'));
		config.set('audioDevice', value);
		config.save();
		announceDevice(value, devices);
		ascend();
	}

	// Y/N prompts: y/Y answers yes; n/N/Escape/Enter answer no. Other keys
	// leave the prompt up and handle normally, so global playback and quit
	// shortcuts keep working while it is visible.
	const confirmKey = (e) => confirm.key(e);

	// Path of the row under the cursor — applySelected keys on it.
	// Undefined while drilled: root rows are not settings paths.
	function selectedPath() {
		return drill.level ? undefined : activeView().rows[getCursor()]?.[0];
	}

	// Keyed on the selected row's path, not the positional index —
	// positional cases break silently when rows reorder. View-key-only
	// side effects (theme body class, art repaint) stay in the controller
	// via the injected callbacks. `direction` is 0 for Enter, ±1 for arrows
	// (issue 058); action rows ignore arrows so ← stays Back/no-op.
	function applySelected(direction = 0) {
		const path = selectedPath();
		if (!path) return false;
		if (direction && ACTION_PATHS.has(path)) return false;
		const step = direction || 1;
		switch (path) {
			case 'audio_device':
				if (direction) stepAudioDevice(direction);
				else openDeviceList();
				break;
			case 'default_dir':
				goTo.start({
					base: config.get('mediaDirectory'),
					onConfirm: (dir) => {
						config.set('mediaDirectory', dir);
						config.save();
						showMessage(`Media Directory: ${dir}`);
						onMediaDirectoryChanged(dir);
						render();
					},
				});
				break;
			case 'theme': {
				const v = config.step('theme', THEMES, step);
				applyTheme();
				showMessage(`Theme: ${v}`);
				break;
			}
			case 'audio_engine': {
				const v = config.step('audioEngine', AUDIO_ENGINES, step);
				showMessage(`Audio Engine: ${v} (next play)`);
				break;
			}
			case 'volume_step': {
				const v = config.step('volumeStep', VOLUME_STEP_OPTIONS, step);
				showMessage(`Volume Step: ${v}%`);
				break;
			}
			case 'seek_step': {
				const v = config.step('seekStep', SEEK_STEP_OPTIONS, step);
				refreshShortcuts();
				showMessage(`Seek Step: ${v}s`);
				break;
			}
			case 'playlist_save_format': {
				const v = config.step(
					'playlistSaveFormat',
					PLAYLIST_FORMAT_OPTIONS,
					step,
				);
				showMessage(`Playlist Save Format: ${v}`);
				break;
			}
			case 'auto_play_first': {
				// Player reads the flag on every firstTrackQueued event,
				// so no restart is needed (issues/064).
				const enabled = !config.get('play_when_first_track_queued');
				config.set('play_when_first_track_queued', enabled);
				config.save();
				showMessage(`Auto-play First Queued: ${enabled ? 'ON' : 'OFF'}`);
				break;
			}
			case 'media_keys': {
				// The helper starts once at boot (issues/048), so the new value
				// only takes effect on the next start.
				const enabled = !config.get('mediaKeys');
				config.set('mediaKeys', enabled);
				config.save();
				showMessage(`Media Keys: ${enabled ? 'ON' : 'OFF'} (next start)`);
				break;
			}
			case 'albumart_style': {
				const v = config.step('albumArtStyle', ART_STYLES, step);
				onArtStyleChanged();
				showMessage(`Album Art Style: ${v}`);
				break;
			}
			case 'visualizer_quality': {
				const v = config.step('visualizerQuality', Object.keys(VIZ_BARS), step);
				analyzer.updateQualitySettings();
				syncVizNeeds();
				showMessage(`Visualizer Quality: ${v}`);
				break;
			}
			case 'visualizer_fps': {
				const v = config.step('visualizerFPS', FPS_OPTIONS, step);
				startVisualizer();
				showMessage(`Visualizer FPS: ${v}`);
				break;
			}
			case 'visualizer_smoothing': {
				const v = config.step('visualizerSmoothing', SMOOTHING_OPTIONS, step);
				analyzer.updateQualitySettings();
				showMessage(`Visualizer Smoothing: ${SMOOTHING_LABELS[v] ?? v}`);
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
					openAddDirPrompt();
					break;
				}
				rescanLibrary();
				break;
			}
			case 'library_dirs':
				descendIntoDirs();
				break;
			case 'library_scan_start': {
				const enabled = !config.get('libraryScanOnStart');
				config.set('libraryScanOnStart', enabled);
				config.save();
				showMessage(`Scan on Start: ${enabled ? 'ON' : 'OFF'}`);
				break;
			}
			case 'run_setup':
				// Re-arms the onboarding flow (issues/041): it persists
				// `onboarded: true` on completion, so run-up sets the flag
				// to false for this invocation only.
				config.set('onboarded', false);
				config.save();
				runOnboarding();
				break;
		}
		return true;
	}

	return {
		render,
		rows,
		cycleView: (delta) => subtabs.cycle(delta),
		descendIntoDirs,
		ascend,
		isDrilled,
		isDeviceList,
		chooseDevice,
		openDirEntry,
		removeSelected,
		addDirAndAskScan,
		confirmKey,
		promptKey: (e) => goTo.key(e),
		applySelected,
	};
}
