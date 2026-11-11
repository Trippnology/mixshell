/**
 * Terminal graphics-capability hints for the debug panel.
 *
 * termdom 0.2.6 negotiates kitty graphics (real pixels in kitty/Ghostty)
 * during attach, but exposes no public API for the negotiated result —
 * the resolved state lives in the framebuffer's internal slots. This
 * heuristic reads the environment instead: it can say which terminal we
 * are likely under, never whether the negotiation actually succeeded.
 * A definitive indicator needs an upstream getter (issues/035).
 */

/**
 * Detect which kitty-graphics-capable terminal we are running under.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ env: string|null, note: string|null }}
 */
export function detectGraphicsEnv(env = process.env) {
	if (env.TMUX) {
		return {
			env: 'tmux',
			note: 'kitty graphics needs allow-passthrough',
		};
	}
	if (
		env.KITTY_WINDOW_ID ||
		env.KITTY_PID ||
		env.TERM?.startsWith('xterm-kitty')
	) {
		return { env: 'kitty', note: null };
	}
	if (env.GHOSTTY_RESOURCES_DIR || env.TERM === 'xterm-ghostty') {
		return { env: 'ghostty', note: null };
	}
	return { env: null, note: null };
}

/**
 * Debug-panel label for the graphics row: the requested engine mode
 * (we pass none, so both default to auto) plus the environment hint.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function graphicsLabel(env = process.env) {
	const { env: name, note } = detectGraphicsEnv(env);
	if (!name) return 'auto (env: none detected)';
	return `auto (env: ${name}${note ? ` — ${note}` : ''})`;
}
