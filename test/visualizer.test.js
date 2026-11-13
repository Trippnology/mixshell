// Synthetic verification of the visualizer pipeline (ported from the
// ephemeral /tmp viz-synth-test, issues/019):
//   1. every bar owns a distinct frequency band — a sine at each band's
//      mid-bin frequency must peak on that bar
//   2. loud full-spectrum passages push bars to ≥ 70% without pinning
//   3. transients reach the analysis in ≤ 2 windows (~46ms)
//   4. decay tracks the music — bars fall within 200ms of a level drop
//   5. amplitude ballistics are asymmetric (release faster than attack),
//      shared by minimal via the analyzer envelope
//   6. the waveform mode mirrors the bars spectrum about the mid row:
//      contiguous columns, low left / high right, base colour at the
//      centre, playing colour at both extremes
//   7. cadence: one emit per fed sub-chunk, buffer bounded
import assert from 'node:assert';
import { Visualizer } from '../src/ui/visualizer.js';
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

// int16 stereo PCM sub-chunk, mono downmixed by the analyzer
function subChunk(signalFn) {
	const buf = Buffer.alloc(SUB_CHUNK_SAMPLES * 4);
	for (let n = 0; n < SUB_CHUNK_SAMPLES; n++) {
		const s = Math.max(-1, Math.min(1, signalFn(n)));
		buf.writeInt16LE(Math.round(s * 32000), n * 4);
		buf.writeInt16LE(Math.round(s * 32000), n * 4 + 2);
	}
	return buf;
}

function freshAnalyzer() {
	const clock = fakeClock();
	const analyzer = new AudioAnalyzer(cfg, { now: clock.now });
	return { analyzer, clock };
}

// Drive the analyzer for `ms` with a signal, return the last analysis
function run(a, signalFn, ms, clock) {
	let last = null;
	const handler = (d) => {
		last = d;
	};
	a.on('analysis', handler);
	const chunks = Math.round(ms / SUB_CHUNK_MS);
	let t = 0;
	for (let c = 0; c < chunks; c++) {
		a.process(subChunk((n) => signalFn(t + n)));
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

// Replicate the barValues edge computation to know each band's bin range
function bandEdges(numBars, numBins) {
	const minBin = 1;
	const maxBin = numBins - 1;
	const binRatio = maxBin / minBin;
	const edges = [minBin];
	for (let i = 1; i <= numBars; i++) {
		const raw = Math.floor(minBin * binRatio ** (i / numBars));
		edges.push(Math.max(raw, edges[i - 1] + 1));
	}
	return edges;
}

// Cellgrid mock recording every fill
function mockGrid(cols, rows) {
	return {
		cols,
		rows,
		fillStyle: '',
		fills: [],
		clearRect() {},
		fillRect(x, y, w, h) {
			this.fills.push({ color: this.fillStyle, x, y, w, h });
		},
	};
}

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
			const touched = new Set(grid.fills.map((f) => f.x));
			assert.strictEqual(touched.size, COLS);
		});

		it('maps low frequencies left, high right', () => {
			const bins = new Array(FFT / 2).fill(0);
			for (let b = 1; b <= 20; b++) bins[b] = 0.1;
			const grid = drawWith(bins);
			const touched = [...new Set(grid.fills.map((f) => f.x))];
			assert(touched.includes(0), 'leftmost column painted');
			assert(
				touched.every((x) => x < COLS - 1),
				`right edge must stay silent (touched up to ${Math.max(...touched)})`,
			);
		});

		it('mirrors full-scale columns about the mid row', () => {
			const grid = drawWith(new Array(FFT / 2).fill(0.1));
			const ys = new Set();
			for (const f of grid.fills) {
				if (f.x !== 0) continue;
				for (let y = f.y; y < f.y + f.h; y++) ys.add(y);
			}
			for (let y = MID - AMP; y <= MID + AMP; y++) {
				assert(ys.has(y), `row ${y} unpainted at full scale`);
			}
			assert(
				grid.fills.every((f) => f.y >= 0 && f.y + f.h <= ROWS),
				'paint outside the grid',
			);
		});

		it('puts the base colour at the centre, extremes at both edges', () => {
			const grid = drawWith(new Array(FFT / 2).fill(0.1));
			const at = (x, y) =>
				grid.fills.find((f) => f.x === x && y >= f.y && y < f.y + f.h)?.color;
			// 10 bands over amp=10: band 0 is pure accent, band 9 pure playing
			assert.strictEqual(at(0, MID), '#f87a52', 'centre row');
			assert.strictEqual(at(0, 0), '#9ece6a', 'top extreme');
			assert.strictEqual(at(0, ROWS - 1), '#9ece6a', 'bottom extreme');
		});

		it('clears without painting on empty bins', () => {
			const grid = drawWith([]);
			assert.strictEqual(grid.fills.length, 0);
		});
	});

	describe('minimal level row', () => {
		it('paints track + level on one mid row', () => {
			const v = new Visualizer();
			v.setMode('minimal');
			v.data = { frequencyBins: [], amplitude: 0.5 };
			const grid = mockGrid(60, 20);
			v.drawMinimalCells(grid, {
				accent: '#f87a52',
				playing: '#9ece6a',
				muted: 'gray',
			});
			assert(
				grid.fills.every((f) => f.y === 10),
				'not on the mid row',
			);
			assert(
				grid.fills.some((f) => f.color === 'gray'),
				'no track',
			);
			const level = grid.fills.filter((f) => f.color !== 'gray');
			const right = Math.max(...level.map((f) => f.x + f.w));
			assert(right <= 59, 'level past track end');
			assert(right > 2, 'level not painted');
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

			assert(grid.fills.length > 0, 'no fills');
			const covered = new Set();
			for (const f of grid.fills) {
				assert(
					Number.isInteger(f.x) && Number.isInteger(f.y),
					'fractional cell',
				);
				assert(f.x >= 0 && f.x + f.w <= cols, 'x out of grid');
				assert(f.y >= 0 && f.y + f.h <= rows, 'y out of grid');
				for (let c = f.x; c < f.x + f.w; c++) covered.add(c);
			}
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
			const colors = new Set(grid.fills.map((f) => f.color));
			assert.strictEqual(colors.size, 1, `${colors.size} bands`);
		});

		// Regression: x = round(i*stride) made inter-bar gaps vary 0-3
		// cells, and floor(stride*⅔) flipped to 1-cell bars just under the
		// 3-cell stride boundary — a 131-col terminal drew 1-cell bars
		// where an 87-col one drew 2-cell bars. Placement now distributes
		// the non-gap cells exactly: 1-cell gaps everywhere, widths ±1.
		function barRuns(grid) {
			const covered = new Set();
			for (const f of grid.fills) {
				for (let c = f.x; c < f.x + f.w; c++) covered.add(c);
			}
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
