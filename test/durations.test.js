import assert from 'node:assert';
import { createDurationService } from '../src/components/durations.js';
import { Playlist } from '../src/components/playlist.js';

// In-memory stand-ins: the service must only ever read/write through the
// two Library methods, so the tests pin that contract, not SQLite.
function fakeLibrary(initial = {}) {
	const store = new Map(Object.entries(initial));
	const learned = [];
	return {
		durationsByPaths(paths) {
			const out = new Map();
			for (const p of paths) {
				if (store.has(p)) out.set(p, store.get(p));
			}
			return out;
		},
		learnDurations(entries) {
			learned.push(...entries);
			for (const entry of entries) store.set(entry.path, entry.seconds);
			return entries.length;
		},
		learned: () => learned,
	};
}

function fakeProbe(durations = {}) {
	let calls = 0;
	const probe = async (filePath) => {
		calls++;
		return durations[filePath] ?? null;
	};
	probe.calls = () => calls;
	return probe;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('duration service (issues/046)', () => {
	it('totals reads the cache only and counts unknowns', () => {
		const playlist = new Playlist();
		playlist.loadTracks([
			{ path: '/m/a.mp3', name: 'a' },
			{ path: '/m/b.mp3', name: 'b' },
		]);
		const service = createDurationService({
			library: fakeLibrary({ '/m/a.mp3': 100 }),
			playlist,
			probe: fakeProbe(),
		});
		assert.deepStrictEqual(service.totals(), {
			total: 100,
			left: 100,
			unknown: 1,
		});
		service.stop();
	});

	it('left walks from the current track and subtracts elapsed', () => {
		const playlist = new Playlist();
		playlist.loadTracks([
			{ path: '/m/a.mp3', name: 'a' },
			{ path: '/m/b.mp3', name: 'b' },
			{ path: '/m/c.mp3', name: 'c' },
		]);
		const service = createDurationService({
			library: fakeLibrary({
				'/m/a.mp3': 100,
				'/m/b.mp3': 200,
				'/m/c.mp3': 300,
			}),
			playlist,
			probe: fakeProbe(),
		});
		playlist.select(1);
		assert.deepStrictEqual(service.totals({ elapsed: 50 }), {
			total: 600,
			left: 450,
			unknown: 0,
		});
		service.stop();
	});

	it('left follows the shuffle order when shuffle is on', () => {
		const playlist = new Playlist();
		playlist.loadTracks([
			{ path: '/m/a.mp3', name: 'a' },
			{ path: '/m/b.mp3', name: 'b' },
			{ path: '/m/c.mp3', name: 'c' },
		]);
		// Deterministic order instead of toggleShuffle's random one: what
		// will actually play next is [c, a, b], current = a.
		playlist.shuffle = true;
		playlist.shuffleOrder = [
			playlist.tracks[2],
			playlist.tracks[0],
			playlist.tracks[1],
		];
		const service = createDurationService({
			library: fakeLibrary({
				'/m/a.mp3': 100,
				'/m/b.mp3': 200,
				'/m/c.mp3': 300,
			}),
			playlist,
			probe: fakeProbe(),
		});
		assert.strictEqual(service.totals().left, 300);
		service.stop();
	});

	it('probes queued files missing durations and learns them', async () => {
		const playlist = new Playlist();
		const library = fakeLibrary();
		const probe = fakeProbe({ '/m/a.mp3': 91 });
		const service = createDurationService({
			library,
			playlist,
			probe,
			debounceMs: 5,
		});
		playlist.loadTracks([
			{ path: '/m/a.mp3', name: 'a' },
			{ path: '/m/b.mp3', name: 'b' },
		]);
		service.refresh();
		await sleep(30);
		assert.deepStrictEqual(library.learned(), [
			{ path: '/m/a.mp3', seconds: 91 },
		]);
		assert.deepStrictEqual(service.totals(), {
			total: 91,
			left: 91,
			unknown: 1,
		});
		service.stop();
	});

	it('does not re-probe failures on the next queue change', async () => {
		const playlist = new Playlist();
		const probe = fakeProbe();
		const service = createDurationService({
			library: fakeLibrary(),
			playlist,
			probe,
			debounceMs: 5,
		});
		playlist.loadTracks([{ path: '/m/a.mp3', name: 'a' }]);
		service.refresh();
		await sleep(30);
		playlist.add('/m/b.mp3');
		await sleep(30);
		// a once on load, b once on add — the second pass re-probes neither.
		assert.strictEqual(probe.calls(), 2);
		service.stop();
	});

	it('stop() cancels the pending pass before any probe', async () => {
		const playlist = new Playlist();
		const probe = fakeProbe({ '/m/a.mp3': 91 });
		const service = createDurationService({
			library: fakeLibrary(),
			playlist,
			probe,
			debounceMs: 5,
		});
		playlist.loadTracks([{ path: '/m/a.mp3', name: 'a' }]);
		service.refresh();
		service.stop();
		await sleep(30);
		assert.strictEqual(probe.calls(), 0);
	});
});
