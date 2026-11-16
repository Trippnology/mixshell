import { DBG } from '../utils/debug.js';
import { probeDuration } from '../utils/durationProbe.js';

// Playlist duration totals (issues/046). Two halves:
//
// - totals() is a synchronous read: durations come from the library DB
//   cache only (path-keyed; scanned tracks carry theirs from the tag
//   parse, everything else is filled in below). Never touches a file.
// - The background pass probes exactly the tracks currently queued —
//   nothing else, no library walk. It rides the playlist 'updated'
//   event (add/replaceAll/loadTracks all emit it), so a file is probed
//   when it lands in the queue and never again (learned values persist
//   in the cache; one-shot failures are remembered for the session so
//   a broken file is not re-probed on every queue edit).
//
// Learned durations are written through Library.learnDurations, whose
// single 'updated' per batch is what refreshes the header — this
// service adds no UI event of its own.

// Debounce so addMultiple / folder `a` Add all bursts probe once.
const DEBOUNCE_MS = 300;
const CONCURRENCY = 3;

export function createDurationService({
	library,
	playlist,
	probe = probeDuration,
	debounceMs = DEBOUNCE_MS,
}) {
	// Paths that came back without a usable duration this session —
	// never re-probed (the header counts them as "unknown").
	const failed = new Set();
	let timer = null;
	let draining = false;
	let rerun = false;
	let stopped = false;

	// Queue changed: fill the header's duration gaps. Debounced; a pass
	// still running reruns once at the end instead of interleaving.
	function refresh() {
		if (stopped) return;
		if (draining) {
			rerun = true;
			return;
		}
		if (timer) clearTimeout(timer);
		timer = setTimeout(run, debounceMs);
		timer.unref?.();
	}

	async function run() {
		timer = null;
		draining = true;
		try {
			do {
				rerun = false;
				await pass();
			} while (rerun && !stopped);
		} finally {
			draining = false;
		}
	}

	async function pass() {
		const paths = playlist.tracks.map((track) => track.path);
		if (paths.length === 0) return;
		const known = library.durationsByPaths(paths);
		const todo = [
			...new Set(paths.filter((p) => !known.has(p) && !failed.has(p))),
		];
		if (todo.length === 0) return;
		DBG(`duration probe: ${todo.length} queued file(s) unknown`);

		const found = [];
		let next = 0;
		const worker = async () => {
			while (next < todo.length && !stopped) {
				const filePath = todo[next++];
				let seconds = null;
				try {
					seconds = await probe(filePath);
				} catch (error) {
					DBG(`duration probe error: ${filePath}: ${error?.message ?? error}`);
				}
				if (stopped) return;
				if (seconds > 0) {
					found.push({ path: filePath, seconds });
				} else {
					failed.add(filePath);
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker),
		);
		if (stopped || found.length === 0) return;
		library.learnDurations(found);
	}

	function onUpdated() {
		refresh();
	}
	playlist.on('updated', onUpdated);

	// Aggregate for the playlist header (issues/046). Order follows what
	// will actually play next — the shuffle order when shuffle is on —
	// and `left` walks that order from the current track to the end of
	// the pass, minus the elapsed part of the playing track. Unknown
	// durations contribute nothing and are counted, not guessed.
	function totals({ elapsed = 0 } = {}) {
		const order =
			playlist.shuffle && playlist.shuffleOrder?.length
				? playlist.shuffleOrder
				: playlist.tracks;
		const durations = library.durationsByPaths(
			order.map((track) => track.path),
		);
		let total = 0;
		let unknown = 0;
		for (const track of order) {
			const seconds = durations.get(track.path);
			if (seconds > 0) total += seconds;
			else unknown++;
		}
		const position = playlist.current ? order.indexOf(playlist.current) : -1;
		let left = total;
		if (position >= 0) {
			left = 0;
			for (let i = position; i < order.length; i++) {
				const seconds = durations.get(order[i].path);
				if (seconds > 0) left += seconds;
			}
		}
		return {
			total,
			left: Math.max(0, left - Math.max(0, elapsed)),
			unknown,
		};
	}

	function stop() {
		stopped = true;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		playlist.off('updated', onUpdated);
	}

	return { refresh, totals, stop };
}
