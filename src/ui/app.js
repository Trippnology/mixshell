import { readFile } from 'node:fs/promises';

import { TermDOM } from '@b9g/termdom';

import { init } from './controller.js';

/**
 * Boot the TermDOM interface for the given app components.
 * @param {{player: object, playlist: object, browser: object, config: object}} app
 * @returns {Promise<{log: Function, showMessage: Function, cleanup: Function}>}
 */
export async function startUI(app) {
	const term = new TermDOM();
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
	// never receive events (TermDOM quirk).
	term.attach();

	return init(term, app);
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
