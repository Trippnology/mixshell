import { cellAspect, sampleCells, sniffImageMime } from '../utils/cellart.js';
import { DBG } from '../utils/debug.js';

// Album art / visualizer canvas: #artCanvas carries the termdom-cellgrid
// context shared by album art ('blocks' via drawImage — native half
// blocks — charset art as per-cell fillText) and every visualizer mode
// (bars/waveform/minimal): cellgrid fills are direct cell writes, while a
// 2d fillRect rasterizes a full-canvas mask per rect. Album art and the
// viz are mutually exclusive modes, so one canvas serves both.
export function createArtPane({ els, win, document, config, visualizer, log }) {
	// Cellgrid context and the offscreen 2d sampler canvas, created lazily —
	// both live as long as the document.
	let artGrid = null;
	let artSampler = null;
	let artToken = 0;
	let cellRatio = 2;
	let vizKey = null;
	const vizFrames = [];
	let vizDrawMs = 0;
	let vizDrawCalls = 0;

	function getArtGrid() {
		if (!artGrid) {
			artGrid = els.artCanvas.getContext('termdom-cellgrid');
		}
		return artGrid;
	}

	function showCanvas() {
		els.artBox.classList.remove('hidden');
		els.artCanvas.classList.remove('hidden');
	}

	function hide() {
		artToken++;
		els.artBox.classList.add('hidden');
		els.artCanvas.classList.add('hidden');
	}

	// Fit an art aspect (w × h in cell space) into the main panel: 80% of
	// the usable width, capped by the full box height. The box itself fills
	// every row the panel has left under the track meta: panel height
	// (100vh - 6 = body padding 1+3 + #content border 2), meta block (3
	// text rows + margin 1+1), art border (2). Measured from the window,
	// not the DOM — reading the panel mid-layout is unstable. The art is
	// drawn centered in the box at the fitted size, so the box can be
	// taller than the art without stretching it (drawArt letterboxes;
	// flex-grow must stay off the wrapper — an unknown stretched height
	// makes the canvas grid unpredictable and distorts).
	// The width snaps to one of a few candidates below the maximum: single
	// rounding of rows is up to ±0.5 rows of error, worth 20-50% distortion
	// when the grid is only a few rows tall (narrow windows), so the pair
	// with the least aspect error wins. A candidate that exceeds the box
	// height is refit from the clamped rows instead.
	function fitArtSize(w, h) {
		const availW = Math.max(4, Math.floor((win.innerWidth - 8) * 0.8) - 4);
		const boxRows = Math.max(2, win.innerHeight - 13);
		let best = null;
		for (let cols = availW; cols >= Math.max(1, availW - 3); cols--) {
			let rows = Math.round((cols * h) / w);
			let fitCols = cols;
			if (rows > boxRows) {
				rows = boxRows;
				fitCols = Math.max(1, Math.round((rows * w) / h));
			}
			rows = Math.max(1, rows);
			const err = Math.abs(fitCols / rows - w / h) / (w / h);
			if (best === null || err < best.err) {
				best = { cols: fitCols, rows, err };
			}
		}
		return { cols: best.cols, rows: best.rows, boxRows };
	}

	// Size the wrapper: width snug around the art (border + side padding),
	// height the full leftover under the track meta (border only — .art has
	// no vertical padding). Returns the art fit plus the box grid the
	// canvas settles at: cols × boxRows.
	function applyArtSize(w, h) {
		const { cols, rows, boxRows } = fitArtSize(w, h);
		els.artBox.style.width = `${cols + 4}px`;
		els.artBox.style.height = `${boxRows + 2}px`;
		return { cols, rows, boxRows };
	}

	// Refit the wrapper to the window. The wrapper is the box the art
	// canvas fills (4:1 for the viz); the engine's cellgrid follows it.
	function fitVizBox() {
		const key = `${win.innerWidth}x${win.innerHeight}`;
		if (vizKey === key) return;
		vizKey = key;
		applyArtSize(56, 14);
	}

	// Colors resolve from the CSS vars each draw, so theme cycling recolors
	// the viz without extra wiring. System-color themes (terminal) return
	// names like "LinkText", which the engine's canvas color parser accepts.
	function vizColor(name, fallback) {
		const value = win
			.getComputedStyle(document.body)
			.getPropertyValue(name)
			.trim();
		return value || fallback;
	}

	function vizColors() {
		return {
			accent: vizColor('--accent', '#f87a52'),
			playing: vizColor('--playing', '#9ece6a'),
			muted: vizColor('--muted', 'gray'),
		};
	}

	function drawViz() {
		// Mutual exclusion with a pending art paint: bumping the token
		// orphans any in-flight renderArt callback.
		artToken++;
		vizDrawCalls++;
		if (vizDrawCalls % 250 === 0) {
			DBG(
				`viz draw: calls=${vizDrawCalls} grid=${Boolean(artGrid)} box=${!els.artBox.classList.contains('hidden')}`,
			);
		}
		// Every viz mode draws on the art canvas's cellgrid: cellgrid fills
		// are direct cell writes, while a 2d fillRect rasterizes a
		// full-canvas mask — 32+ bars at 1440p starved the event loop
		// (audio included). Album art and the viz are mutually exclusive
		// modes, so the grid is free.
		const grid = getArtGrid();
		if (!grid) return;
		showCanvas();
		fitVizBox();
		const colors = vizColors();
		const t0 = performance.now();
		visualizer.drawCells(grid, colors);
		const drawMs = performance.now() - t0;

		// Rolling 1s window of draw timestamps = achieved fps; draw cost is
		// an EMA so single slow frames don't flicker the readout.
		vizFrames.push(t0);
		while (vizFrames.length && t0 - vizFrames[0] >= 1000) {
			vizFrames.shift();
		}
		if (config.get('showFPS')) {
			vizDrawMs = vizDrawMs * 0.9 + drawMs * 0.1;
			const label = `${vizFrames.length} fps ${vizDrawMs.toFixed(1)} ms`;
			grid.fillStyle = colors.muted;
			grid.fillText(label, grid.cols - label.length - 1, 0);
		}
	}

	function decodeArtBitmap(song) {
		if (song.artBitmap) return Promise.resolve(song.artBitmap);
		const bytes = song.images[0].data;
		const blob = new Blob([bytes], { type: sniffImageMime(bytes) });
		return win.createImageBitmap(blob).then((bitmap) => {
			song.artBitmap = bitmap;
			return bitmap;
		});
	}

	// Draw the bitmap at the fitted cols × rows, centered vertically at
	// `dy` inside the (possibly taller) box grid — never stretched to the
	// grid, or the letterbox rows become image distortion.
	function drawArt(bitmap, style, cols, rows, dy) {
		const ctx = getArtGrid();
		if (cols < 1 || rows < 1) return;
		ctx.clearRect(0, 0, ctx.cols, ctx.rows);

		if (style === 'blocks') {
			// The fit already matches the bitmap's cell aspect; the engine
			// draws it as native half blocks, two pixels a cell.
			ctx.drawImage(bitmap, 0, dy, cols, rows);
			return;
		}

		// Upstream #82 sampler: one pixel per cell — drawImage averages the
		// bitmap pixels each pixel covers — then luminance picks the charset
		// glyph and the pixel color paints it.
		if (!artSampler) artSampler = document.createElement('canvas');
		artSampler.width = cols;
		artSampler.height = rows;
		const sctx = artSampler.getContext('2d');
		sctx.drawImage(bitmap, 0, 0, cols, rows);
		const cells = sampleCells(sctx.getImageData(0, 0, cols, rows), style);
		for (let y = 0; y < rows; y++) {
			for (let x = 0; x < cols; x++) {
				const cell = cells[y][x];
				if (cell.color) {
					ctx.fillStyle = cell.color;
					ctx.fillText(cell.ch, x, y + dy);
				}
			}
		}
	}

	function renderArt(song) {
		if (!song?.images?.length) {
			hide();
			return;
		}
		showCanvas();
		const ctx = getArtGrid();
		ctx.clearRect(0, 0, ctx.cols, ctx.rows);
		const token = ++artToken;
		const style = config.get('albumArtStyle') || 'blocks';
		decodeArtBitmap(song).then(
			(bitmap) => {
				if (token !== artToken) return;
				// Bitmap pixels map to cells at the terminal's measured cell
				// aspect (measureCell/cellchange; 2:1 until the terminal's
				// cell-size answer lands — or forever if it never does).
				const aspect = cellAspect(bitmap.width, bitmap.height, cellRatio);
				const { cols, rows, boxRows } = applyArtSize(
					aspect.width,
					aspect.height,
				);
				const dy = (boxRows - rows) >> 1;
				// The engine relayouts the replaced canvas a frame or more after
				// the wrapper resizes; wait for the grid to match the box before
				// painting or the glyphs land in the previous box's grid.
				let tries = 0;
				const paint = () => {
					if (token !== artToken) return;
					const ctx = getArtGrid();
					if ((ctx.cols !== cols || ctx.rows !== boxRows) && ++tries < 30) {
						win.requestAnimationFrame(paint);
						return;
					}
					drawArt(bitmap, style, cols, rows, dy);
				};
				win.requestAnimationFrame(paint);
			},
			(err) => {
				if (token !== artToken) return;
				const reason = err?.message || String(err);
				log(`Album art decode failed: ${reason}`);
				DBG(`album art error: ${reason}`);
			},
		);
	}

	// Terminal cell aspect changed (measureCell / cellchange): the viz
	// refits against the new ratio on next draw.
	function setCellRatio(ratio) {
		cellRatio = ratio;
		vizKey = null;
	}

	return {
		drawViz,
		renderArt,
		hide,
		setCellRatio,
	};
}
