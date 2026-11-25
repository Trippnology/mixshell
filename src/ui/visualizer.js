// Visualizer: analysis state + renderers. All modes draw on the termdom
// cellgrid context — direct per-cell writes, whole-cell coords (the cube
// composes half-block glyphs — still pure cell ops). The 2d
// bitmap context was removed: every fillRect there rasterizes a
// full-canvas mask (O(bitmap px) per rect — 32 bars at 1440p ≈ 180ms and
// audio starvation). Colors arrive as the theme's CSS values; the
// terminal theme's system names degrade gradients to a single band.

// Log-spaced bin edges for one bar per band. Bin 0 is DC; edges are forced
// strictly increasing so every bar owns at least one distinct bin.
export function bandEdges(numBars, numBins) {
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

// Onset band edges in bin indices: kick bin 1..~160Hz, snare ~1.5-6kHz.
// Bins span 0..Nyquist evenly, so an edge at Hz h is round(n·h/(sr/2)) —
// the same Hz range at every fftSize, and correct at any reported rate.
// Payloads without a sampleRate fall back to the analyzer's 44100 default.
export function onsetBandEdges(binCount, sampleRate) {
	const rate =
		Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 44100;
	const atHz = (hz) => Math.round((binCount * hz) / (rate / 2));
	const kickHi = Math.max(2, Math.min(binCount - 1, atHz(160)));
	const snareLo = Math.max(kickHi + 1, Math.min(binCount - 2, atHz(1500)));
	const snareHi = Math.max(snareLo + 1, Math.min(binCount - 1, atHz(6000)));
	return { kickHi, snareLo, snareHi };
}

export class Visualizer {
	// `now` injectable: tests drive the circles pulse decay
	// (same pattern as the analyzer's clock).
	constructor({ now = () => performance.now() } = {}) {
		this.mode = 'bars'; // vu, bars, waveform, circles, cube, albumart
		this.data = { frequencyBins: [], amplitude: 0 };
		// Render-detail cap from the controller (quality → bar count).
		// 0 = uncapped: fill the width at the standard stride.
		this.maxBars = 0;
		this._now = now;
		// Circles state: per-band onset detector + pulse level. Bands are
		// bin fractions (freq / Nyquist); the analyzer stays mode-agnostic.
		this.cellRatio = 2;
		this._circlesAt = null;
		// Floors scale with the band metric's range: the kick's peak-bin
		// magnitudes run ~25× the snare's band-mean.
		this.circles = {
			kick: this._freshBand(0.18, 0.008, 0.006),
			// Snares are short and snappy — a much faster release than the
			// kick's thump.
			snare: this._freshBand(0.08, 0.0015, 0.001),
		};
		// Cube state: one pulse level fed by both circles bands, the
		// colour of the most recent hit, and two tumbling angles that
		// advance on the analysis clock (draw-FPS independent).
		this.cube = { pulse: 0, color: 'accent', ax: 0, ay: 0 };
	}

	_freshBand(decayTau, noiseFloor, fluxFloor) {
		return {
			pulse: 0,
			level: 0,
			top: 0,
			sustain: 0,
			hitAt: -1e9,
			decayTau,
			noiseFloor,
			fluxFloor,
		};
	}

	setMode(mode) {
		this.mode = mode;
	}

	setMaxBars(n) {
		this.maxBars = n;
	}

	// Cell height/width from the controller (measureCell / cellchange);
	// circles render visually round by trading it for a smaller vertical
	// radius. Defaults to the 2:1 guess until an answer lands.
	setCellRatio(ratio) {
		this.cellRatio = ratio;
	}

	update(data) {
		this.data = data;
		if (this.mode === 'circles' || this.mode === 'cube') {
			const bands = this.updateCircles(
				data.frequencyBins,
				this._now(),
				data.sampleRate,
			);
			if (this.mode === 'cube') {
				this.updateCube(bands);
			}
		}
	}

	/**
	 * Render the current mode onto the cellgrid.
	 * @param {CanvasCellGridContext} grid cols/rows in cells, fillRect in cells
	 * @param {{accent: string, playing: string, muted: string, bg?: string}} colors
	 */
	drawCells(grid, colors) {
		switch (this.mode) {
			case 'bars':
				this.drawBarsCells(grid, colors);
				break;
			case 'waveform':
				this.drawWaveformCells(grid, colors);
				break;
			case 'vu':
				this.drawVUCells(grid, colors);
				break;
			case 'circles':
				this.drawCirclesCells(grid, colors);
				break;
			case 'cube':
				this.drawCubeCells(grid, colors);
				break;
		}
	}

	// --- Circles mode -----------------------------------------------------------

	// Onset detection for the two pulse bands, run per analysis payload.
	// Bands are bin fractions of Nyquist; the Hz range holds at every
	// quality preset because fftSize changes the bin count, not the
	// bin→Hz scale — that depends on the payload carrying its real
	// sampleRate. Kick ≈ 40-160Hz, snare ≈ 1.5-6kHz (bass
	// fundamentals stay out of the kick band, cymbal wash out of the
	// snare band). The kick is tonal — a couple of hot bins — so its
	// metric is the band peak; a snare is broadband, energy spread over
	// ~100 bins each ~25× tinier, so its metric is the band mean.
	// stepBand does the rest: flux-gated, amplitude-locked onsets (the
	// band's "top" gates and scales every hit, so quiet and loud mixes
	// pulse alike), one hit → one pulse via refractory + arming.
	updateCircles(frequencyBins, now, sampleRate) {
		const bins = frequencyBins;
		const n = bins.length;
		const dtSec =
			this._circlesAt == null
				? 0
				: Math.min(0.5, Math.max(0, (now - this._circlesAt) / 1000));
		this._circlesAt = now;

		const bandPeak = (lo, hi) => {
			let peak = 0;
			for (let b = lo; b <= hi; b++) {
				if (bins[b] > peak) peak = bins[b];
			}
			return peak;
		};
		const bandMean = (lo, hi) => {
			let sum = 0;
			for (let b = lo; b <= hi; b++) sum += bins[b];
			return sum / (hi - lo + 1);
		};

		// Kick: bin 1 .. ~160Hz. At least two bins so one silent bin can't
		// blank the band at the smallest fftSize.
		const { kickHi, snareLo, snareHi } = onsetBandEdges(n, sampleRate);

		const kickHit = this.stepBand(
			this.circles.kick,
			n > 0 ? bandPeak(1, kickHi) : 0,
			now,
			dtSec,
		);
		const snareHit = this.stepBand(
			this.circles.snare,
			n > 0 ? bandMean(snareLo, snareHi) : 0,
			now,
			dtSec,
		);
		return { dtSec, kickHit, snareHit };
	}

	stepBand(band, energy, now, dtSec) {
		let hit = false;
		// Positive flux — sustained material rides the level, never gates.
		const flux = Math.max(0, energy - band.level);
		// Lock-in reference: the band's most powerful recent amplitude.
		// Instant attack, τ ≈ 4s decay; gates and strength scale with the
		// pre-attack value (prevTop) — comparing against the in-flight
		// attack would make every rising hit read full strength.
		band.top *= 0.5 ** (dtSec / 4);
		const prevTop = band.top;
		if (energy > band.top) {
			band.top = energy;
		}
		const gate = Math.max(band.fluxFloor, prevTop * 0.2);
		// Armed again once energy dips below the last hit's plateau (or
		// after a hard timeout) — a sustained tone's slow attack can't
		// re-trigger past the refractory window.
		const armed = energy < band.sustain * 0.7 || now - band.hitAt > 400;
		if (
			energy > band.noiseFloor &&
			flux > gate &&
			energy > band.top * 0.3 &&
			armed &&
			now - band.hitAt > 120
		) {
			band.hitAt = now;
			band.sustain = energy;
			// Strength vs the pre-hit top: the strongest recent hit drives
			// the full radius, weaker ones proportionally less.
			band.pulse = Math.max(
				band.pulse,
				Math.min(1, Math.max(0.35, energy / Math.max(prevTop, 1e-6))),
			);
			hit = true;
		}
		// Fast trailing level (τ ≈ 0.06s): sustained tones stop producing
		// flux inside the refractory window, dips between hits survive.
		band.level += (energy - band.level) * (1 - Math.exp(-dtSec / 0.06));
		// Release back toward the center; snare τ shorter than kick.
		band.pulse *= 0.5 ** (dtSec / band.decayTau);
		return hit;
	}

	// --- Cube mode -----------------------------------------------------------

	// One pulse level fed by both circles bands: any hit lifts the cube's
	// scale to the hit's strength, and the most recent hit's band picks
	// the edge colour (kick → accent, snare → playing). Rotation advances
	// on the analysis clock so the tumble never stalls between draws.
	updateCube({ dtSec, kickHit, snareHit }) {
		if (kickHit) {
			this.cube.pulse = Math.max(this.cube.pulse, this.circles.kick.pulse);
			this.cube.color = 'accent';
		}
		if (snareHit) {
			this.cube.pulse = Math.max(this.cube.pulse, this.circles.snare.pulse);
			this.cube.color = 'playing';
		}
		this.cube.pulse *= 0.5 ** (dtSec / 0.3);
		this.cube.ax += 0.9 * dtSec;
		this.cube.ay += 1.3 * dtSec;
	}

	// Two centered rings (kick accent, snare playing), radii from the
	// pulse levels, edge fading to theme bg over ~2 cells in three colour
	// steps (the cellgrid has no alpha). Snare paints last, wins overlap;
	// idle collapses to a tiny base ring. Rings rasterize per half-row
	// through the shared half-grid — the arcs lose the whole-row
	// staircase.
	drawCirclesCells(grid, colors) {
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 5 || rows < 5) {
			return;
		}
		grid.clearRect(0, 0, cols, rows);

		const cx = (cols - 1) / 2;
		const cy = (rows - 1) / 2;
		// Vertical radius = horizontal / cell aspect — round on tall cells;
		// the widest ring spans half the height or width budget.
		const ratio = Math.max(1, this.cellRatio);
		const maxR = Math.floor(Math.min((cols - 1) / 2, ((rows - 1) / 2) * ratio));
		const base = 2;
		const radius = (band) => base + band.pulse * (maxR - base);

		const kickBands = fadeBands(colors.accent, colors.bg);
		const snareBands = fadeBands(colors.playing, colors.bg);
		const buf = makeHalfGrid(cols, rows);
		this.paintRing(buf, radius(this.circles.kick), cx, cy, ratio, kickBands);
		this.paintRing(buf, radius(this.circles.snare), cx, cy, ratio, snareBands);
		emitHalfCells(grid, buf);
	}

	// One ring into the half-grid: per-half distance test (d = 0 center,
	// 1 on the ring), |d - 1| quantized against the fade width into a
	// colour band. O(halves) tests; later writes win overlaps, so the
	// caller paints the kick ring before the snare ring.
	paintRing(buf, r, cx, cy, ratio, fadeColors) {
		const fade = Math.max(0.5, Math.min(2.5, 2 / Math.max(1, r)));
		const ryH = (r / ratio) * 2; // vertical radius in half-rows
		const x0 = Math.max(0, Math.floor(cx - r - 2));
		const x1 = Math.min(buf.cols - 1, Math.ceil(cx + r + 2));
		const y0 = Math.max(0, Math.floor(cy * 2 - ryH - 2));
		const y1 = Math.min(buf.rows * 2 - 1, Math.ceil(cy * 2 + ryH + 2));
		for (let yH = y0; yH <= y1; yH++) {
			const dy = (yH - cy * 2) / ryH;
			for (let x = x0; x <= x1; x++) {
				const dx = (x - cx) / r;
				const d = Math.sqrt(dx * dx + dy * dy);
				const t = 1 - Math.abs(d - 1) / fade;
				if (t > 0) {
					buf.slots[yH * buf.cols + x] =
						fadeColors[
							Math.min(fadeColors.length - 1, Math.floor(t * fadeColors.length))
						];
				}
			}
		}
	}

	// One wireframe cube, tumbling on the analysis-clock angles, its
	// half-edge scaled by the pulse level. Edges take the most recent
	// hit's colour; far edges step halfway toward the theme bg so the
	// wireframe reads as 3-D, and far-to-near write order makes near
	// halves win shared cells. Edges rasterize into a half-row grid
	// (2× vertical resolution via half-block glyphs) and emit per cell.
	drawCubeCells(grid, colors) {
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 5 || rows < 5) {
			return;
		}
		grid.clearRect(0, 0, cols, rows);

		const cx = (cols - 1) / 2;
		const cy = (rows - 1) / 2;
		const ratio = Math.max(1, this.cellRatio);
		// Half-edge budget: the widest projected corner reach is ~1.92
		// half-edges at FOV 4 (perspective magnification peaks with the
		// corner just off-axis, not at the viewer-facing extreme), so a
		// budget of maxR/2 keeps every rotation on-grid.
		const maxHalf = Math.min((cols - 1) / 2, ((rows - 1) / 2) * ratio) / 2;
		const base = Math.max(1.2, maxHalf * 0.25);
		const half = base + this.cube.pulse * (maxHalf - base);

		const sinX = Math.sin(this.cube.ax);
		const cosX = Math.cos(this.cube.ax);
		const sinY = Math.sin(this.cube.ay);
		const cosY = Math.cos(this.cube.ay);
		// FOV > √3 keeps the perspective divide finite at every angle.
		const FOV = 4;

		const pts = [];
		for (const [x, y, z] of CUBE_VERTICES) {
			// Rotate X then Y, then divide toward the viewer.
			const y1 = y * cosX - z * sinX;
			const z1 = y * sinX + z * cosX;
			const x2 = x * cosY + z1 * sinY;
			const z2 = -x * sinY + z1 * cosY;
			const s = (FOV / (FOV - z2)) * half;
			// Same aspect trade as the circles rings: divide the row span
			// by the cell ratio so faces read square on tall cells.
			pts.push({ x: cx + x2 * s, y: cy + (y1 * s) / ratio, z: z2 });
		}

		const edgeColor =
			this.cube.color === 'accent' ? colors.accent : colors.playing;
		// bands[0] is the pure edge colour, bands[1] halfway to the bg;
		// unparseable names collapse to a single flat band.
		const bands = gradientBands(edgeColor, colors.bg, 3);
		const full = bands[0];
		const dim = bands[Math.min(1, bands.length - 1)];

		// Far edges write first: near halves overwrite them in the
		// buffer, so a shared cell can keep a far half beside a near
		// half. Rows double into the half-row grid; the endpoints' z
		// sum orders and shades each edge (the midpoint in disguise —
		// no temp objects).
		const buf = makeHalfGrid(cols, rows);
		const zsum = (e) => pts[e[0]].z + pts[e[1]].z;
		for (const [a, b] of [...CUBE_EDGES].sort((p, q) => zsum(p) - zsum(q))) {
			halfLine(
				buf,
				pts[a].x,
				pts[a].y * 2,
				pts[b].x,
				pts[b].y * 2,
				zsum([a, b]) > 0 ? full : dim,
			);
		}
		emitHalfCells(grid, buf);
	}

	// Normalized bar values (0..1) from frequency bins. Bands are
	// log-spaced (hearing is logarithmic: bar 0 spans a few bins, the last
	// spans hundreds); each bar shows the peak magnitude in its band with
	// dB-style log10 height scaling. Bin 0 is DC and is skipped; the raw
	// geometric edges round to duplicates at the bass end, so edges are
	// forced strictly increasing — every bar owns at least one distinct bin.
	barValues(frequencyBins, numBars) {
		const edges = bandEdges(numBars, frequencyBins.length);
		const maxBin = frequencyBins.length - 1;

		// The multiplier tiers keep a full mix spanning the bar range at
		// different bar counts. Calibrated against real music: per-bin
		// peaks run ~0.02 (energy spread across the spectrum, unlike a pure
		// tone's 0.12), so K=250 at 19 bars reads ~78% — hot enough to look
		// live, with headroom so transient peaks don't pin the top.
		const baseMultiplier = numBars <= 16 ? 500 : numBars <= 32 ? 250 : 125;
		const values = [];
		for (let i = 0; i < numBars; i++) {
			let binValue = 0;
			for (let b = edges[i]; b < edges[i + 1] && b <= maxBin; b++) {
				if (frequencyBins[b] > binValue) binValue = frequencyBins[b];
			}
			const scaled = Math.log10(binValue * baseMultiplier + 1);
			values.push(Math.min(1, scaled));
		}
		return values;
	}

	// Bars on the cellgrid context. Every write is a direct cell op and
	// every coordinate is whole cells, so bars land exactly on the
	// terminal grid — crisp edges, uniform gaps, and O(covered cells) per
	// frame instead of O(bitmap) per rect. Bar tops quantize to half
	// rows through the shared half-grid (half-block glyphs, 2× vertical
	// resolution); the vertical gradient quantizes to horizontal bands
	// (flat colours only on the grid), accent at the bottom rising to
	// playing at the top.
	drawBarsCells(grid, colors) {
		const { frequencyBins } = this.data;
		if (!frequencyBins || frequencyBins.length === 0) {
			return;
		}

		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 4 || rows < 2) {
			return;
		}

		// Fit the width at the standard stride (2-cell bar + 1-cell gap),
		// then apply the render-detail cap. A capped count stretches: the
		// bars grow so they still fill the full width — fewer, wider bars.
		// Placement distributes cols across bars exactly (each bar takes
		// its Bresenham share of the non-gap cells, widths ±1): rounding
		// stride×i per bar instead made gaps vary 0-3 cells, and
		// floor(stride×⅔) flipped to 1-cell bars near the 3-cell stride
		// boundary, so terminals with slightly different cols rendered
		// visibly different widths.
		const fitBars = Math.max(1, Math.floor((cols + 1) / 3));
		const numBars = Math.max(1, Math.min(this.maxBars || fitBars, fitBars));
		const gaps = numBars - 1;
		const barCells = cols - gaps;
		const maxRows = rows - 1;

		// Half-row heights: a bar's top quantizes to a half, not a whole
		// row.
		const halfRows = rows * 2;
		const heights = this.barValues(frequencyBins, numBars).map((v) =>
			Math.round(v * maxRows * 2),
		);
		const bands = gradientBands(
			colors.accent,
			colors.playing,
			Math.min(rows, 12),
		);
		// Band k spans half-rows [bandBounds[k][0], bandBounds[k][1]);
		// clip against each bar's top inside the loop.
		const bandBounds = bands.map((_, k) => [
			Math.round(halfRows - ((k + 1) * halfRows) / bands.length),
			Math.round(halfRows - (k * halfRows) / bands.length),
		]);

		grid.clearRect(0, 0, cols, rows);
		const buf = makeHalfGrid(cols, rows);
		// Width prefix of bars 0..i-1 — the Bresenham share each bar takes
		// of barCells, so widths differ by at most one cell.
		let cellsBefore = 0;
		for (let i = 0; i < numBars; i++) {
			const barHeight = heights[i];
			const cellsThrough = Math.floor(((i + 1) * barCells) / numBars);
			const width = Math.max(1, cellsThrough - cellsBefore);
			const x = cellsBefore + i;
			cellsBefore = cellsThrough;
			if (barHeight <= 0) continue;
			for (let b = 0; b < width; b++) {
				for (let k = 0; k < bands.length; k++) {
					const yH = Math.max(halfRows - barHeight, bandBounds[k][0]);
					const bottom = bandBounds[k][1];
					if (bottom <= yH) continue;
					for (let y = yH; y < bottom; y++) {
						buf.slots[y * cols + x + b] = bands[k];
					}
				}
			}
		}
		emitHalfCells(grid, buf);
	}

	// Mirrored spectrum on the grid, "waveform" mode: contiguous 1-cell
	// columns, low frequencies left → high frequencies right, from the
	// same barValues bands as bars. Each column grows from the mid
	// cell's centre line outward in half-row steps through the shared
	// half-grid, so the bars gradient folds: band 0 (accent, the bars'
	// base colour) caps the mid cell and the playing colour sits at the
	// top and bottom extremes symmetrically. No bars stride/gap and no
	// maxBars cap — the cap exists to stretch gapped bars, while
	// contiguous columns already fill the width.
	drawWaveformCells(grid, colors) {
		grid.clearRect(0, 0, grid.cols, grid.rows);
		const { frequencyBins } = this.data;
		if (!frequencyBins || frequencyBins.length === 0) {
			return;
		}
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 4 || rows < 3) {
			return;
		}

		const mid = Math.floor(rows / 2);
		// Full-scale half-height in halves: a column fills hH halves on
		// each side of the mid cell's centre line and stays in-grid — odd
		// row counts leave a half-cell tip at each edge, even counts stop
		// short of the top.
		const amp = rows - mid - 1;
		const halfAmp = amp * 2;

		const values = this.barValues(frequencyBins, cols);
		// Bands over the half-height, mirrored: band k spans half counts
		// (d0, d1] from the centre line — count 1 is the mid cell's own
		// halves. Bounds share edges, so adjacent bands meet with no
		// gap.
		const bands = gradientBands(
			colors.accent,
			colors.playing,
			Math.min(amp, 12),
		);
		const bandBounds = bands.map((_, k) => [
			Math.round((k * halfAmp) / bands.length),
			Math.round(((k + 1) * halfAmp) / bands.length),
		]);

		const buf = makeHalfGrid(cols, rows);
		for (let i = 0; i < cols; i++) {
			const half = Math.round(values[i] * halfAmp);
			for (let k = 0; k < bands.length; k++) {
				const d0 = bandBounds[k][0];
				const dTop = Math.min(half, bandBounds[k][1]);
				if (dTop <= d0) continue;
				// Count c mirrors: c halves above and below the mid
				// cell's centre line.
				for (let c = d0 + 1; c <= dTop; c++) {
					buf.slots[(2 * mid - c + 1) * cols + i] = bands[k];
					buf.slots[(2 * mid + c) * cols + i] = bands[k];
				}
			}
		}
		emitHalfCells(grid, buf);
	}

	// VU: stereo vertical level meter on a square canvas. Two bars — left
	// then right — each ~half the width, with a dB scale in the centre
	// gap. Levels are the analyzer's per-channel envelopes read raw and
	// absolute (VU-reference gain lives in the analyzer; no auto-gain
	// here — an auto-gained meter reads maxed at every steady volume,
	// since the peak chases the level). Missing channel data falls back
	// to the mono envelope mirrored. Gradient runs playing at the bottom
	// to accent at the top, quantized to bands (flat colours only on the
	// grid).

	// Classic VU tick points, dB relative to meter full scale. The bar
	// is linear in level and the analyzer clamps at its 0 VU reference,
	// so a tick for dB d sits at level 10^(d/20) of the height.
	static DB_TICKS = [
		[0, ' 0'],
		[-3, '-3'],
		[-6, '-6'],
		[-10, '-10'],
		[-20, '-20'],
	];

	drawVUCells(grid, colors) {
		grid.clearRect(0, 0, grid.cols, grid.rows);
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 2 || rows < 1) {
			return;
		}
		// Gap wide enough for the widest label ('-20', 3 cells) plus a
		// margin column on each side.
		const gap = 5;
		const barW = Math.floor((cols - gap) / 2);
		if (barW < 1) {
			return;
		}
		const rightX = barW + gap;

		const { amplitudeL, amplitudeR } = this.data;
		const clamp = (v) => Math.min(1, Math.abs(v || 0));
		const mono = clamp(this.data.amplitude);
		const levels = [
			amplitudeL == null ? mono : clamp(amplitudeL),
			amplitudeR == null ? mono : clamp(amplitudeR),
		];

		// Whole-row fill runs — VU is excluded from the half-block
		// pipeline. The meter is the always-on worst case: a solid,
		// near-full fill across the square canvas every single frame, so
		// per-cell emits (uniform or not) are ~17k cellgrid ops at 4K and
		// starve the audio even when each cell is one fillRect. Row runs
		// are O(rows) wide fills instead of O(cells) single writes; the
		// meter's eye tracks the top edge, which steps per row here.
		const bands = gradientBands(colors.playing, colors.accent, rows);
		for (let i = 0; i < 2; i++) {
			const x = i === 0 ? 0 : rightX;
			const width = i === 0 ? barW : cols - rightX;
			const height = Math.round(levels[i] * rows);
			if (height <= 0) continue;
			for (let y = rows - height; y < rows; y++) {
				// A single-band fallback has no row for the upper runs — reuse
				// its only band instead of assigning undefined to fillStyle.
				grid.fillStyle = bands[Math.min(bands.length - 1, rows - 1 - y)];
				grid.fillRect(x, y, width, 1);
			}
		}

		// dB scale down the centre gap: labels at the same row the bar
		// top reaches that level. Behind the rows >= 10 gate the ticks
		// provably stay on-canvas and distinct (min spacing 1.85 rows),
		// so no bounds or dedupe guards are needed.
		if (rows >= 10) {
			grid.fillStyle = colors.muted;
			for (const [db, label] of Visualizer.DB_TICKS) {
				const y = rows - Math.round(rows * 10 ** (db / 20));
				grid.fillText(label, barW + 1, y);
			}
		}
	}
}

// --- Cube wireframe ---------------------------------------------------------

// Corners of the ±1 cube: 0-3 back face (z = -1), 4-7 front face (z = 1).
const CUBE_VERTICES = [
	[-1, -1, -1],
	[1, -1, -1],
	[1, 1, -1],
	[-1, 1, -1],
	[-1, -1, 1],
	[1, -1, 1],
	[1, 1, 1],
	[-1, 1, 1],
];

// 12 edges: back ring, front ring, and the four connectors.
const CUBE_EDGES = [
	[0, 1],
	[1, 2],
	[2, 3],
	[3, 0],
	[4, 5],
	[5, 6],
	[6, 7],
	[7, 4],
	[0, 4],
	[1, 5],
	[2, 6],
	[3, 7],
];

// --- Half-block cell grid ----------------------------------------------------
// A half-grid is a cols × rows×2 colour-slot buffer, one top and one
// bottom half per cell. Rasterizers (lines today, spectrum column tops
// later) write into it; emitHalfCells turns each cell's half pair into
// the cheapest cellgrid op. Still pure cell ops — the 2d-bitmap ban at
// the top of this file is about the O(bitmap) rasterizer, not glyph
// compositing; the VU dB scale already relies on fillText over cleared
// cells.

function makeHalfGrid(cols, rows) {
	return { cols, rows, slots: new Array(cols * rows * 2).fill(null) };
}

// Bresenham over the half grid: x in cells, y in half-rows. Later calls
// overwrite earlier slots, so callers write far first to let near
// halves win shared cells. The bounds guard keeps rounding artefacts
// off the grid edge.
function halfLine(buf, x0, y0, x1, y1, color) {
	let x = Math.round(x0);
	let y = Math.round(y0);
	const endX = Math.round(x1);
	const endY = Math.round(y1);
	const dx = Math.abs(endX - x);
	const dy = -Math.abs(endY - y);
	const stepX = x < endX ? 1 : -1;
	const stepY = y < endY ? 1 : -1;
	let err = dx + dy;
	for (;;) {
		if (x >= 0 && x < buf.cols && y >= 0 && y < buf.rows * 2) {
			buf.slots[y * buf.cols + x] = color;
		}
		if (x === endX && y === endY) break;
		const e2 = 2 * err;
		if (e2 >= dy) {
			err += dy;
			x += stepX;
		}
		if (e2 <= dx) {
			err += dx;
			y += stepY;
		}
	}
}

// Emit the half grid onto the cellgrid: a fillRect for a uniform cell,
// one block glyph over the cleared cell for a single half ('▀' top /
// '▄' bottom — same cleared-bg reliance as the VU labels), bg fill plus
// '▀' when the halves carry different colours. O(cells) writes.
function emitHalfCells(ctx, buf) {
	for (let y = 0; y < buf.rows; y++) {
		for (let x = 0; x < buf.cols; x++) {
			const top = buf.slots[y * 2 * buf.cols + x];
			const bottom = buf.slots[(y * 2 + 1) * buf.cols + x];
			if (top === null && bottom === null) continue;
			if (top === bottom) {
				ctx.fillStyle = top;
				ctx.fillRect(x, y, 1, 1);
			} else if (top === null || bottom === null) {
				ctx.fillStyle = top === null ? bottom : top;
				ctx.fillText(top === null ? '▄' : '▀', x, y);
			} else {
				ctx.fillStyle = bottom;
				ctx.fillRect(x, y, 1, 1);
				ctx.fillStyle = top;
				ctx.fillText('▀', x, y);
			}
		}
	}
}

// --- Grid gradient helpers ----------------------------------------------------

// Parse the colour forms the computed styles produce: hex and rgb().
// Returns [r, g, b] or null (system colour names from the terminal theme
// can't be interpolated — callers fall back to a single band).
function parseColor(value) {
	const s = String(value).trim().toLowerCase();
	let m = s.match(/^#([0-9a-f]{3})$/);
	if (m) {
		return [0, 1, 2].map((i) => parseInt(m[1][i] + m[1][i], 16));
	}
	m = s.match(/^#([0-9a-f]{6})$/);
	if (m) {
		return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
	}
	m = s.match(
		/^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)(?:\s*[,/]\s*[\d.]+)?\s*\)$/,
	);
	if (m) {
		return [Number(m[1]), Number(m[2]), Number(m[3])];
	}
	return null;
}

function toHex([r, g, b]) {
	const c = (v) => Math.round(v).toString(16).padStart(2, '0');
	return `#${c(r)}${c(g)}${c(b)}`;
}

// K colours from accent (bottom) to playing (top). Falls back to a single
// band when either endpoint is a colour we can't interpolate.
function gradientBands(accent, playing, k) {
	const a = parseColor(accent);
	const b = parseColor(playing);
	if (a === null || b === null) {
		return [a ? toHex(a) : b ? toHex(b) : accent];
	}
	const bands = [];
	for (let i = 0; i < k; i++) {
		const t = k === 1 ? 0 : i / (k - 1);
		bands.push(
			toHex([
				a[0] + (b[0] - a[0]) * t,
				a[1] + (b[1] - a[1]) * t,
				a[2] + (b[2] - a[2]) * t,
			]),
		);
	}
	return bands;
}

// Ring fade: 3 colour steps from the ring colour toward the theme bg;
// gradientBands' single-band fallback covers unparseable names.
function fadeBands(ring, bg) {
	return gradientBands(ring, bg, 3).reverse();
}
