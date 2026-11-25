import { bandAt, gradientBands } from './color.js';

// VU: two ~half-width stereo bars + dB scale on a square canvas.
// Analyzer envelopes are read raw/absolute (VU gain ×5 lives there;
// auto-gain would max out at every steady volume); missing channels
// mirror mono. Gradient: playing at bottom, accent at top.

// Classic VU tick points, dB relative to meter full scale. The bar
// is linear in level and the analyzer clamps at its 0 VU reference,
// so a tick for dB d sits at level 10^(d/20) of the height.
export const DB_TICKS = [
	[0, ' 0'],
	[-3, '-3'],
	[-6, '-6'],
	[-10, '-10'],
	[-20, '-20'],
];

export const vu = {
	needsSpectrum: false,
	box: 'square',
	draw(grid, colors, viz) {
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 2 || rows < 1) {
			return;
		}
		// Gap wide enough for the widest dB label plus a margin column on
		// each side (DB_TICKS' '-20' is 3 cells → gap 5).
		const gap = Math.max(...DB_TICKS.map(([, label]) => label.length)) + 2;
		const barW = Math.floor((cols - gap) / 2);
		if (barW < 1) {
			return;
		}
		const rightX = barW + gap;

		const { amplitudeL, amplitudeR } = viz.data;
		const clamp = (v) => Math.min(1, Math.abs(v || 0));
		const mono = clamp(viz.data.amplitude);
		const levels = [
			amplitudeL == null ? mono : clamp(amplitudeL),
			amplitudeR == null ? mono : clamp(amplitudeR),
		];

		// Whole-row runs: VU stays off the half-block pipeline. The
		// always-on near-full fill is ~17k cell writes/frame at 4K and
		// starves audio even as plain fillRects; O(rows) wide fills avoid
		// that. The eye tracks the top edge, which steps per row here.
		const bands = gradientBands(colors.playing, colors.accent, rows);
		for (let i = 0; i < 2; i++) {
			const x = i === 0 ? 0 : rightX;
			const width = i === 0 ? barW : cols - rightX;
			const height = Math.round(levels[i] * rows);
			if (height <= 0) continue;
			for (let y = rows - height; y < rows; y++) {
				grid.fillStyle = bandAt(bands, rows - 1 - y);
				grid.fillRect(x, y, width, 1);
			}
		}

		// dB labels sit where the bar top reaches that level; rows >= 10
		// keeps ticks on-canvas and distinct (min spacing 1.85 rows).
		if (rows >= 10) {
			grid.fillStyle = colors.muted;
			for (const [db, label] of DB_TICKS) {
				const y = rows - Math.round(rows * 10 ** (db / 20));
				grid.fillText(label, barW + 1, y);
			}
		}
	},
};
