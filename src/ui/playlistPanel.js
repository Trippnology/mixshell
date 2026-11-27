import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PLAYLIST_FORMAT_OPTIONS, SCREENS } from '../constants.js';
import { DBG } from '../utils/debug.js';
import { resolveSavePath } from '../utils/pathInput.js';
import {
	filterLoadable,
	readPlaylistFile,
	serializeM3u,
	serializePls,
} from '../utils/playlistIO.js';

// Keys the playlist save prompt swallows without acting — they would
// otherwise drive list navigation / tab switching mid-edit. Left/Right/
// Home/End are NOT here: the prompt's cursor consumes them.
const PROMPT_PARKED_KEYS = new Set([
	'ArrowUp',
	'ArrowDown',
	'PageUp',
	'PageDown',
]);

// Playlist file I/O UI (issues/028): the `w` save prompt (key-capture
// mode with an in-place cursor) and the `o` open flow. Owns the prompt
// state; the controller renders it via getPrompt() and routes keys here.
export function createPlaylistPanel({
	playlist,
	library,
	browser,
	config,
	showMessage,
	hideMessage,
	confirm,
	switchTab,
}) {
	// The save prompt: null or { text, pos, base } — while set, printable
	// keys edit the target path instead of firing shortcuts.
	let prompt = null;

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
		prompt = { text, pos: text.length, base: browser.currentDirectory };
	}

	function finishSave(filePath, format) {
		prompt = null;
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

	function commitSavePrompt() {
		const target = prompt.text.trim();
		if (!target) {
			prompt = null;
			showMessage('Save cancelled');
			return;
		}
		const format = saveFormat();
		const filePath = resolveSavePath(target, { format, base: prompt.base });
		if (existsSync(filePath)) {
			// Keep the prompt — declining returns to the typed text (issues/057).
			confirm.ask(
				`Overwrite ${filePath}? Y/N`,
				() => finishSave(filePath, format),
				hideMessage,
			);
			return;
		}
		finishSave(filePath, format);
	}

	// Key capture for the save prompt. Returns true when consumed; run
	// before every other handler so filenames can contain q/w/s/d etc.
	// False when no prompt is open — the keydown guard doubles as the
	// "prompt active" check. The prompt owns a cursor (prompt.pos):
	// Left/Right move it, Backspace/Delete edit around it, Home/End jump.
	function key(e) {
		if (!prompt) return false;
		const keyName = e.key;
		if (keyName === 'Enter') {
			commitSavePrompt();
			return true;
		}
		if (keyName === 'Escape') {
			prompt = null;
			showMessage('Save cancelled');
			return true;
		}
		if (keyName === 'Backspace') {
			if (prompt.pos > 0) {
				prompt.text =
					prompt.text.slice(0, prompt.pos - 1) + prompt.text.slice(prompt.pos);
				prompt.pos--;
			}
			return true;
		}
		if (keyName === 'Delete') {
			if (prompt.pos < prompt.text.length) {
				prompt.text =
					prompt.text.slice(0, prompt.pos) + prompt.text.slice(prompt.pos + 1);
			}
			return true;
		}
		if (keyName === 'ArrowLeft') {
			prompt.pos = Math.max(0, prompt.pos - 1);
			return true;
		}
		if (keyName === 'ArrowRight') {
			prompt.pos = Math.min(prompt.text.length, prompt.pos + 1);
			return true;
		}
		if (keyName === 'Home') {
			prompt.pos = 0;
			return true;
		}
		if (keyName === 'End') {
			prompt.pos = prompt.text.length;
			return true;
		}
		// Park the rest of the navigation keys so the list stays quiet.
		if (PROMPT_PARKED_KEYS.has(keyName)) return true;
		if (keyName.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
			prompt.text =
				prompt.text.slice(0, prompt.pos) +
				keyName +
				prompt.text.slice(prompt.pos);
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
	function openBrowser() {
		if (!browser.loadDirectory(browser.currentDirectory, true)) {
			showMessage(browser.lastError.error);
		}
		switchTab(SCREENS.BROWSER);
	}

	// Open = replace the queue, park the cursor on track 1, never autoplay.
	// Missing/foreign entries skip with a count instead of failing.
	function openFile(filePath) {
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

	return {
		getPrompt: () => prompt,
		cancelPrompt: () => {
			prompt = null;
		},
		startSavePrompt,
		key,
		openBrowser,
		openFile,
	};
}
