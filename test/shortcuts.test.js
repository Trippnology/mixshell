import assert from 'node:assert';

import { isPlain, packShortcuts } from '../src/ui/shortcuts.js';

const width = (entry) => entry[0].length + 1 + entry[1].length;
const lineWidth = (line) =>
	line.reduce((sum, entry) => sum + width(entry), 0) + (line.length - 1) * 3;

describe('isPlain', () => {
	it('accepts an unmodified key and Shift', () => {
		assert.equal(isPlain({ key: 'q' }), true);
		assert.equal(isPlain({ key: 'Enter', shiftKey: true }), true);
	});

	it('rejects Ctrl, Alt and Meta on their own and combined', () => {
		for (const e of [
			{ key: 'q', ctrlKey: true },
			{ key: 'a', altKey: true },
			{ key: 'f', metaKey: true },
			{ key: 'l', ctrlKey: true, shiftKey: true },
			{ key: 'j', ctrlKey: true, altKey: true, metaKey: true },
		]) {
			assert.equal(isPlain(e), false);
		}
	});
});

describe('packShortcuts', () => {
	it('returns no lines for no entries', () => {
		assert.deepEqual(packShortcuts([], 80), []);
	});

	it('fits entries that share a line together, once, in order', () => {
		const entries = [
			['a', 'Alpha'],
			['b', 'Beta'],
		];
		assert.deepEqual(packShortcuts(entries, 20), [entries]);
	});

	it('breaks before an entry that would overflow', () => {
		const entries = [
			['a', 'Alpha'],
			['b', 'Beta'],
		];
		assert.deepEqual(packShortcuts(entries, 13), [[entries[0]], [entries[1]]]);
	});

	it('keeps an entry longer than the line on a line of its own', () => {
		const long = ['x', 'A label far longer than the line'];
		const entries = [long, ['y', 'Z']];
		const lines = packShortcuts(entries, 5);
		assert.deepEqual(lines, [[long], [entries[1]]]);
		assert.ok(width(long) > 5);
	});

	it('packs a realistic footer at 80 columns', () => {
		const entries = [
			['↑/↓', 'Move'],
			['Enter', 'Play'],
			['Space', 'Pause'],
			['a', 'Art'],
			['v', 'Viz'],
			['q', 'Quit'],
		];
		const lines = packShortcuts(entries, 78);
		assert.equal(lines.length, 1);
		assert.deepEqual(lines.flat(), entries);
		assert.ok(lineWidth(lines[0]) <= 78);
	});

	it('uses fewer lines at 120 columns than at 80', () => {
		const entries = [
			['←/→', 'Back/Open'],
			['↑/↓', 'Move'],
			['Enter', 'Play'],
			['Space', 'Pause'],
			['a', 'Art'],
			['v', 'Viz'],
			['s', 'Shuffle'],
			['r', 'Repeat'],
			['f', 'Filter'],
			['/', 'Search'],
		];
		const at80 = packShortcuts(entries, 78);
		const at120 = packShortcuts(entries, 118);
		assert.ok(at120.length < at80.length);
		for (const lines of [at80, at120]) {
			assert.deepEqual(lines.flat(), entries);
			for (const line of lines) {
				assert.ok(lineWidth(line) <= (lines === at80 ? 78 : 118));
			}
		}
	});
});
