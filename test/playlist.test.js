import assert from 'node:assert';

import { Playlist } from '../src/components/playlist.js';

function makePlaylist(trackCount = 2) {
	const playlist = new Playlist();
	const paths = Array.from(
		{ length: trackCount },
		(_, index) => `/music/track-${index}.mp3`,
	);
	playlist.addMultiple(paths);
	return playlist;
}

describe('Playlist boundaries', () => {
	it('next returns null at the last track with repeat off', () => {
		const playlist = makePlaylist();
		playlist.select(1);

		assert.strictEqual(playlist.next(), null);
		assert.strictEqual(playlist.currentIndex, 1);
	});

	it('next returns null after the only track with repeat off', () => {
		const playlist = makePlaylist(1);

		assert.strictEqual(playlist.next(), null);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('next wraps with repeat all', () => {
		const playlist = makePlaylist();
		playlist.select(1);
		playlist.repeat = 'all';

		assert.strictEqual(playlist.next(), playlist.tracks[0]);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('previous returns null at the first track with repeat off', () => {
		const playlist = makePlaylist();

		assert.strictEqual(playlist.previous(), null);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('previous wraps with repeat all', () => {
		const playlist = makePlaylist();
		playlist.repeat = 'all';

		assert.strictEqual(playlist.previous(), playlist.tracks[1]);
		assert.strictEqual(playlist.currentIndex, 1);
	});
});

describe('Playlist queue operations (issues/025)', () => {
	it('replaceAll loads the given tracks and parks the cursor', () => {
		const playlist = makePlaylist(3);
		playlist.select(1);
		let updated = 0;
		playlist.on('updated', () => updated++);
		let firstQueued = 0;
		playlist.on('firstTrackQueued', () => firstQueued++);

		const paths = ['/music/new-0.mp3', '/music/new-1.mp3', '/music/new-2.mp3'];
		playlist.replaceAll(paths);

		assert.deepStrictEqual(
			playlist.tracks.map((track) => track.path),
			paths,
		);
		assert.strictEqual(playlist.currentIndex, -1);
		assert.strictEqual(updated, 1);
		assert.strictEqual(firstQueued, 0);
	});

	it('replaceAll skips non-audio paths', () => {
		const playlist = new Playlist();

		playlist.replaceAll(['/music/keep.mp3', '/music/notes.txt']);

		assert.strictEqual(playlist.length, 1);
		assert.strictEqual(playlist.tracks[0].path, '/music/keep.mp3');
	});

	it('replaceAll rebuilds the shuffle order on the next cycle start', () => {
		const playlist = new Playlist();
		playlist.toggleShuffle();

		playlist.replaceAll(['/music/a.mp3', '/music/b.mp3', '/music/c.mp3']);

		assert.deepStrictEqual(playlist.shuffleOrder, []);
		playlist.select(0);
		assert.strictEqual(playlist.shuffleOrder.length, 3);
		assert.strictEqual(playlist.shuffleOrder[0], playlist.current);
	});

	it('insertNext splices directly after the playing track', () => {
		const playlist = makePlaylist(4);
		playlist.select(1);
		let updated = 0;
		playlist.on('updated', () => updated++);

		playlist.insertNext('/music/inserted.mp3');

		assert.strictEqual(playlist.length, 5);
		assert.strictEqual(playlist.tracks[2].path, '/music/inserted.mp3');
		assert.strictEqual(updated, 1);
		// One step forward from the playing track lands on the insertion.
		assert.strictEqual(playlist.next().path, '/music/inserted.mp3');
	});

	it('insertNext is visible in the shuffle order without rebuilding it', () => {
		const playlist = makePlaylist(5);
		playlist.toggleShuffle();
		const orderBefore = [...playlist.shuffleOrder];
		const current = playlist.current;
		const position = playlist.shuffleOrder.indexOf(current);

		playlist.insertNext('/music/shuffle-insert.mp3');

		assert.strictEqual(playlist.shuffleOrder.length, 6);
		// Same relative order, the insertion sitting right after current.
		assert.strictEqual(
			playlist.shuffleOrder[position + 1].path,
			'/music/shuffle-insert.mp3',
		);
		// next() from current plays the insertion.
		assert.strictEqual(playlist.next().path, '/music/shuffle-insert.mp3');
		// Everything else kept its pre-insertion order.
		const withoutInsert = playlist.shuffleOrder.filter(
			(track) => track.path !== '/music/shuffle-insert.mp3',
		);
		assert.deepStrictEqual(withoutInsert, orderBefore);
	});

	it('insertNext appends when nothing is playing', () => {
		const playlist = new Playlist();
		playlist.addMultiple(['/music/a.mp3']);

		playlist.insertNext('/music/b.mp3');

		assert.strictEqual(playlist.length, 2);
		assert.strictEqual(playlist.tracks[1].path, '/music/b.mp3');
	});

	it('insertNext ignores tracks already queued and non-audio paths', () => {
		const playlist = makePlaylist(2);
		playlist.select(0);

		playlist.insertNext(playlist.tracks[1].path);
		playlist.insertNext('/music/notes.txt');

		assert.strictEqual(playlist.length, 2);
	});
});

describe('Playlist shuffle', () => {
	it('plays every track once before stopping with repeat off', () => {
		const playlist = makePlaylist(5);
		playlist.toggleShuffle();

		const indices = [playlist.currentIndex];
		for (let i = 1; i < 5; i++) {
			assert.notStrictEqual(playlist.next(), null);
			indices.push(playlist.currentIndex);
		}

		assert.strictEqual(new Set(indices).size, 5);
		assert.strictEqual(playlist.next(), null);
		assert.strictEqual(playlist.currentIndex, indices[4]);
	});

	it('does not repeat the only track with repeat off', () => {
		const playlist = makePlaylist(1);
		playlist.toggleShuffle();

		assert.strictEqual(playlist.next(), null);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('repeats the only track with repeat all', () => {
		const playlist = makePlaylist(1);
		playlist.toggleShuffle();
		playlist.repeat = 'all';

		assert.strictEqual(playlist.next(), playlist.tracks[0]);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('starts a new cycle only with repeat on', () => {
		const playlist = makePlaylist(3);
		playlist.toggleShuffle();
		const firstIndex = playlist.currentIndex;

		playlist.next();
		playlist.next();
		assert.strictEqual(playlist.next(), null);

		playlist.repeat = 'all';
		assert.notStrictEqual(playlist.next(), null);
		assert.strictEqual(playlist.currentIndex, firstIndex);
	});

	it('previous walks back through the shuffled order', () => {
		const playlist = makePlaylist(4);
		playlist.toggleShuffle();
		const firstIndex = playlist.currentIndex;
		playlist.next();

		assert.strictEqual(playlist.previous(), playlist.tracks[firstIndex]);
		assert.strictEqual(playlist.currentIndex, firstIndex);
		assert.strictEqual(playlist.previous(), null);

		playlist.repeat = 'all';
		assert.strictEqual(playlist.previous(), playlist.shuffleOrder[3]);
		assert.strictEqual(playlist.current, playlist.shuffleOrder[3]);
	});

	it('select restarts the cycle from the selected track', () => {
		const playlist = makePlaylist(4);
		playlist.toggleShuffle();
		const selected = playlist.select(2);

		assert.strictEqual(selected, playlist.tracks[2]);
		assert.strictEqual(playlist.shuffleOrder[0], playlist.current);

		const indices = [playlist.currentIndex];
		for (let i = 1; i < 4; i++) {
			playlist.next();
			indices.push(playlist.currentIndex);
		}
		assert.strictEqual(new Set(indices).size, 4);
		assert.strictEqual(playlist.next(), null);
	});

	it('moving a track keeps the shuffle order consistent', () => {
		const playlist = makePlaylist(4);
		playlist.toggleShuffle();

		playlist.move(playlist.currentIndex, 1);

		assert.strictEqual(playlist.shuffleOrder.length, 4);
		assert.strictEqual(new Set(playlist.shuffleOrder).size, 4);
		assert.strictEqual(playlist.shuffleOrder[0], playlist.current);
	});

	it('removing a track keeps the shuffle order consistent', () => {
		const playlist = makePlaylist(4);
		playlist.toggleShuffle();
		playlist.remove(1);

		const indices = [playlist.currentIndex];
		while (playlist.next()) {
			indices.push(playlist.currentIndex);
		}

		assert.strictEqual(indices.length, 3);
		assert.strictEqual(new Set(indices).size, 3);
		assert.ok(indices.every((index) => index >= 0 && index < 3));
	});
});

describe('Playlist session restore (issues/027)', () => {
	it('restores queue, index and flags without playing', () => {
		const playlist = new Playlist();
		let updated = 0;
		playlist.on('updated', () => updated++);

		playlist.restoreSession({
			tracks: [
				{ path: '/a.mp3', name: 'a.mp3' },
				{ path: '/b.mp3', name: 'b.mp3' },
				{ path: '/c.mp3', name: 'c.mp3' },
			],
			currentIndex: 1,
			shuffle: false,
			repeat: 'all',
		});

		assert.strictEqual(playlist.length, 3);
		assert.strictEqual(playlist.currentIndex, 1);
		assert.strictEqual(playlist.shuffle, false);
		assert.strictEqual(playlist.repeat, 'all');
		assert.strictEqual(playlist.shuffleOrder, null);
		assert.strictEqual(updated, 1);
	});

	it('clamps an out-of-range index and rebuilds shuffle order', () => {
		const playlist = new Playlist();

		playlist.restoreSession({
			tracks: [
				{ path: '/a.mp3', name: 'a.mp3' },
				{ path: '/b.mp3', name: 'b.mp3' },
			],
			currentIndex: 9,
			shuffle: true,
			repeat: false,
		});

		assert.strictEqual(playlist.currentIndex, 1);
		assert.strictEqual(playlist.shuffleOrder[0], playlist.current);
		assert.strictEqual(playlist.shuffleOrder.length, 2);
	});
});

describe('Repeat modes (issues/037)', () => {
	it('toggleRepeat cycles off → all → one → off emitting the new mode', () => {
		const playlist = makePlaylist();
		const modes = [];
		playlist.on('repeatToggled', (mode) => modes.push(mode));

		assert.strictEqual(playlist.repeat, 'off');
		assert.strictEqual(playlist.toggleRepeat(), 'all');
		assert.strictEqual(playlist.toggleRepeat(), 'one');
		assert.strictEqual(playlist.toggleRepeat(), 'off');

		assert.deepStrictEqual(modes, ['all', 'one', 'off']);
	});

	it('next(true) under repeat one replays the current track', () => {
		const playlist = makePlaylist(3);
		playlist.select(1);
		playlist.repeat = 'one';
		let changed = null;
		playlist.on('trackChanged', (track) => {
			changed = track;
		});

		const next = playlist.next(true);

		assert.strictEqual(next, playlist.tracks[1]);
		assert.strictEqual(playlist.currentIndex, 1);
		assert.strictEqual(changed, playlist.tracks[1]);
	});

	it('manual next under repeat one moves to the neighbouring track', () => {
		const playlist = makePlaylist(3);
		playlist.select(1);
		playlist.repeat = 'one';

		assert.strictEqual(playlist.next(), playlist.tracks[2]);
		assert.strictEqual(playlist.currentIndex, 2);
	});

	it('manual next at the queue end under repeat one wraps like all', () => {
		const playlist = makePlaylist(3);
		playlist.select(2);
		playlist.repeat = 'one';

		assert.strictEqual(playlist.next(), playlist.tracks[0]);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('previous under repeat one wraps like all', () => {
		const playlist = makePlaylist(3);
		playlist.repeat = 'one';

		assert.strictEqual(playlist.previous(), playlist.tracks[2]);
		assert.strictEqual(playlist.currentIndex, 2);
	});

	it('repeat one with a single track keeps handing it back', () => {
		const playlist = makePlaylist(1);
		playlist.repeat = 'one';

		assert.strictEqual(playlist.next(true), playlist.tracks[0]);
	});

	it('setRepeat applies known modes and ignores unknown/no-op ones', () => {
		const playlist = makePlaylist();
		const modes = [];
		playlist.on('repeatToggled', (mode) => modes.push(mode));

		playlist.setRepeat('one');
		playlist.setRepeat('one');
		playlist.setRepeat('bogus');
		playlist.setRepeat('off');

		assert.strictEqual(playlist.repeat, 'off');
		assert.deepStrictEqual(modes, ['one', 'off']);
	});
});
