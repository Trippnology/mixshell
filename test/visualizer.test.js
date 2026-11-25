// Synthetic verification of the visualizer pipeline (ported from the
// ephemeral /tmp viz-synth-test, issues/019):
//   1. every bar owns a distinct frequency band — a sine at each band's
//      mid-bin frequency must peak on that bar
//   2. loud full-spectrum passages push bars to ≥ 70% without pinning
//   3. transients reach the analysis in ≤ 2 windows (~46ms)
//   4. decay tracks the music — bars fall within 200ms of a level drop
//   5. amplitude ballistics are asymmetric (release faster than attack),
//      shared by VU via the analyzer envelope
//   6. the waveform mode mirrors the bars spectrum about the mid row:
//      contiguous columns, low left / high right, base colour at the
//      centre, playing colour at both extremes
//   7. cadence: one emit per fed sub-chunk, buffer bounded
//   8. VU: two ~half-width vertical bars, per-channel envelopes, playing
//      at the bottom / accent at the top
//   9. cube: one pulse + last-hit colour off the shared circles bands;
//      edges rasterize on a half-row grid (2× vertical resolution) and
//      emit as fills + half-block glyphs
import assert from 'node:assert';
import { VIZ_MODES } from '../src/ui/constants.js';
import { MODES, Visualizer } from '../src/ui/visualizer/index.js';
import { onsetBandEdges } from '../src/ui/visualizer/onset.js';
import { bandEdges } from '../src/ui/visualizer/spectrum.js';
import { AudioAnalyzer } from '../src/utils/audioAnalyzer.js';

const SR = 44100;
const FFT = 1024;
const HZ_PER_BIN = SR / FFT;
const NUM_BARS = 19; // 56-col box, 3 cells per bar
const SUB_CHUNK_SAMPLES = 1024; // 23.2ms of audio per fed chunk
const SUB_CHUNK_MS = (SUB_CHUNK_SAMPLES / SR) * 1000;

const cfg = {
	get: (k) => ({ visualizerQuality: 'medium', visualizerSmoothing: 0.3 })[k],
};

// Controllable clock: ballistics are wall-time normalized, so tests
// advance simulated playback time per chunk.
function fakeClock() {
	let t = 1_000_000;
	return {
		now: () => t,
		advance: (ms) => {
			t += ms;
		},
	};
}

// int16 stereo PCM sub-chunk, mono downmixed by the analyzer.
// rightFn defaults to the left signal — leftFn is called once per frame
// (stateful signal closures like the LCG noise must not be re-invoked);
// pass a separate signal to drive the analyzer's per-channel (VU) envelopes.
function subChunk(leftFn, rightFn) {
	const buf = Buffer.alloc(SUB_CHUNK_SAMPLES * 4);
	for (let n = 0; n < SUB_CHUNK_SAMPLES; n++) {
		const l = Math.max(-1, Math.min(1, leftFn(n)));
		const r = rightFn ? Math.max(-1, Math.min(1, rightFn(n))) : l;
		buf.writeInt16LE(Math.round(l * 32000), n * 4);
		buf.writeInt16LE(Math.round(r * 32000), n * 4 + 2);
	}
	return buf;
}

function freshAnalyzer() {
	const clock = fakeClock();
	const analyzer = new AudioAnalyzer(cfg, { now: clock.now });
	return { analyzer, clock };
}

// Drive the analyzer for `ms` with a signal, return the last analysis.
// Optional rightFn drives the right channel independently (VU tests).
function run(a, signalFn, ms, clock, rightFn) {
	let last = null;
	const handler = (d) => {
		last = d;
	};
	a.on('analysis', handler);
	const chunks = Math.round(ms / SUB_CHUNK_MS);
	let t = 0;
	for (let c = 0; c < chunks; c++) {
		a.process(
			subChunk((n) => signalFn(t + n), rightFn && ((n) => rightFn(t + n))),
		);
		t += SUB_CHUNK_SAMPLES;
		clock.advance(SUB_CHUNK_MS);
	}
	a.off('analysis', handler);
	return last;
}

// Deterministic white noise in [-amp, amp] (LCG; reproducible spectra)
function noise(amp) {
	let seed = 123456789;
	return () => {
		seed = (1103515245 * seed + 12345) % 2147483648;
		return amp * ((seed / 2147483648) * 2 - 1);
	};
}

// Cellgrid mock recording every fill and fillText
function mockGrid(cols, rows) {
	return {
		cols,
		rows,
		fillStyle: '',
		fills: [],
		texts: [],
		clearRect() {},
		fillRect(x, y, w, h) {
			this.fills.push({ color: this.fillStyle, x, y, w, h });
		},
		fillText(text, x, y) {
			this.texts.push({ text, x, y, color: this.fillStyle });
		},
	};
}

// Cell-level coverage across both output forms: fills tile cells,
// half-block glyphs sit on single cells. Later ops overwrite earlier
// ones (texts last), like the real grid composites.
function coverage(grid) {
	const cells = new Map();
	for (const f of grid.fills) {
		for (let x = f.x; x < f.x + f.w; x++) {
			for (let y = f.y; y < f.y + f.h; y++) {
				cells.set(`${x},${y}`, f.color);
			}
		}
	}
	for (const t of grid.texts) {
		cells.set(`${t.x},${t.y}`, t.color);
	}
	return cells;
}

// Every cell the mode covered, keyed to x/y pairs
function coverageXY(grid) {
	return [...coverage(grid).keys()].map((k) => k.split(',').map(Number));
}

// A half-block glyph cell (dB ticks are texts too)
const isGlyph = (t) => t.text === '▀' || t.text === '▄';

// Fills tile whole cells, glyphs sit on single cells — both in-grid
function assertInBounds(grid) {
	for (const f of grid.fills) {
		assert(f.x >= 0 && f.x + f.w <= grid.cols, 'x out of grid');
		assert(f.y >= 0 && f.y + f.h <= grid.rows, 'y out of grid');
	}
	for (const t of grid.texts) {
		assert(t.x >= 0 && t.x < grid.cols, 'glyph x out of grid');
		assert(t.y >= 0 && t.y < grid.rows, 'glyph y out of grid');
	}
}

describe('mode registry', () => {
	it('covers every VIZ_MODES entry except albumart', () => {
		for (const mode of VIZ_MODES) {
			if (mode === 'albumart') continue;
			assert.ok(MODES[mode], `missing mode module: ${mode}`);
		}
	});

	it('has no mode module outside VIZ_MODES', () => {
		for (const mode of Object.keys(MODES)) {
			assert.ok(VIZ_MODES.includes(mode), `unregistered mode: ${mode}`);
		}
	});
});

describe('visualizer pipeline', () => {
	const viz = new Visualizer();

	describe('band distinctness', () => {
		const edges = bandEdges(NUM_BARS, FFT / 2);
		const widths = [];
		for (let i = 0; i < NUM_BARS; i++) widths.push(edges[i + 1] - edges[i]);

		it('gives every band at least one distinct bin', () => {
			assert(
				widths.every((w) => w >= 1),
				widths.join(','),
			);
		});

		it('peaks a sine on its own band', function () {
			this.timeout(20000);
			let failures = 0;
			for (let bar = 0; bar < NUM_BARS; bar++) {
				const midBin = (edges[bar] + edges[bar + 1] - 1) / 2;
				const freq = midBin * HZ_PER_BIN;
				const { analyzer, clock } = freshAnalyzer();
				const last = run(
					analyzer,
					(n) => 0.5 * Math.sin((2 * Math.PI * freq * n) / SR),
					700,
					clock,
				);
				const values = viz.barValues(last.frequencyBins, NUM_BARS);
				const max = Math.max(...values);
				// A pure on-bin tone leaks into adjacent bars through the Hann
				// main lobe; the band's own bar must still read as a peak.
				if (values[bar] < max * 0.95) failures++;
			}
			assert.strictEqual(failures, 0, `${failures} bands off-peak`);
		});
	});

	describe('sample rate and onset band edges', () => {
		it('reports the engine sample rate in the analysis payload', () => {
			const { analyzer, clock } = freshAnalyzer();
			const last = run(analyzer, () => 0, SUB_CHUNK_MS * 2, clock);
			assert.strictEqual(last.sampleRate, SR);
		});

		it('maps kick to ~160Hz and snare to 1.5-6kHz at any rate', () => {
			for (const rate of [44100, 48000]) {
				const { kickHi, snareLo, snareHi } = onsetBandEdges(FFT / 2, rate);
				const perBin = rate / FFT;
				const hz = (bin) => bin * perBin;
				const label = `${rate}Hz`;
				assert(
					Math.abs(hz(kickHi) - 160) <= perBin,
					`${label}: kick top ${hz(kickHi).toFixed(1)}Hz`,
				);
				assert(
					Math.abs(hz(snareLo) - 1500) <= perBin,
					`${label}: snare bottom ${hz(snareLo).toFixed(1)}Hz`,
				);
				assert(
					Math.abs(hz(snareHi) - 6000) <= perBin,
					`${label}: snare top ${hz(snareHi).toFixed(1)}Hz`,
				);
			}
		});

		it('falls back to 44100 when the payload has no sample rate', () => {
			assert.deepStrictEqual(
				onsetBandEdges(FFT / 2),
				onsetBandEdges(FFT / 2, 44100),
			);
		});
	});

	describe('loud full-spectrum response', () => {
		it('pushes bars to ≥ 70% without pinning', () => {
			const { analyzer, clock } = freshAnalyzer();
			const last = run(analyzer, noise(1.0), 700, clock);
			const values = viz.barValues(last.frequencyBins, NUM_BARS);
			const max = Math.max(...values);
			const pinned = values.filter((v) => v >= 0.999).length;
			assert(
				max >= 0.7,
				`loudest bar ${max.toFixed(2)} below 0.70 on full-spectrum noise`,
			);
			assert(
				pinned <= NUM_BARS / 4,
				`${pinned}/${NUM_BARS} bars pinned at 100%`,
			);
		});
	});

	describe('transient response', () => {
		it('lifts a bar to ≥ 50% within two windows (~46ms)', () => {
			const { analyzer, clock } = freshAnalyzer();
			run(analyzer, () => 0, SUB_CHUNK_MS * 10, clock);
			const last = run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / SR),
				SUB_CHUNK_MS * 2,
				clock,
			);
			const values = viz.barValues(last.frequencyBins, NUM_BARS);
			assert(
				Math.max(...values) >= 0.5,
				`peak bar ${Math.max(...values).toFixed(2)} after 46ms`,
			);
		});

		it('analyzes windows assembled from sub-window chunks (carry)', () => {
			// Regression (issues/034 freeze): the remainder carry must
			// accumulate across process() calls even when a call completes
			// no window — at high quality a 2048-byte chunk is a quarter
			// window, and dropping the carry silenced the FFT path
			// entirely.
			const high = new Map([
				['visualizerQuality', 'high'],
				['visualizerSmoothing', 0.9],
			]);
			let t = 1e6;
			const analyzer = new AudioAnalyzer(
				{ get: (k) => high.get(k) },
				{ now: () => t },
			);
			analyzer.setFormat({ float: false, sampleRate: SR });
			const sine = (n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / SR);
			// 512-sample chunks (2048B), a quarter of the 2048-sample
			// window — 12 chunks = 3 windows' worth of material.
			for (let c = 0; c < 12; c++) {
				t += 11.6;
				const buf = Buffer.alloc(2048);
				for (let i = 0; i < 512; i++) {
					const s = Math.round(sine(c * 512 + i) * 32767);
					buf.writeInt16LE(s, i * 4);
					buf.writeInt16LE(s, i * 4 + 2);
				}
				analyzer.process(buf);
			}
			const peak = Math.max(...analyzer.smoothedBins);
			assert(
				peak > 0.05,
				`no window ever analyzed from sub-window chunks: peak bin ${peak.toFixed(4)}`,
			);
		});
	});

	describe('decay', () => {
		it('settles on a quiet passage within 200ms', () => {
			const { analyzer, clock } = freshAnalyzer();
			const plateau = run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / SR),
				700,
				clock,
			);
			const values = viz.barValues(plateau.frequencyBins, NUM_BARS);
			const peakBar = values.indexOf(Math.max(...values));
			// -20dB under log scaling lands at its own plateau, not near zero;
			// measure convergence to the new level.
			const { analyzer: q, clock: qClock } = freshAnalyzer();
			const quietSettled = run(
				q,
				(n) => 0.05 * Math.sin((2 * Math.PI * 440 * n) / SR),
				700,
				qClock,
			);
			const quietTarget = viz.barValues(quietSettled.frequencyBins, NUM_BARS)[
				peakBar
			];

			const quiet = (n) => 0.05 * Math.sin((2 * Math.PI * 440 * n) / SR);
			let steps = 0;
			let last;
			while (steps < 40) {
				last = run(analyzer, quiet, SUB_CHUNK_MS * 4, clock);
				steps += 4;
				if (
					viz.barValues(last.frequencyBins, NUM_BARS)[peakBar] <=
					quietTarget * 1.1
				) {
					break;
				}
			}
			assert(
				steps * SUB_CHUNK_MS < 200,
				`quiet decay took ${steps * SUB_CHUNK_MS}ms`,
			);
		});

		it('falls below 10% of plateau within 200ms on silence', () => {
			const { analyzer, clock } = freshAnalyzer();
			const plateau = run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / SR),
				700,
				clock,
			);
			const values = viz.barValues(plateau.frequencyBins, NUM_BARS);
			const peakBar = values.indexOf(Math.max(...values));
			const plateauPeak = values[peakBar];

			let steps = 0;
			let last;
			while (steps < 40) {
				last = run(analyzer, () => 0, SUB_CHUNK_MS * 4, clock);
				steps += 4;
				if (
					viz.barValues(last.frequencyBins, NUM_BARS)[peakBar] <
					plateauPeak * 0.1
				) {
					break;
				}
			}
			assert(
				steps * SUB_CHUNK_MS < 200,
				`silence decay took ${steps * SUB_CHUNK_MS}ms`,
			);
		});
	});

	describe('amplitude ballistics', () => {
		it('releases faster than it attacks', () => {
			const { analyzer, clock } = freshAnalyzer();
			// One loud step from silence: attack covers 2× smoothing of the gap
			const rise = run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / SR),
				SUB_CHUNK_MS,
				clock,
			);
			// Settle loud, then one quiet step: release covers 3× smoothing
			const settled = run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / SR),
				700,
				clock,
			);
			const fall = run(
				analyzer,
				(n) => 0.05 * Math.sin((2 * Math.PI * 440 * n) / SR),
				SUB_CHUNK_MS,
				clock,
			);
			const riseGap = rise.amplitude / Math.max(1e-6, settled.amplitude);
			// Release progress toward the quiet level, attack progress toward
			// the loud level (both levels clamp through rms × 15)
			const quietLevel = Math.min(1, (0.05 / Math.SQRT2) * 15);
			const fallGap =
				(settled.amplitude - fall.amplitude) /
				Math.max(1e-6, settled.amplitude - quietLevel);
			assert(
				fallGap > riseGap * 1.5,
				`release gap ${fallGap.toFixed(2)} not faster than attack ${riseGap.toFixed(2)}`,
			);
		});

		it('carries independent per-channel envelopes (VU)', () => {
			const { analyzer, clock } = freshAnalyzer();
			// Hard left: loud on L, silent on R. The mono envelope (sum) and
			// the L envelope land close; R decays to nothing.
			const last = run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 440 * n) / SR),
				700,
				clock,
				() => 0,
			);
			assert(last, 'no analysis payload');
			assert(last.amplitudeL > 0.5, `L envelope too low: ${last.amplitudeL}`);
			assert(
				last.amplitudeR < 0.01,
				`R envelope not silent: ${last.amplitudeR}`,
			);
			// Mono envelope (channel average) clamps high on the loud side
			assert(
				last.amplitude >= 0.9,
				`mono envelope collapsed: ${last.amplitude}`,
			);
		});
	});

	describe('waveform mirrored spectrum', () => {
		const COLS = 40;
		const ROWS = 21; // odd: exact centre row
		const MID = 10;
		const AMP = ROWS - MID - 1;

		function drawWith(bins) {
			const v = new Visualizer();
			v.setMode('waveform');
			v.data = { frequencyBins: bins, amplitude: 0 };
			const grid = mockGrid(COLS, ROWS);
			v.drawWaveformCells(grid, {
				accent: '#f87a52',
				playing: '#9ece6a',
			});
			return grid;
		}

		it('paints contiguous full-width columns', () => {
			// 0.1 bins are full-scale: log10(0.1 * 125 + 1) > 1
			const grid = drawWith(new Array(FFT / 2).fill(0.1));
			const touched = new Set(coverageXY(grid).map(([x]) => x));
			assert.strictEqual(touched.size, COLS);
		});

		it('maps low frequencies left, high right', () => {
			const bins = new Array(FFT / 2).fill(0);
			for (let b = 1; b <= 20; b++) bins[b] = 0.1;
			const grid = drawWith(bins);
			const touched = [...new Set(coverageXY(grid).map(([x]) => x))];
			assert(touched.includes(0), 'leftmost column painted');
			assert(
				touched.every((x) => x < COLS - 1),
				`right edge must stay silent (touched up to ${Math.max(...touched)})`,
			);
		});

		it('mirrors full-scale columns about the mid row', () => {
			const grid = drawWith(new Array(FFT / 2).fill(0.1));
			const ys = new Set(
				coverageXY(grid)
					.filter(([x]) => x === 0)
					.map(([, y]) => y),
			);
			for (let y = MID - AMP; y <= MID + AMP; y++) {
				assert(ys.has(y), `row ${y} unpainted at full scale`);
			}
			assertInBounds(grid);
		});

		it('puts the base colour at the centre, extremes at both edges', () => {
			const grid = drawWith(new Array(FFT / 2).fill(0.1));
			const cells = coverage(grid);
			const at = (x, y) => cells.get(`${x},${y}`);
			// 10 bands over 20 halves: band 0 is pure accent at the
			// centre, band 9 pure playing at the extremes
			assert.strictEqual(at(0, MID), '#f87a52', 'centre row');
			assert.strictEqual(at(0, 0), '#9ece6a', 'top extreme');
			assert.strictEqual(at(0, ROWS - 1), '#9ece6a', 'bottom extreme');
		});

		it('clears without painting on empty bins', () => {
			const grid = drawWith([]);
			assert.strictEqual(grid.fills.length, 0);
			assert.strictEqual(grid.texts.length, 0);
		});
	});

	describe('VU stereo meter', () => {
		const COLS = 20;
		const ROWS = 20;
		const GAP = 5;
		const BAR_W = Math.floor((COLS - GAP) / 2);

		function vuWith(dataUpdates, cols = COLS, rows = ROWS) {
			const v = new Visualizer();
			v.setMode('vu');
			for (const d of dataUpdates) v.update(d);
			const grid = mockGrid(cols, rows);
			v.drawVUCells(grid, {
				accent: '#f87a52',
				playing: '#9ece6a',
			});
			return grid;
		}

		it('keeps bars off the centre gap', () => {
			const grid = vuWith([
				{ frequencyBins: [], amplitude: 0.6, amplitudeL: 0.6, amplitudeR: 0.6 },
			]);
			// dB ticks live in the gap by design — only bar cells count:
			// fills plus half-block glyphs.
			const xs = [
				...grid.fills.flatMap((f) =>
					Array.from({ length: f.w }, (_, i) => f.x + i),
				),
				...grid.texts.filter(isGlyph).map((t) => t.x),
			];
			assert(xs.length > 0, 'no output');
			for (const x of xs) {
				assert(
					x + 1 <= BAR_W || x >= BAR_W + GAP,
					'cell crosses the centre gap',
				);
			}
			// Bars stay ~half width each side of the gap
			const left = xs.some((x) => x < BAR_W);
			const right = xs.some((x) => x >= BAR_W + GAP);
			assert(left && right, 'a bar is missing');
		});

		it('anchors levels to the bottom, per-channel heights differ', () => {
			const grid = vuWith([
				{ frequencyBins: [], amplitude: 0.9, amplitudeL: 0.9, amplitudeR: 0.9 },
				{ frequencyBins: [], amplitude: 0.5, amplitudeL: 0.5, amplitudeR: 0.2 },
			]);
			const cells = coverage(grid);
			assert(cells.size > 0, 'no level cells');
			const side = (lo, hi) =>
				[...cells.keys()]
					.map((k) => k.split(',').map(Number))
					.filter(([x]) => x >= lo && x <= hi);
			const left = side(0, BAR_W - 1);
			const right = side(BAR_W + GAP, COLS - 1);
			for (const stack of [left, right]) {
				assert(stack.length > 0, 'a bar is missing');
				// The stack reaches the bottom row, and every covered
				// column runs contiguously to it — no gaps.
				assert(
					stack.some(([, y]) => y === ROWS - 1),
					'stack does not reach the bottom row',
				);
				const topByCol = new Map();
				for (const [x, y] of stack) {
					topByCol.set(x, Math.min(topByCol.get(x) ?? ROWS, y));
				}
				for (const [x, topY] of topByCol) {
					for (let y = topY; y < ROWS; y++) {
						assert(cells.has(`${x},${y}`), `gap in column ${x}`);
					}
				}
			}
			const leftTop = Math.min(...left.map(([, y]) => y));
			const rightTop = Math.min(...right.map(([, y]) => y));
			assert(leftTop < rightTop, 'left bar should be taller (top row lower)');
		});

		it('full-scale bar reads playing at the bottom, accent at the top', () => {
			const grid = vuWith([
				{ frequencyBins: [], amplitude: 1, amplitudeL: 1, amplitudeR: 1 },
			]);
			// Whole-row runs either way — every row is one wide fill:
			// playing at the bottom row, accent at the top.
			assert(
				grid.fills.some(
					(f) =>
						f.x === 0 &&
						f.y === ROWS - 1 &&
						f.w === BAR_W &&
						f.h === 1 &&
						f.color === '#9ece6a',
				),
				'bottom band not playing colour',
			);
			assert(
				grid.fills.some(
					(f) =>
						f.x === 0 &&
						f.y === 0 &&
						f.w === BAR_W &&
						f.h === 1 &&
						f.color === '#f87a52',
				),
				'top band not accent colour',
			);
		});

		it('degrades to a single band on system colour names', () => {
			const v = new Visualizer();
			v.setMode('vu');
			v.update({
				frequencyBins: [],
				amplitude: 1,
				amplitudeL: 1,
				amplitudeR: 1,
			});
			const grid = mockGrid(COLS, ROWS);
			v.drawVUCells(grid, {
				accent: 'LinkText',
				playing: 'CanvasText',
				muted: 'GrayText',
			});
			const fills = grid.fills.map((f) => f.color);
			assert(fills.length > 0, 'no output');
			assert(!fills.includes(undefined), 'fillStyle assigned undefined');
			assert.deepStrictEqual(
				new Set(fills),
				new Set(['CanvasText']),
				'bar rows did not all use the fallback band',
			);
		});

		it('stays off the half-block pipeline (whole-row fill runs)', () => {
			// The meter is the always-on full-coverage worst case —
			// per-cell emits (half-grid or otherwise) starved the audio at
			// 4K. Locked: every bar fill spans its bar's width, and no
			// half-block glyphs are emitted (the dB labels are texts too).
			const grid = vuWith([
				{
					frequencyBins: [],
					amplitude: 0.275,
					amplitudeL: 0.275,
					amplitudeR: 0.275,
				},
			]);
			assert(grid.fills.length > 0, 'no output');
			assert(
				grid.fills.every((f) => f.w === BAR_W || f.w === COLS - (BAR_W + GAP)),
				'bar fill is not a whole-row run',
			);
			assert(!grid.texts.some(isGlyph), 'VU must not emit half-block glyphs');
		});

		it('mono payload mirrors on both bars', () => {
			const grid = vuWith([
				{ frequencyBins: [], amplitude: 0.5 },
				{ frequencyBins: [], amplitude: 0.25 },
			]);
			const topFor = (lo, hi) =>
				Math.min(
					...coverageXY(grid)
						.filter(([x]) => x >= lo && x <= hi)
						.map(([, y]) => y),
				);
			assert.strictEqual(
				topFor(0, BAR_W - 1),
				topFor(BAR_W + GAP, COLS - 1),
				'bars differ on mono payload',
			);
		});

		it('draws the dB scale in the centre gap', () => {
			const grid = vuWith([{ frequencyBins: [], amplitude: 0 }]);
			const labels = grid.texts.map((t) => t.text);
			// ' 0' is padding, not a typo: the space lines the digit up
			// under the 2-char negative ticks in the gap
			for (const want of [' 0', '-3', '-6', '-10', '-20']) {
				assert(labels.includes(want), `missing tick ${want}`);
			}
			for (const t of grid.texts) {
				assert(
					t.x >= BAR_W + 1 && t.x + t.text.length <= BAR_W + GAP,
					`label "${t.text}" outside the gap`,
				);
				assert(t.y >= 0 && t.y < ROWS, 'label off canvas');
			}
			const ys = grid.texts.map((t) => t.y);
			assert.strictEqual(new Set(ys).size, ys.length, 'labels collide');
			// 0 dB sits at the top row, -20 dB near the bottom
			const at = (label) => grid.texts.find((t) => t.text === label).y;
			assert.strictEqual(at(' 0'), 0, '0 dB not at full scale');
			assert(at('-20') > at('-10'), 'scale not descending');
		});

		it('skips the dB scale on short canvases', () => {
			const grid = vuWith([{ frequencyBins: [], amplitude: 0.5 }], 20, 8);
			// Half-block glyphs are texts too — only tick labels count
			const ticks = grid.texts.filter((t) => !isGlyph(t));
			assert.strictEqual(ticks.length, 0, 'labels on short canvas');
		});
	});

	describe('cellgrid bars', () => {
		it('paints whole cells, edge to edge, capped by maxBars', () => {
			const v = new Visualizer();
			v.setMaxBars(32);
			v.data = { frequencyBins: new Array(512).fill(0.1) };
			const cols = 284;
			const rows = 67;
			const grid = mockGrid(cols, rows);
			v.drawBarsCells(grid, { accent: '#f87a52', playing: '#9ece6a' });

			assert(grid.fills.length + grid.texts.length > 0, 'no output');
			for (const f of grid.fills) {
				assert(
					Number.isInteger(f.x) && Number.isInteger(f.y),
					'fractional cell',
				);
			}
			assertInBounds(grid);
			const covered = new Set(coverageXY(grid).map(([x]) => x));
			const xs = [...covered].sort((a, b) => a - b);
			assert.strictEqual(xs[0], 0, 'left margin');
			assert.strictEqual(xs.at(-1), cols - 1, 'right margin');
			// 32 capped bars over 284 cols: covered columns must cluster into
			// ~32 runs (bars), not one solid block
			let runs = 1;
			for (let i = 1; i < xs.length; i++) {
				if (xs[i] !== xs[i - 1] + 1) runs++;
			}
			assert(runs >= 30 && runs <= 32, `${runs} bar runs`);
		});

		it('degrades to a single band on system colour names', () => {
			const v = new Visualizer();
			v.setMaxBars(16);
			v.data = { frequencyBins: new Array(512).fill(0.1) };
			const grid = mockGrid(60, 20);
			v.drawBarsCells(grid, { accent: 'LinkText', playing: 'CanvasText' });
			const colors = new Set(coverage(grid).values());
			assert.strictEqual(colors.size, 1, `${colors.size} bands`);
		});

		it('quantizes bar tops to half rows', () => {
			const v = new Visualizer();
			// 0.012 bins → log10(0.012·500 + 1) ≈ 0.85: mid-height bars
			// whose half-row height lands off the whole-row grid
			v.data = { frequencyBins: new Array(512).fill(0.012) };
			const grid = mockGrid(40, 20);
			v.drawBarsCells(grid, { accent: '#f87a52', playing: '#9ece6a' });
			assert(grid.fills.length > 0, 'no fills');
			assert(grid.texts.length > 0, 'no half-row glyph at the bar tops');
			for (const t of grid.texts) {
				assert(isGlyph(t), `unexpected glyph "${t.text}"`);
			}
		});

		// Regression: x = round(i*stride) made inter-bar gaps vary 0-3
		// cells, and floor(stride*⅔) flipped to 1-cell bars just under the
		// 3-cell stride boundary — a 131-col terminal drew 1-cell bars
		// where an 87-col one drew 2-cell bars. Placement now distributes
		// the non-gap cells exactly: 1-cell gaps everywhere, widths ±1.
		function barRuns(grid) {
			const covered = new Set(coverageXY(grid).map(([x]) => x));
			const xs = [...covered].sort((a, b) => a - b);
			const runs = [];
			let start = xs[0];
			for (let i = 1; i <= xs.length; i++) {
				if (xs[i] !== xs[i - 1] + 1) {
					runs.push({ start, end: xs[i - 1] });
					start = xs[i];
				}
			}
			return runs;
		}

		it('spaces bars evenly: 1-cell gaps, widths within one cell', () => {
			for (const [cols, maxBars] of [
				[131, 0],
				[87, 0],
				[284, 32],
				[40, 0],
				[61, 20],
			]) {
				const v = new Visualizer();
				v.setMaxBars(maxBars);
				v.data = { frequencyBins: new Array(512).fill(0.1) };
				const grid = mockGrid(cols, 30);
				v.drawBarsCells(grid, { accent: '#f87a52', playing: '#9ece6a' });
				const runs = barRuns(grid);
				const label = `cols=${cols} maxBars=${maxBars}`;
				assert(runs.length >= 2, `${label}: ${runs.length} bars`);
				assert.strictEqual(runs[0].start, 0, `${label}: left margin`);
				assert.strictEqual(runs.at(-1).end, cols - 1, `${label}: right margin`);
				const widths = runs.map((r) => r.end - r.start + 1);
				assert(
					Math.max(...widths) - Math.min(...widths) <= 1,
					`${label}: widths ${widths.join(',')}`,
				);
				for (let i = 1; i < runs.length; i++) {
					const gap = runs[i].start - runs[i - 1].end - 1;
					assert.strictEqual(gap, 1, `${label}: gap ${gap} before bar ${i}`);
				}
			}
		});

		it('keeps bar width consistent across terminal widths', () => {
			// The konsole/kitty pair from the bug report: 87 cols drew
			// 2-cell bars, 131 cols drew 1-cell bars.
			const widths = (cols) => {
				const v = new Visualizer();
				v.data = { frequencyBins: new Array(512).fill(0.1) };
				const grid = mockGrid(cols, 30);
				v.drawBarsCells(grid, { accent: '#f87a52', playing: '#9ece6a' });
				return barRuns(grid).map((r) => r.end - r.start + 1);
			};
			assert.strictEqual(Math.min(...widths(131)), 2, 'wide cols');
			assert.strictEqual(Math.min(...widths(87)), 2, 'narrow cols');
		});

		it('renders uniform bar widths at the 3n-1 cols the pane fits', () => {
			// fitVizBox sizes the wrapper to cols = 3n-1 (2-cell bar + 1-cell
			// gap stride); drawBarsCells must divide those cols into
			// identical bars — the contract that makes the box sized to the
			// bars, not the bars to the box.
			for (const cap of [16, 32, 64, 0]) {
				for (const fit of [10, 29, 44, 64]) {
					// What the pane fits: numBars = min(cap, stride-fit), cols
					// built around that count.
					const n = Math.min(cap || fit, fit);
					const v = new Visualizer();
					v.setMaxBars(cap);
					v.data = { frequencyBins: new Array(512).fill(0.1) };
					const grid = mockGrid(3 * n - 1, 30);
					v.drawBarsCells(grid, {
						accent: '#f87a52',
						playing: '#9ece6a',
					});
					const runs = barRuns(grid);
					const widths = runs.map((r) => r.end - r.start + 1);
					assert.strictEqual(
						new Set(widths).size,
						1,
						`cap=${cap} fit=${fit}: widths ${widths.join(',')}`,
					);
					assert.strictEqual(
						widths.length,
						n,
						`cap=${cap} fit=${fit}: ${widths.length} bars`,
					);
				}
			}
		});
	});

	describe('circles mode', () => {
		// Full pipeline: analyzer (same harness as above) → visualizer with
		// a shared controllable clock, mode circles.
		function circlesHarness() {
			const { analyzer, clock } = freshAnalyzer();
			const viz = new Visualizer({ now: clock.now });
			viz.setMode('circles');
			analyzer.on('analysis', (d) => viz.update(d));
			return { analyzer, viz, clock };
		}

		function pulse(viz) {
			return {
				kick: viz.circles.kick.pulse,
				snare: viz.circles.snare.pulse,
			};
		}

		// Raw magnitudes (smoothing Off = the shipped default): burst
		// tests need transients shorter than a smoothing attack τ.
		function rawHarness() {
			const { viz, clock } = circlesHarness();
			const analyzer = new AudioAnalyzer(
				{
					get: (k) =>
						({ visualizerQuality: 'medium', visualizerSmoothing: 1 })[k],
				},
				{ now: clock.now },
			);
			analyzer.on('analysis', (d) => viz.update(d));
			return { analyzer, viz, clock };
		}

		it('fires kick on a bass hit, not snare', () => {
			const { analyzer, viz, clock } = circlesHarness();
			run(analyzer, () => 0, 200, clock); // settle baseline on silence
			const kick = (n) => 0.5 * Math.sin((2 * Math.PI * 80 * n) / SR);
			run(analyzer, kick, SUB_CHUNK_MS * 3, clock);
			const p = pulse(viz);
			assert(p.kick > 0.3, `kick pulse ${p.kick.toFixed(3)} not fired`);
			assert(p.snare < 0.05, `snare pulse ${p.snare.toFixed(3)} leaked`);
		});

		it('fires snare on a mid/high hit, not kick', () => {
			const { analyzer, viz, clock } = circlesHarness();
			run(analyzer, () => 0, 200, clock);
			const snare = (n) => 0.5 * Math.sin((2 * Math.PI * 4400 * n) / SR);
			run(analyzer, snare, SUB_CHUNK_MS * 3, clock);
			const p = pulse(viz);
			assert(p.snare > 0.3, `snare pulse ${p.snare.toFixed(3)} not fired`);
			assert(p.kick < 0.05, `kick pulse ${p.kick.toFixed(3)} leaked`);
		});

		it('fires on broadband snare noise over a mix (regression)', () => {
			// Real snares are broadband: per-bin magnitudes in the snare
			// band run ~25× below a kick's tonal peak, so the snare band
			// aggregates with a mean and carries floors scaled to that
			// range — a noise-burst snare over bass must trigger per hit,
			// not sink under floors tuned for the kick metric.
			const { analyzer, viz, clock } = rawHarness();
			let lseed = 123456789;
			const noise = () => {
				lseed = (1103515245 * lseed + 12345) % 2147483648;
				return 0.5 * ((lseed / 2147483648) * 2 - 1);
			};
			// Continuous 90Hz bass; snare noise burst 150ms every 500ms.
			const mix = (t) => (n) => {
				const ms = ((t + n) / SR) * 1000;
				const snare = (ms + 250) % 500 < 150 ? noise() : 0;
				return 0.15 * Math.sin((2 * Math.PI * 90 * (t + n)) / SR) + snare;
			};
			let s = 0;
			const rises = [];
			analyzer.on('analysis', () => {
				const p = viz.circles.snare.pulse;
				if (p > s + 0.05) rises.push(p);
				s = p;
			});
			let t = 0;
			for (let i = 0; i < Math.round(2000 / SUB_CHUNK_MS); i++) {
				analyzer.process(subChunk(mix(t)));
				t += SUB_CHUNK_SAMPLES;
				clock.advance(SUB_CHUNK_MS);
			}
			assert(
				rises.length >= 3,
				`only ${rises.length} snare rises over 2s of 4 hits`,
			);
			assert(
				viz.circles.kick.pulse < 0.2,
				`kick false-fired on snare noise: ${viz.circles.kick.pulse.toFixed(3)}`,
			);
		});

		it('decays the pulse back toward the center', () => {
			const { analyzer, viz, clock } = circlesHarness();
			run(analyzer, () => 0, 200, clock);
			run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 80 * n) / SR),
				SUB_CHUNK_MS * 3,
				clock,
			);
			const fired = viz.circles.kick.pulse;
			run(analyzer, () => 0, 500, clock);
			const settled = viz.circles.kick.pulse;
			assert(
				settled < fired * 0.2,
				`pulse ${settled.toFixed(3)} did not decay from ${fired.toFixed(3)}`,
			);
		});

		it('waits out the refractory window between hits', () => {
			const { analyzer, viz, clock } = circlesHarness();
			run(analyzer, () => 0, 200, clock);
			const kick = (n) => 0.5 * Math.sin((2 * Math.PI * 80 * n) / SR);
			run(analyzer, kick, SUB_CHUNK_MS * 3, clock);
			const afterFirst = viz.circles.kick.hitAt;
			// Continuous bass: the flux level catches up inside the
			// refractory window and sustained energy never re-triggers.
			run(analyzer, kick, 200, clock);
			assert.strictEqual(viz.circles.kick.hitAt, afterFirst, 're-triggered');
		});

		it('kicks through a sustained bass floor (hip-hop/EDM)', () => {
			const { analyzer, viz, clock } = rawHarness();
			run(analyzer, () => 0, 200, clock);
			// Continuous 60Hz bass with a harder 110Hz kick landing every
			// 200ms (50ms burst) — the flux gate must fire per kick, not
			// on the floor.
			const PERIOD = Math.round(SR * 0.2);
			const BURST = Math.round(SR * 0.05);
			const kick = (t) => (n) =>
				0.15 * Math.sin((2 * Math.PI * 60 * (t + n)) / SR) +
				((t + n) % PERIOD < BURST
					? 0.5 * Math.sin((2 * Math.PI * 110 * (t + n)) / SR)
					: 0);
			let t = 0;
			const rises = [];
			let prev = 0;
			analyzer.on('analysis', () => {
				const p = viz.circles.kick.pulse;
				if (p > prev + 0.05) rises.push(p);
				prev = p;
			});
			for (let i = 0; i < Math.round(1000 / SUB_CHUNK_MS); i++) {
				analyzer.process(subChunk(kick(t)));
				t += SUB_CHUNK_SAMPLES;
				clock.advance(SUB_CHUNK_MS);
			}
			assert(
				rises.length >= 3,
				`only ${rises.length} kick rises over 1s of periodic hits`,
			);
		});

		it('locks onto the band amplitude across quiet and loud mixes', () => {
			const { analyzer, viz, clock } = circlesHarness();
			run(analyzer, () => 0, 300, clock);
			// Peak-pulse snapshot: the pulse is already decaying by the end
			// of a run, so read the max seen while it played.
			const track = (fn) => {
				let max = 0;
				const h = () => {
					max = Math.max(max, viz.circles.kick.pulse);
				};
				analyzer.on('analysis', h);
				run(analyzer, fn, SUB_CHUNK_MS * 3, clock);
				analyzer.off('analysis', h);
				return max;
			};
			// Loud hit: full-strength pulse.
			const loudPulse = track(
				(n) => 0.6 * Math.sin((2 * Math.PI * 80 * n) / SR),
			);
			assert(loudPulse > 0.9, `loud hit pulse ${loudPulse.toFixed(2)}`);
			// A quieter hit later must still fire (same genre-level within
			// the gate) at proportionally lower strength.
			run(analyzer, () => 0, 300, clock);
			const quietPulse = track(
				(n) => 0.25 * Math.sin((2 * Math.PI * 80 * n) / SR),
			);
			assert(
				quietPulse > 0.3 && quietPulse < loudPulse * 0.8,
				`quiet hit strength ${quietPulse.toFixed(2)} not scaled`,
			);
		});

		// Render: mock grid, pulses set directly (detection covered above).
		function drawCircles(pulses, cols = 61, rows = 31, colors) {
			const v = new Visualizer();
			v.setMode('circles');
			v.circles.kick.pulse = pulses.kick;
			v.circles.snare.pulse = pulses.snare;
			const grid = mockGrid(cols, rows);
			v.drawCirclesCells(
				grid,
				colors || {
					accent: '#f87a52',
					playing: '#9ece6a',
					bg: '#101010',
				},
			);
			return grid;
		}

		it('paints in-bounds cells, centered', () => {
			const grid = drawCircles({ kick: 1, snare: 0.5 });
			assert(grid.fills.length > 0, 'no fills');
			for (const f of grid.fills) {
				assert(f.x >= 0 && f.x + f.w <= grid.cols, 'x out of grid');
				assert(f.y >= 0 && f.y + f.h <= grid.rows, 'y out of grid');
			}
			const xs = grid.fills.flatMap((f) => [f.x, f.x + f.w - 1]);
			const midX = (Math.min(...xs) + Math.max(...xs)) / 2;
			assert(
				Math.abs(midX - (grid.cols - 1) / 2) <= 2,
				`ring center x ${midX} off ${(grid.cols - 1) / 2}`,
			);
		});

		it('stays in-bounds at a non-default cell ratio', () => {
			for (const ratio of [1, 3]) {
				const v = new Visualizer();
				v.setMode('circles');
				v.setCellRatio(ratio);
				v.circles.kick.pulse = 1;
				v.circles.snare.pulse = 1;
				const grid = mockGrid(61, 31);
				v.drawCirclesCells(grid, {
					accent: '#f87a52',
					playing: '#9ece6a',
					bg: '#101010',
				});
				assert(grid.fills.length > 0, `no output at ratio ${ratio}`);
				assertInBounds(grid);
			}
		});

		it('snare ring paints on top of kick (full overlap)', () => {
			// Equal pulses → equal radii → the snare ring covers the kick
			// ring exactly; after compositing, no cell may keep kick colour.
			const grid = drawCircles({ kick: 0.8, snare: 0.8 });
			const cells = [...coverage(grid).values()];
			assert(cells.includes('#9ece6a'), 'no snare ring painted');
			assert(!cells.includes('#f87a52'), 'kick ring visible under snare');
		});

		it('kick ring visible when snare silent', () => {
			const grid = drawCircles({ kick: 0.8, snare: 0 });
			assert(
				[...coverage(grid).values()].includes('#f87a52'),
				'no kick ring painted',
			);
		});

		it('idles at a tiny base ring, never empty', () => {
			const grid = drawCircles({ kick: 0, snare: 0 });
			assert(grid.fills.length > 0, 'idle draw empty');
			const covered = grid.fills.reduce((n, f) => n + f.w * f.h, 0);
			assert(covered < 60, `idle dot too big: ${covered} cells`);
		});

		it('degrades to flat ring colours on system colour names', () => {
			const grid = drawCircles({ kick: 0.8, snare: 0.3 }, 61, 31, {
				accent: 'LinkText',
				playing: 'CanvasText',
				bg: 'Canvas',
			});
			const colors = new Set(grid.fills.map((f) => f.color));
			assert(colors.has('LinkText'), 'kick ring lost on fallback');
			assert(colors.has('CanvasText'), 'snare ring lost on fallback');
			assert.strictEqual(colors.size, 2, `${colors.size} colours leaked`);
		});
	});

	describe('cube mode', () => {
		// Same harness as circles: analyzer → visualizer on a shared
		// controllable clock, but the visualizer runs the cube mode —
		// the onset bands (stepBand) are shared machinery, already
		// covered by the circles block.
		function cubeHarness() {
			const { analyzer, clock } = freshAnalyzer();
			const viz = new Visualizer({ now: clock.now });
			viz.setMode('cube');
			analyzer.on('analysis', (d) => viz.update(d));
			return { analyzer, viz, clock };
		}

		it('pulses and takes the accent colour on a kick hit', () => {
			const { analyzer, viz, clock } = cubeHarness();
			run(analyzer, () => 0, 200, clock); // settle baseline on silence
			run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 80 * n) / SR),
				SUB_CHUNK_MS * 3,
				clock,
			);
			assert(
				viz.cube.pulse > 0.3,
				`cube pulse ${viz.cube.pulse.toFixed(3)} not fired`,
			);
			assert.strictEqual(viz.cube.color, 'accent');
		});

		it('pulses and takes the playing colour on a snare hit', () => {
			const { analyzer, viz, clock } = cubeHarness();
			run(analyzer, () => 0, 200, clock);
			run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 4400 * n) / SR),
				SUB_CHUNK_MS * 3,
				clock,
			);
			assert(
				viz.cube.pulse > 0.3,
				`cube pulse ${viz.cube.pulse.toFixed(3)} not fired`,
			);
			assert.strictEqual(viz.cube.color, 'playing');
		});

		it('recolors to the most recent hit', () => {
			const { analyzer, viz, clock } = cubeHarness();
			run(analyzer, () => 0, 200, clock);
			const kick = (n) => 0.5 * Math.sin((2 * Math.PI * 80 * n) / SR);
			const snare = (n) => 0.5 * Math.sin((2 * Math.PI * 4400 * n) / SR);
			run(analyzer, kick, SUB_CHUNK_MS * 3, clock);
			assert.strictEqual(viz.cube.color, 'accent');
			run(analyzer, () => 0, 150, clock); // let the kick's refractory pass
			run(analyzer, snare, SUB_CHUNK_MS * 3, clock);
			assert.strictEqual(viz.cube.color, 'playing');
			run(analyzer, () => 0, 150, clock);
			run(analyzer, kick, SUB_CHUNK_MS * 3, clock);
			assert.strictEqual(viz.cube.color, 'accent');
		});

		it('decays the pulse between hits', () => {
			const { analyzer, viz, clock } = cubeHarness();
			run(analyzer, () => 0, 200, clock);
			run(
				analyzer,
				(n) => 0.5 * Math.sin((2 * Math.PI * 80 * n) / SR),
				SUB_CHUNK_MS * 3,
				clock,
			);
			const fired = viz.cube.pulse;
			assert(fired > 0.3, `cube pulse ${fired.toFixed(3)} never fired`);
			run(analyzer, () => 0, 1000, clock);
			assert(
				viz.cube.pulse < fired * 0.2,
				`pulse ${viz.cube.pulse.toFixed(3)} did not decay from ${fired.toFixed(3)}`,
			);
		});

		it('tumbles on the analysis clock, not the draw loop', () => {
			const { analyzer, viz, clock } = cubeHarness();
			run(analyzer, () => 0, 200, clock);
			const { ax, ay } = viz.cube;
			run(analyzer, () => 0, 400, clock);
			assert(viz.cube.ax > ax + 0.3, 'X angle did not advance');
			assert(viz.cube.ay > ay + 0.4, 'Y angle did not advance');
		});

		// Coverage from fills and half-block glyphs alike: the cube
		// rasterizes into a half-row grid and emits per cell — the
		// shared coverage() helper already unions both forms.
		function drawCube(pulse, color, opts = {}) {
			const v = new Visualizer();
			v.setMode('cube');
			v.cube.pulse = pulse;
			v.cube.color = color;
			if (opts.ax != null) v.cube.ax = opts.ax;
			if (opts.ay != null) v.cube.ay = opts.ay;
			const grid = mockGrid(opts.cols ?? 61, opts.rows ?? 31);
			v.drawCubeCells(
				grid,
				opts.colors || {
					accent: '#f87a52',
					playing: '#9ece6a',
					bg: '#101010',
				},
			);
			return grid;
		}

		it('paints in-bounds cells, centered', () => {
			const grid = drawCube(0.8, 'accent');
			assert(grid.fills.length + grid.texts.length > 0, 'no output');
			assertInBounds(grid);
			const keys = [...coverage(grid).keys()].map((k) =>
				k.split(',').map(Number),
			);
			const midX =
				(Math.min(...keys.map((k) => k[0])) +
					Math.max(...keys.map((k) => k[0]))) /
				2;
			assert(
				Math.abs(midX - (grid.cols - 1) / 2) <= 2,
				`cube center x ${midX} off ${(grid.cols - 1) / 2}`,
			);
			const midY =
				(Math.min(...keys.map((k) => k[1])) +
					Math.max(...keys.map((k) => k[1]))) /
				2;
			assert(
				Math.abs(midY - (grid.rows - 1) / 2) <= 2,
				`cube center y ${midY} off ${(grid.rows - 1) / 2}`,
			);
		});

		it('stays in-bounds while tumbling at full pulse', () => {
			for (const [ax, ay] of [
				[0.6, 0.9],
				[2.1, 3.9],
				[5.0, 0.3],
			]) {
				const grid = drawCube(1, 'playing', { ax, ay });
				assert(
					grid.fills.length + grid.texts.length > 0,
					`no output at ax=${ax}`,
				);
				assertInBounds(grid);
			}
		});

		it('stays in-bounds at a non-default cell ratio', () => {
			for (const ratio of [1, 3]) {
				const v = new Visualizer();
				v.setMode('cube');
				v.setCellRatio(ratio);
				v.cube.pulse = 1;
				const grid = mockGrid(61, 31);
				v.drawCubeCells(grid, {
					accent: '#f87a52',
					playing: '#9ece6a',
					bg: '#101010',
				});
				assert(
					grid.fills.length + grid.texts.length > 0,
					`no output at ratio ${ratio}`,
				);
				assertInBounds(grid);
			}
		});

		it('uses half-block glyphs for 2× vertical resolution', () => {
			const grid = drawCube(0.8, 'accent');
			assert(grid.texts.length > 0, 'no glyph cells at rotation 0');
			for (const t of grid.texts) {
				assert(isGlyph(t), `unexpected glyph "${t.text}"`);
			}
		});

		it('colours near edges with the last hit, far edges dimmer', () => {
			const grid = drawCube(0.8, 'accent');
			// Near face: pure accent. Far face: halfway to bg #101010.
			// Glyph cells sit on cleared cells — no bg rects in the set.
			assert.deepStrictEqual(
				new Set(coverage(grid).values()),
				new Set(['#f87a52', '#844531']),
			);
		});

		it('renders the playing colour after a snare hit', () => {
			const grid = drawCube(0.8, 'playing');
			assert.deepStrictEqual(
				new Set(coverage(grid).values()),
				new Set(['#9ece6a', '#576f3d']),
			);
		});

		it('idles as a small cube, never empty', () => {
			const grid = drawCube(0, 'accent');
			assert(coverage(grid).size > 0, 'idle draw empty');
		});

		it('degrades to a flat edge colour on system colour names', () => {
			const grid = drawCube(0.8, 'accent', {
				colors: {
					accent: 'LinkText',
					playing: 'CanvasText',
					bg: 'Canvas',
				},
			});
			const colors = new Set(coverage(grid).values());
			assert.strictEqual(colors.size, 1, `${colors.size} colours leaked`);
			assert(colors.has('LinkText'), 'accent lost on fallback');
		});

		it('draws nothing below the 5-cell minimum', () => {
			const grid = drawCube(0.8, 'accent', { cols: 4, rows: 4 });
			assert.strictEqual(grid.fills.length, 0);
			assert.strictEqual(grid.texts.length, 0);
		});
	});

	describe('drawCells dispatch', () => {
		const colors = {
			accent: '#f87a52',
			playing: '#9ece6a',
			muted: '#545c6f',
			bg: '#101010',
		};
		const loudBins = Array.from({ length: FFT / 2 }, () => 0.5);

		for (const mode of ['bars', 'waveform', 'vu', 'circles', 'cube']) {
			it(`paints through ${mode}`, () => {
				const v = new Visualizer();
				v.setMode(mode);
				v.data = {
					frequencyBins: loudBins,
					amplitude: 0.8,
					amplitudeL: 0.8,
					amplitudeR: 0.6,
				};
				v.circles.kick.pulse = 0.8;
				v.circles.snare.pulse = 0.4;
				v.cube.pulse = 0.8;
				const grid = mockGrid(61, 31);
				v.drawCells(grid, colors);
				assert(
					grid.fills.length + grid.texts.length > 0,
					`${mode} painted nothing`,
				);
				assertInBounds(grid);
			});
		}

		it('paints nothing for albumart or an unknown mode', () => {
			const v = new Visualizer();
			for (const mode of ['albumart', 'nonsense']) {
				v.setMode(mode);
				const grid = mockGrid(61, 31);
				v.drawCells(grid, colors);
				assert.strictEqual(
					grid.fills.length + grid.texts.length,
					0,
					`${mode} painted cells`,
				);
				assert.doesNotThrow(() => v.update({ frequencyBins: [] }));
			}
		});
	});

	describe('cadence', () => {
		it('emits once per sub-chunk with a bounded buffer', () => {
			const { analyzer } = freshAnalyzer();
			let emits = 0;
			analyzer.on('analysis', () => emits++);
			for (let i = 0; i < 43; i++) {
				analyzer.process(
					subChunk(
						(n) => 0.4 * Math.sin((2 * Math.PI * 440 * (i * 1024 + n)) / SR),
					),
				);
			}
			assert.strictEqual(emits, 43);
			assert(analyzer.buffer.length < FFT, `buffer ${analyzer.buffer.length}`);
		});
	});
});
