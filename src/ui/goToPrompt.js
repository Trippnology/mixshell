import { resolveDirectoryInput } from '../utils/pathInput.js';

// One prompt, three hosts (onboarding picker, browser tab, Settings row).
// Owns its own text cursor; the host supplies the base directory for
// relative paths and the callback for a confirmed directory. key() returns
// true when the prompt consumed the event (invariant 5: above digits and
// global shortcuts). Editing keys mirror the playlist save prompt.
export function createGoToPrompt() {
	let prompt = null;

	function start({ base, onConfirm }) {
		prompt = { text: '', pos: 0, base, onConfirm, error: null };
	}

	function key(e) {
		if (!prompt) return false;
		const keyName = e.key;
		if (keyName === 'Enter') {
			if (!prompt.text.trim()) {
				prompt = null;
				return true;
			}
			const { path, error } = resolveDirectoryInput(prompt.text, {
				base: prompt.base,
			});
			if (error) {
				prompt.error = error;
				return true;
			}
			const onConfirm = prompt.onConfirm;
			// A host that cannot open the directory returns the reason; keep
			// the prompt open so it can be corrected in place (issues/054).
			const confirmError = onConfirm(path);
			if (confirmError) {
				prompt.error = confirmError;
				return true;
			}
			prompt = null;
			return true;
		}
		if (keyName === 'Escape') {
			prompt = null;
			return true;
		}
		if (keyName === 'Backspace') {
			if (prompt.pos > 0) {
				prompt.text =
					prompt.text.slice(0, prompt.pos - 1) + prompt.text.slice(prompt.pos);
				prompt.pos--;
				prompt.error = null;
			}
			return true;
		}
		if (keyName === 'Delete') {
			if (prompt.pos < prompt.text.length) {
				prompt.text =
					prompt.text.slice(0, prompt.pos) + prompt.text.slice(prompt.pos + 1);
				prompt.error = null;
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
		// Don't scroll the panel or open the browser filter mid-prompt.
		if (keyName === 'PageUp' || keyName === 'PageDown') return true;
		if (e.ctrlKey && !e.metaKey && !e.altKey && keyName.toLowerCase() === 'f')
			return true;
		if (keyName.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
			prompt.text =
				prompt.text.slice(0, prompt.pos) +
				keyName +
				prompt.text.slice(prompt.pos);
			prompt.pos++;
			prompt.error = null;
			return true;
		}
		return false;
	}

	// Appended to whatever the host already shows, so the cursor and the
	// rejection message land on the same line (footer height never changes).
	function suffix() {
		if (!prompt) return '';
		const text = `${prompt.text.slice(0, prompt.pos)}▌${prompt.text.slice(prompt.pos)}`;
		return ` · Go to (from ${prompt.base}): "${text}"${
			prompt.error ? ` — ${prompt.error}` : ''
		}`;
	}

	return { start, key, suffix, isOpen: () => !!prompt };
}
