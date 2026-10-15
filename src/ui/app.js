import { readFile } from 'node:fs/promises';

import { TermDOM } from '@b9g/termdom';

import { mountCellProbe } from '../utils/cellart.js';
import { init } from './controller.js';

/**
 * Boot the TermDOM interface for the given app components.
 * @param {{player: object, playlist: object, browser: object, config: object}} app
 * @returns {Promise<{log: Function, showMessage: Function, cleanup: Function}>}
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

	// Cell-aspect probe: a hidden replaced image the engine lays out with the
	// terminal's real cell pixels. Mounted before attach so it decodes during
	// the startup frames and reads true by the first track render.
	const cellProbe = mountCellProbe(document);

	// Attach without awaiting: listeners registered after an awaited attach
	// never receive events (TermDOM quirk).
	term.attach();

	return init(term, app, cellProbe);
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
