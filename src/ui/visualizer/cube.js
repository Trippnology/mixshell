import { bandAt, gradientBands } from './color.js';
import { emitHalfCells, halfLine, makeHalfGrid } from './grid.js';
import { updateCircles, updateCube } from './onset.js';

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

export const cube = {
	needsSpectrum: true,
	box: 'square',
	update(data, viz, now) {
		const hits = updateCircles(viz, data.frequencyBins, now, data.sampleRate);
		updateCube(viz, hits);
	},
	// Wireframe cube, half-edge from pulse; latest hit colours the edges.
	// Far edges dim toward bg; far-to-near writes let near halves win.
	draw(grid, colors, viz) {
		const cols = grid.cols;
		const rows = grid.rows;
		if (cols < 5 || rows < 5) {
			return;
		}

		const cx = (cols - 1) / 2;
		const cy = (rows - 1) / 2;
		const ratio = Math.max(1, viz.cellRatio);
		// Half-edge budget: the widest projected corner reach is ~1.92
		// half-edges at FOV 4 (perspective magnification peaks with the
		// corner just off-axis, not at the viewer-facing extreme), so a
		// budget of maxR/2 keeps every rotation on-grid.
		const maxHalf = Math.min((cols - 1) / 2, ((rows - 1) / 2) * ratio) / 2;
		const base = Math.max(1.2, maxHalf * 0.25);
		const half = base + viz.cube.pulse * (maxHalf - base);

		const sinX = Math.sin(viz.cube.ax);
		const cosX = Math.cos(viz.cube.ax);
		const sinY = Math.sin(viz.cube.ay);
		const cosY = Math.cos(viz.cube.ay);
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
			viz.cube.color === 'accent' ? colors.accent : colors.playing;
		// bands[0] pure, bands[1] halfway to bg; system names → one band.
		const palette = gradientBands(edgeColor, colors.bg, 3);
		const full = bandAt(palette, 0);
		const dim = bandAt(palette, 1);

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
	},
};
