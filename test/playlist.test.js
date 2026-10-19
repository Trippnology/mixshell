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

	it('next wraps with repeat on', () => {
		const playlist = makePlaylist();
		playlist.select(1);
		playlist.repeat = true;

		assert.strictEqual(playlist.next(), playlist.tracks[0]);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('previous returns null at the first track with repeat off', () => {
		const playlist = makePlaylist();

		assert.strictEqual(playlist.previous(), null);
		assert.strictEqual(playlist.currentIndex, 0);
	});

	it('previous wraps with repeat on', () => {
		const playlist = makePlaylist();
		playlist.repeat = true;

		assert.strictEqual(playlist.previous(), playlist.tracks[1]);
		assert.strictEqual(playlist.currentIndex, 1);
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

	it('repeats the only track with repeat on', () => {
		const playlist = makePlaylist(1);
		playlist.toggleShuffle();
		playlist.repeat = true;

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

		playlist.repeat = true;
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

		playlist.repeat = true;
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

		playlist.moveDown(playlist.currentIndex);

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
