import { homedir } from 'node:os';

import { Browser } from '../components/browser.js';
import { listOutputDevices, resetDeviceProbe } from '../utils/audioDevices.js';
import { resolveDirectoryInput } from '../utils/pathInput.js';
import { createGoToPrompt } from './goToPrompt.js';

// Rows visible in the picker window (issues/041): the dialog paints
// centered over the app; longer listings scroll inside this window.
const LIST_ROWS = 9;

// First-run onboarding (issues/041): a real top-layer <dialog> — termdom
// 0.2.6 implements showModal/close with an inert page behind (hit-testing
// and focus skip the panels while it is up), so no bespoke key-capture
// mode is needed. Steps: pick the music directory (a private Browser
// rooted at $HOME), offer the initial scan, offer the output-device
// picker when more than one device is detected (single-device machines
// skip it silently). Esc skips only the first step; on later steps it
// finishes with the answers already applied (issues/056). Both routes
// persist `onboarded: true` so the flow never nags again.
export function createOnboarding({
	document,
	el,
	config,
	log,
	onFinished,
	startDirectory,
	home = homedir(),
	resolve = resolveDirectoryInput,
	listDevices = listOutputDevices,
}) {
	const dialog = document.createElement('dialog');
	dialog.className = 'onboard';
	const title = el('div', 'onboard-title');
	const sub = el('div', 'onboard-dir');
	const body = el('div', 'onboard-body');
	const hint = el('div', 'onboard-hint');
	dialog.append(title, sub, body, hint);
	document.body.appendChild(dialog);

	const state = {
		open: false,
		// 'pick' → 'scan' → 'device'.
		step: 'pick',
		dir: null,
		scan: false,
		cursor: 0,
		windowStart: 0,
		browser: null,
		// Enumeration kicked off at start(); resolved when the flow reaches
		// the device step — the user can get there before the probes finish
		// and sees a "listing" line until then.
		devicesPromise: null,
		devices: null,
		// Picker's own go-to prompt; base is the directory being shown.
		goTo: createGoToPrompt(),
		// Set only when the launch directory is unusable; cleared on the
		// first navigation (issues/051).
		notice: null,
	};

	function start() {
		if (state.open) return;
		state.open = true;
		state.step = 'pick';
		state.dir = null;
		state.scan = false;
		state.cursor = 0;
		const candidate = startDirectory ?? config.get('mediaDirectory');
		const resolved = candidate
			? resolve(candidate, { base: process.cwd(), home })
			: null;
		const usable = resolved && !resolved.error;
		state.browser = new Browser(usable ? resolved.path : home);
		state.notice =
			candidate && !usable
				? `${resolved?.error ?? `${candidate} is not a directory`} — showing ${home}`
				: null;
		state.devices = null;
		state.devicesPromise = listDevices();
		dialog.showModal();
		log('Onboarding started');
		render();
	}

	function close() {
		state.open = false;
		state.devices = null;
		if (dialog.hasAttribute('open')) dialog.close();
	}

	// Completion persists the flag either way — skipping must not nag on
	// every launch (issues/041: dismissable, never blocking).
	function end(message, callback) {
		config.set('onboarded', true);
		config.save();
		close();
		log(message);
		if (callback) callback({ dir: state.dir, scan: state.scan });
	}

	// Every completion route — last question, auto-skip of the device step,
	// and Esc after a choice — shares this call, so the app's follow-up
	// (browser reload, optional scan, post-onboarding advice) cannot drift.
	function finish() {
		end('Onboarding complete', onFinished);
	}

	// --- Steps ---------------------------------------------------------------

	function confirmDir(dir) {
		state.dir = dir;
		config.set('mediaDirectory', dir);
		state.step = 'scan';
		state.cursor = 0;
		render();
	}

	function answerScan(yes) {
		if (yes) {
			state.scan = true;
			config.set('libraryDirs', [state.dir]);
			config.set('libraryScanOnStart', true);
		}
		enterDeviceStep();
	}

	function enterDeviceStep() {
		state.step = 'device';
		state.cursor = 0;
		render(); // "Listing output devices…" while the probes run
		state.devicesPromise.then((devices) => {
			if (!state.open || state.step !== 'device') return;
			state.devices = devices;
			// Single-device machines skip the step silently (issues/041).
			if (devices.length > 1) render();
			else finish();
		});
	}

	function pickDevice() {
		if (!state.devices) return; // enumeration still running
		const id = state.cursor === 0 ? null : state.devices[state.cursor - 1].id;
		if (id) {
			config.set('audioDevice', id);
			// Same heal as the settings re-pick (issues/047): a fresh choice
			// clears any poisoned probe verdict.
			resetDeviceProbe(id);
		}
		finish();
	}

	function activate() {
		if (state.step === 'pick') {
			// Row 0 is synthetic "This folder" (issues/051): Enter confirms
			// the directory currently shown, wherever navigation took us.
			if (state.cursor === 0) {
				confirmDir(state.browser.currentDirectory);
				return;
			}
			const entry = state.browser.entries[state.cursor - 1];
			if (!entry) return;
			// Enter on a directory confirms the choice (issues/041); `..`
			// stays a navigation row — confirming the parent is nonsense.
			if (entry.isDirectory && entry.name !== '..') confirmDir(entry.path);
			else if (entry.isDirectory) loadDir(entry.path);
		} else if (state.step === 'scan') {
			answerScan(state.cursor === 0);
		} else if (state.step === 'device') {
			pickDevice();
		}
	}

	// --- Browser navigation ---------------------------------------------------

	function loadDir(dirPath) {
		// Picker owns its own notice slot — no toast behind the modal.
		if (!state.browser.loadDirectory(dirPath)) {
			state.notice = state.browser.lastError.error;
			return; // cursor stays on the entry, listing stays intact
		}
		state.cursor = state.browser.selectedIndex + 1; // row 0 is "This folder"
		state.notice = null;
	}

	function drill() {
		if (state.cursor === 0) return;
		const entry = state.browser.entries[state.cursor - 1];
		if (entry?.isDirectory) loadDir(entry.path);
	}

	function ascend() {
		// Browser.goBack() now climbs to the parent with empty history too.
		if (state.browser.goBack()) {
			state.cursor = state.browser.selectedIndex + 1;
			state.notice = null;
		}
	}

	// --- Keys -----------------------------------------------------------------
	// The controller routes every key here while the dialog is open (the
	// page behind is inert anyway); true = consumed.

	function move(delta, count) {
		if (count <= 0) return;
		state.cursor = (((state.cursor + delta) % count) + count) % count;
	}

	function key(e) {
		if (!state.open) return false;
		// Prompt owns every key while open (invariant 5): typed paths may
		// contain q/s/n/p/m/Space/digits without firing shortcuts.
		if (state.goTo.key(e)) {
			render();
			return true;
		}
		const key = e.key;
		if (key === 'Escape') {
			// Only the pick step skips: later steps already applied their
			// answers to config (issues/056), so finish through the same
			// path as a completed run and let onFinished apply them.
			if (state.step === 'pick')
				end('Onboarding skipped — defaults kept', onFinished);
			else finish();
			return true;
		}
		if (state.step === 'pick' && key === 'g') {
			state.goTo.start({
				base: state.browser.currentDirectory,
				onConfirm: (dir) => confirmDir(dir),
			});
			render();
			return true;
		}
		const count =
			state.step === 'pick'
				? state.browser.entries.length + 1
				: state.step === 'scan'
					? 2
					: deviceRows().length;
		if (count > 0) {
			if (key === 'ArrowDown') move(1, count);
			else if (key === 'ArrowUp') move(-1, count);
			else if (key === 'PageDown')
				move(state.step === 'pick' ? LIST_ROWS : 1, count);
			else if (key === 'PageUp')
				move(state.step === 'pick' ? -LIST_ROWS : -1, count);
			else if (key === 'Home') state.cursor = 0;
			else if (key === 'End') state.cursor = count - 1;
			else if (state.step === 'pick' && (key === 'ArrowRight' || key === 'l'))
				drill();
			else if (state.step === 'pick' && (key === 'ArrowLeft' || key === 'h'))
				ascend();
			else if (key === 'Enter' && !e.altKey && !e.ctrlKey && !e.metaKey)
				activate();
			else if (state.step === 'scan' && (key === 'y' || key === 'Y'))
				answerScan(true);
			else if (state.step === 'scan' && (key === 'n' || key === 'N'))
				answerScan(false);
		}
		render();
		return true;
	}

	// --- Rendering ------------------------------------------------------------

	function stepRows() {
		if (state.step === 'pick') {
			return [
				{ icon: '▸', text: 'This folder/' },
				...state.browser.entries.map((entry) => ({
					icon: entry.isDirectory
						? '▸'
						: entry.isPlaylist
							? '≡'
							: entry.isAudio
								? '♪'
								: '·',
					text: entry.isDirectory ? `${entry.name}/` : entry.name,
				})),
			];
		}
		if (state.step === 'scan') {
			return [
				{ icon: ' ', text: 'Y — Scan music into the library now' },
				{ icon: ' ', text: 'N — Just use it as the media directory' },
			];
		}
		return deviceRows();
	}

	function deviceRows() {
		if (!state.devices) {
			return [{ icon: ' ', text: 'Listing output devices…' }];
		}
		return [
			{ icon: ' ', text: 'Default (system output)' },
			...state.devices.map((device) => ({
				icon: ' ',
				text: device.name || device.id,
			})),
		];
	}

	// Keep the cursor inside the visible window (plain offset windowing —
	// the dialog list is not a virtualized panel scroller). This is the only
	// writer of windowStart: every render re-derives it from the cursor.
	function clampWindow(length) {
		if (state.cursor < state.windowStart) state.windowStart = state.cursor;
		if (state.cursor >= state.windowStart + LIST_ROWS) {
			state.windowStart = state.cursor - LIST_ROWS + 1;
		}
		state.windowStart = Math.max(
			0,
			Math.min(state.windowStart, Math.max(0, length - LIST_ROWS)),
		);
	}

	function paintRows(rows) {
		clampWindow(rows.length);
		body.replaceChildren();
		const stop = Math.min(rows.length, state.windowStart + LIST_ROWS);
		for (let i = state.windowStart; i < stop; i++) {
			const row = el('div', 'list-item');
			if (i === state.cursor) row.classList.add('selected');
			row.appendChild(el('span', 'icon', rows[i].icon));
			row.appendChild(el('span', 'text', rows[i].text));
			body.appendChild(row);
		}
	}

	function render() {
		if (!state.open) return;
		if (state.step === 'pick') {
			title.textContent = 'Welcome to MixShell — where is your music?';
			sub.textContent = `${state.notice ?? state.browser.currentDirectory}${state.goTo.suffix()}`;
			hint.textContent = state.goTo.isOpen()
				? 'Enter confirm · Esc cancel'
				: '↑↓ move · → open · ← Back/up · g Go to · Enter choose · Esc skip';
		} else if (state.step === 'scan') {
			title.textContent = 'Scan into the library?';
			sub.textContent = state.dir;
			hint.textContent = '↑↓ choose · Enter confirm · Esc finish (no scan)';
		} else {
			title.textContent = 'Choose output device';
			sub.textContent = 'Applies from the next play';
			hint.textContent = '↑↓ choose · Enter confirm · Esc finish';
		}
		paintRows(stepRows());
	}

	return { start, key, isOpen: () => state.open };
}
