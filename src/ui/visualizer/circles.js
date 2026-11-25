import { bandAt, fadeBands } from './color.js';
import { emitHalfCells, makeHalfGrid } from './grid.js';
import { updateCircles } from './onset.js';

// One ring into the half-grid: per-half distance test (d = 0 center,
// 1 on the ring), |d - 1| quantized against the fade width into a
// colour band. O(halves) tests; later writes win overlaps, so the
// caller paints the kick ring before the snare ring.
function paintRing(buf, r, cx, cy, ratio, fadeColors) {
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
				buf.slots[yH * buf.cols + x] = bandAt(
					fadeColors,
					Math.floor(t * fadeColors.length),
				);
			}
		}
	}
}

export const circles = {
	needsSpectrum: true,
	box: 'square',
	update(data, viz, now) {
		return updateCircles(viz, data.frequencyBins, now, data.sampleRate);
	},
	// Two rings (kick accent, snare playing), radii from pulse levels,
	// fading to bg over ~2 cells in three steps (no cellgrid alpha).
	// Snare paints last and wins overlap; arcs rasterize per half-row.
	draw(grid, colors, viz) {
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 5 || rows < 5) {
			return;
		}

		const cx = (cols - 1) / 2;
		const cy = (rows - 1) / 2;
		// Vertical radius = horizontal / cell aspect — round on tall cells;
		// the widest ring spans half the height or width budget.
		const ratio = Math.max(1, viz.cellRatio);
		const maxR = Math.floor(Math.min((cols - 1) / 2, ((rows - 1) / 2) * ratio));
		const base = 2;
		const radius = (band) => base + band.pulse * (maxR - base);

		const kickBands = fadeBands(colors.accent, colors.bg);
		const snareBands = fadeBands(colors.playing, colors.bg);
		const buf = makeHalfGrid(cols, rows);
		paintRing(buf, radius(viz.circles.kick), cx, cy, ratio, kickBands);
		paintRing(buf, radius(viz.circles.snare), cx, cy, ratio, snareBands);
		emitHalfCells(grid, buf);
	},
};
