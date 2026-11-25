// Cellgrid-only rule (invariant 1): every visualizer mode draws on the
// termdom cellgrid #vizCanvas — direct per-cell writes, whole-cell coords,
// half-block glyphs for 2× vertical resolution. No per-rect 2d fills and
// no kitty pixel path; album art stays on the plain-2d #artCanvas (the
// engine's auto fallback is the capability layer).

// Half-grid: cols × rows×2 colour slots (top/bottom per cell). Emitting
// each cell's pair is still pure cell ops — the 2d-bitmap ban targets
// the O(bitmap) rasterizer, not glyph compositing.
export function makeHalfGrid(cols, rows) {
	return { cols, rows, slots: new Array(cols * rows * 2).fill(null) };
}

// Bresenham in half-rows; later calls overwrite earlier slots, so write
// far first to let near halves win shared cells. Bounds guard catches
// rounding artefacts.
export function halfLine(buf, x0, y0, x1, y1, color) {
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
export function emitHalfCells(ctx, buf) {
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
