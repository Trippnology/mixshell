// Keyboard shortcut helpers. Both pure so they can be tested without a DOM.

// Single-letter shortcuts fire only with Ctrl/Alt/Meta released (issue 062).
// Shift is allowed — Shift+Enter is an explicit combo.
export function isPlain(e) {
	return !e.ctrlKey && !e.metaKey && !e.altKey;
}

// Footer shortcut packing (issues/066). Greedy and in order: an entry's
// width is its key + one space + its label, a separator costs 3 columns and
// is dropped at a line break. The controller renders one <div> per returned
// line (CSS clips a line that is still too long with nowrap, it never wraps).
export function packShortcuts(entries, cols) {
	const lines = [];
	let line = [];
	let width = 0;
	for (const entry of entries) {
		const w = entry[0].length + 1 + entry[1].length;
		if (line.length && width + 3 + w > cols) {
			lines.push(line);
			line = [];
			width = 0;
		}
		if (line.length) width += 3;
		line.push(entry);
		width += w;
	}
	if (line.length) lines.push(line);
	return lines;
}
