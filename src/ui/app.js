import { readFile } from 'node:fs/promises';

import { TermDOM } from '@b9g/termdom';

import { init } from './controller.js';

/**
 * Boot the TermDOM interface for the given app components.
 * @param {{player: object, playlist: object, browser: object, config: object, library: object, analyzer: object}} app
 * @returns {Promise<{cleanup: Function}>}
 */
export async function startUI(app) {
	// 0.2.0 dropped COLORTERM env reading in favour of querying the terminal,
	// which Konsole et al. answer wrong (drops us to 256 colors). Replicate the
	// old behaviour until upstream detection improves.
	const term = new TermDOM({
		colorDepth: ['truecolor', '24bit'].includes(process.env.COLORTERM)
			? 24
			: 'auto',
	});
	const { document } = term;
	document.title = 'MixShell';

	document.body.innerHTML = await readFile(
		new URL('./index.html', import.meta.url),
		'utf8',
	);

	// Pretty-printed HTML leaves whitespace text nodes that act as extra flex
	// items in the terminal (no inline-layout absorption). Strip them.
	stripWhitespace(document.body);

	const style = document.createElement('style');
	style.textContent = await readFile(
		new URL('./style.css', import.meta.url),
		'utf8',
	);
	document.head.appendChild(style);

	// Attach without awaiting: listeners registered after an awaited attach
	// never receive events (TermDOM quirk); the promise is passed on so
	// measureCell can run once the attach is settled (before that: null).
	const attachReady = term.attach().catch(() => {});

	// Fullscreen moves the UI to the alternate screen (issues/069): the
	// shell's own contents come back on exit and no frame lands in
	// scrollback. Must be called synchronously — attach() marks the document
	// visible before its first render, and once that render has run on the
	// main screen the prompt has been scrolled away and stays gone.
	document.documentElement.requestFullscreen().catch(() => {});

	return init(term, app, attachReady);
}

function stripWhitespace(node) {
	for (const child of [...node.childNodes]) {
		if (child.nodeType === 3 && child.textContent.trim() === '') {
			child.remove();
		} else {
			stripWhitespace(child);
		}
	}
}
