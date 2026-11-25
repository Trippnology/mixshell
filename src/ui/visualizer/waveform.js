import { bandAt, gradientBands } from './color.js';
import { emitHalfCells, makeHalfGrid } from './grid.js';
import { bandValues } from './spectrum.js';

// Waveform: contiguous 1-cell columns from the same bandValues as bars,
// growing from the mid cell outward in half-rows; the gradient folds
// (accent at centre, playing at both extremes). No stride/gap or
// maxBars stretch — contiguous columns already fill the width.
export const waveform = {
	needsSpectrum: true,
	box: 'bars',
	draw(grid, colors, viz) {
		const { frequencyBins } = viz.data;
		if (!frequencyBins || frequencyBins.length === 0) {
			return;
		}
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 4 || rows < 3) {
			return;
		}

		const mid = Math.floor(rows / 2);
		// Half-height per side in halves; odd row counts leave a half-cell
		// tip, even counts stop short of the top.
		const amp = rows - mid - 1;
		const halfAmp = amp * 2;

		const values = bandValues(frequencyBins, cols);
		// Mirrored bands over half-height, bounds shared so no gaps.
		const palette = gradientBands(
			colors.accent,
			colors.playing,
			Math.min(amp, 12),
		);
		const bandBounds = palette.map((_, k) => [
			Math.round((k * halfAmp) / palette.length),
			Math.round(((k + 1) * halfAmp) / palette.length),
		]);

		const buf = makeHalfGrid(cols, rows);
		for (let i = 0; i < cols; i++) {
			const half = Math.round(values[i] * halfAmp);
			for (let k = 0; k < palette.length; k++) {
				const d0 = bandBounds[k][0];
				const dTop = Math.min(half, bandBounds[k][1]);
				if (dTop <= d0) continue;
				// Count c mirrors above and below the mid cell.
				for (let c = d0 + 1; c <= dTop; c++) {
					const color = bandAt(palette, k);
					buf.slots[(2 * mid - c + 1) * cols + i] = color;
					buf.slots[(2 * mid + c) * cols + i] = color;
				}
			}
		}
		emitHalfCells(grid, buf);
	},
};
