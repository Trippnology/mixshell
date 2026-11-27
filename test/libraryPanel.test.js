import assert from 'node:assert';

import { createLibraryPanel } from '../src/ui/libraryPanel.js';

const tracks = [
	{ path: '/a.mp3', artist: 'Pink Floyd', title: 'One', group: 'Pink Floyd' },
	{ path: '/b.mp3', artist: 'Pink Floyd', title: 'Two', group: 'Pink Floyd' },
	{ path: '/c.mp3', artist: 'Other', title: 'Three', group: 'Other' },
];

function makePanel(groupRows = [], allTracks = tracks) {
	let cursor = 0;
	const added = [];
	const messages = [];
	const node = () => ({ textContent: '', classList: { toggle() {} } });
	const library = {
		isConfigured: () => true,
		scanning: false,
		groupBy: () => groupRows,
		tracksWhere: (_key, value) =>
			tracks
				.filter((track) => track.group === value)
				.map(({ group, ...track }) => track),
		search: () => allTracks,
		mostPlayed: () => tracks,
	};
	const playlist = {
		current: null,
		addMultiple: (paths) => added.push(...paths),
	};
	const panel = createLibraryPanel({
		library,
		player: {},
		playlist,
		els: {
			libraryPath: node(),
			libraryEmpty: node(),
			libraryList: node(),
			librarySubtabs: { appendChild() {} },
		},
		el: () => ({
			dataset: {},
			addEventListener() {},
			classList: { toggle() {} },
		}),
		getCursor: () => cursor,
		setCursor: (next) => {
			cursor = next;
		},
		selectedRow: () => panel.rows()[cursor],
		showMessage: (message) => messages.push(message),
		refreshShortcuts() {},
		renderList() {},
	});
	return { panel, added, messages, moveTo: (index) => (cursor = index) };
}

const groupRow = {
	kind: 'group',
	value: 'Pink Floyd',
	icon: '▸',
	text: 'Pink Floyd (2)',
};

describe('library panel group rows', () => {
	it('addAll queues every track in view, not just the selected group', () => {
		const { panel, added, messages } = makePanel([
			groupRow,
			{ ...groupRow, value: 'Other' },
		]);
		panel.addAll();
		assert.deepEqual(added, ['/a.mp3', '/b.mp3', '/c.mp3']);
		assert.deepEqual(messages, ['Added 3 tracks to playlist']);
	});

	it('addAll keeps queueing every row of a track level', () => {
		const { panel, added, messages } = makePanel();
		panel.cycleView(4); // Artists → Most Played
		panel.addAll();
		assert.deepEqual(added, ['/a.mp3', '/b.mp3', '/c.mp3']);
		assert.deepEqual(messages, ['Added 3 tracks to playlist']);
	});

	it('addAll says nothing to add instead of zero tracks', () => {
		const { panel, added, messages } = makePanel([], []);
		panel.addAll();
		assert.deepEqual(added, []);
		assert.deepEqual(messages, ['Nothing to add']);
	});

	it('openGroup drills into a group but ignores a track row', () => {
		const { panel, moveTo } = makePanel([groupRow]);
		panel.openGroup();
		assert.deepEqual(
			panel.rows().map((row) => row.path),
			['/a.mp3', '/b.mp3'],
		);
		moveTo(0);
		panel.openGroup();
		assert.deepEqual(
			panel.rows().map((row) => row.path),
			['/a.mp3', '/b.mp3'],
		);
	});
});
