import { bandAt, gradientBands } from './color.js';
import { emitHalfCells, makeHalfGrid } from './grid.js';
import { bandValues } from './spectrum.js';

// Bars: direct cell ops at whole-cell coords — crisp edges, uniform
// gaps, O(covered cells) per frame. Tops quantize to half rows; the
// vertical gradient quantizes to flat horizontal bands, accent at the
// bottom rising to playing at the top.
export const bars = {
	needsSpectrum: true,
	box: 'bars',
	draw(grid, colors, viz) {
		const { frequencyBins } = viz.data;
		if (!frequencyBins || frequencyBins.length === 0) {
			return;
		}

		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 4 || rows < 2) {
			return;
		}

		// Standard stride: 2-cell bar + 1-cell gap; the cap stretches bars.
		// Distribute cols exactly (Bresenham share, widths ±1): rounding
		// stride×i made gaps 0-3 cells and floor(stride×⅔) flipped to
		// 1-cell bars near the boundary (87-col vs 131-col terminals).
		const fitBars = Math.max(1, Math.floor((cols + 1) / 3));
		const numBars = Math.max(1, Math.min(viz.maxBars || fitBars, fitBars));
		const gaps = numBars - 1;
		const barCells = cols - gaps;
		const maxRows = rows - 1;

		// Half-row heights, not whole rows.
		const halfRows = rows * 2;
		const heights = bandValues(frequencyBins, numBars).map((v) =>
			Math.round(v * maxRows * 2),
		);
		const palette = gradientBands(
			colors.accent,
			colors.playing,
			Math.min(rows, 12),
		);
		// Band k spans half-rows [bandBounds[k][0], bandBounds[k][1]);
		// clip against each bar's top inside the loop.
		const bandBounds = palette.map((_, k) => [
			Math.round(halfRows - ((k + 1) * halfRows) / palette.length),
			Math.round(halfRows - (k * halfRows) / palette.length),
		]);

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
				for (let k = 0; k < palette.length; k++) {
					const yH = Math.max(halfRows - barHeight, bandBounds[k][0]);
					const bottom = bandBounds[k][1];
					if (bottom <= yH) continue;
					for (let y = yH; y < bottom; y++) {
						buf.slots[y * cols + x + b] = bandAt(palette, k);
					}
				}
			}
		}
		emitHalfCells(grid, buf);
	},
};
