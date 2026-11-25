import { cellAspect, sampleCells, sniffImageMime } from '../utils/cellart.js';
import { DBG } from '../utils/debug.js';

// Album art / visualizer canvases (issues/035). A canvas holds exactly one
// context for life, so the two roles own separate nodes inside #artBox.
// #artCanvas always takes a plain 2d context: its bitmap is what the engine
// ships as a kitty graphics image on kitty/Ghostty (full native pixel
// resolution, zlib-deflated RGBA, cached per version) and rasterizes to
// half blocks on every other terminal — TermDOM's auto fallback IS the
// capability layer, there is no renderer setting. #vizCanvas always
// carries the termdom-cellgrid context (direct cell writes; the
// 2d-fillRect mask cost is why the cellgrid won — see visualizer/grid.js) and
// serves both the visualizer modes and the charset album-art styles (the
// glyph grid is cell-native; per-cell text on the 2d context would land
// as terminal text runs with no resolution gain). Art and viz are
// mutually exclusive modes, so only one canvas is visible at a time.

export function createArtPane({ els, win, document, config, visualizer, log }) {
	// The offscreen 2d sampler canvas lives as long as the document.
	let artSampler = null;
	let artToken = 0;
	let cellRatio = 2;
	let cellPx = null; // measureCell's {width, height} device px, for bitmap sizing
	let vizKey = null;
	const vizFrames = [];
	let vizDrawMs = 0;

	// The cellgrid canvas is shared by the visualizer modes and the charset
	// album-art styles — the controller never runs both at once (viz modes
	// and art mode are exclusive). getContext is a per-canvas cache lookup,
	// not a constructor, so no memoization is needed.
	function showCanvas(front) {
		els.artBox.classList.remove('hidden');
		for (const canvas of [els.artCanvas, els.vizCanvas]) {
			canvas.classList.toggle('hidden', canvas !== front);
		}
	}

	function hide() {
		artToken++;
		els.artBox.classList.add('hidden');
		for (const canvas of [els.artCanvas, els.vizCanvas]) {
			canvas.classList.add('hidden');
		}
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
		const availW = artAvailW();
		const box = boxRows();
		let best = null;
		for (let cols = availW; cols >= Math.max(1, availW - 3); cols--) {
			let rows = Math.round((cols * h) / w);
			let fitCols = cols;
			if (rows > box) {
				rows = box;
				fitCols = Math.max(1, Math.round((rows * w) / h));
			}
			rows = Math.max(1, rows);
			const err = Math.abs(fitCols / rows - w / h) / (w / h);
			if (best === null || err < best.err) {
				best = { cols: fitCols, rows, err };
			}
		}
		return { cols: best.cols, rows: best.rows, boxRows: box };
	}

	// The box budgets, measured from the window: width = 80% of the usable
	// width minus slack; height = every row left under the track meta.
	const artAvailW = () =>
		Math.max(4, Math.floor((win.innerWidth - 8) * 0.8) - 4);
	const boxRows = () => Math.max(2, win.innerHeight - 13);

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

	// Refit the wrapper for the visualizer: the box is sized to the bars,
	// not the bars to the box. numBars = the bar count (quality cap vs the
	// standard 2-cell bar + 1-cell gap stride) that fits the width budget,
	// then cols = 3n-1 exactly — drawBarsCells splits the leftover evenly,
	// so every bar renders the same width instead of a 2/3-cell mix. The
	// wrapper must be its own width budget (cols+4) so grid.cols lands on
	// 3n-1; the panel centers the box in the leftover width. Height stays
	// the full budget under the track meta. maxBars rides the key: a
	// quality change must refit even if the terminal didn't resize.
	// Mode-aware: bars size the box to the bar stride; circles, the cube,
	// and the VU meter want a visually square box (width = height × cell
	// aspect).
	// The mode and ratio ride the key so a mode switch or measurement
	// change refits even when the terminal itself didn't resize.
	function fitVizBox() {
		const key = `${win.innerWidth}x${win.innerHeight}x${visualizer.maxBars || 0}x${visualizer.mode}x${cellRatio}`;
		if (vizKey === key) return;
		vizKey = key;
		if (
			visualizer.mode === 'circles' ||
			visualizer.mode === 'cube' ||
			visualizer.mode === 'vu'
		) {
			const rows = boxRows();
			const cols = Math.min(artAvailW(), Math.round(rows * cellRatio));
			els.artBox.style.width = `${cols + 4}px`;
			els.artBox.style.height = `${rows + 2}px`;
			return;
		}
		const fitBars = Math.max(1, Math.floor((artAvailW() + 1) / 3));
		const numBars = Math.max(
			1,
			Math.min(visualizer.maxBars || fitBars, fitBars),
		);
		els.artBox.style.width = `${3 * numBars - 1 + 4}px`;
		els.artBox.style.height = `${boxRows() + 2}px`;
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
			bg: vizColor('--bg', '#101010'),
		};
	}

	function drawViz() {
		// Mutual exclusion with a pending art paint: bumping the token
		// orphans any in-flight renderArt callback.
		artToken++;
		// The visualizer always draws on the cellgrid (issues/035): the kitty
		// path re-uploads the whole canvas bitmap every frame — one-shot fine
		// for album art, ruinous at animation cadence — while cellgrid fills
		// stay cheap per-cell writes.
		const grid = els.vizCanvas.getContext('termdom-cellgrid');
		if (!grid) return;
		showCanvas(els.vizCanvas);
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

	// Charset-style draw on the shared cellgrid canvas at the fitted
	// cols × rows, centered vertically at `dy` inside the (possibly taller)
	// box grid — never stretched to the grid, or the letterbox rows become
	// image distortion.
	function drawArtCells(bitmap, style, cols, rows, dy) {
		const ctx = els.vizCanvas.getContext('termdom-cellgrid');
		if (cols < 1 || rows < 1) return;
		ctx.clearRect(0, 0, ctx.cols, ctx.rows);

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

	// Album-art draw (issues/035): the bitmap goes onto the art canvas's
	// plain 2d context at device-pixel size (cols × measured cell px), so
	// the engine's kitty path ships it as a full-resolution graphics image;
	// on non-kitty terminals the engine rasterizes that same bitmap to half
	// blocks. The bitmap is version-stamped and the engine rescales it on
	// relayout, so there is no grid-wait poll here — the cellgrid path
	// needs one only because its grid re-derives a frame or more after the
	// wrapper resizes.
	function drawArtPixels(bitmap, cols, rows, boxRows) {
		if (cols < 1 || rows < 1) return;
		const ctx = els.artCanvas.getContext('2d');
		const px = cellPx ?? { width: 10, height: 10 * cellRatio };
		// Bitmap = the box's device pixels. .art is border-box: width
		// cols+4 minus border(2) + side padding(2) leaves exactly cols for
		// the canvas — a wider bitmap letterboxes inside its CSS box and
		// shows as a gap at the art's right edge.
		els.artCanvas.width = cols * px.width;
		els.artCanvas.height = boxRows * px.height;
		ctx.clearRect(0, 0, els.artCanvas.width, els.artCanvas.height);
		const dy = ((boxRows - rows) / 2) * px.height;
		ctx.drawImage(bitmap, 0, dy, cols * px.width, rows * px.height);
	}

	function renderArt(song) {
		if (!song?.images?.length) {
			hide();
			return;
		}
		const token = ++artToken;
		// Charset styles are cell-native glyphs (luminance ramps per cell) —
		// they draw on the shared cellgrid canvas; 'blocks' is the only
		// bitmap style and gets the native-pixel 2d path.
		const style = config.get('albumArtStyle') || 'blocks';
		showCanvas(style === 'blocks' ? els.artCanvas : els.vizCanvas);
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
				// The wrapper now holds the art fit, not the viz fit — drop the
				// window-key cache or the next drawViz would keep the art-sized
				// box whenever the terminal itself hasn't resized.
				vizKey = null;
				if (style === 'blocks') {
					drawArtPixels(bitmap, cols, rows, boxRows);
					return;
				}
				const dy = (boxRows - rows) >> 1;
				// The engine relayouts the replaced canvas a frame or more after
				// the wrapper resizes; wait for the grid to match the box before
				// painting or the glyphs land in the previous box's grid.
				let tries = 0;
				const paint = () => {
					if (token !== artToken) return;
					const ctx = els.vizCanvas.getContext('termdom-cellgrid');
					if ((ctx.cols !== cols || ctx.rows !== boxRows) && ++tries < 30) {
						win.requestAnimationFrame(paint);
						return;
					}
					drawArtCells(bitmap, style, cols, rows, dy);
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

	// Terminal cell size changed (measureCell / cellchange): the viz refits
	// against the new ratio on next draw, and the bitmap art canvas resizes
	// to the new device pixels.
	function setCellRatio(ratio, px) {
		cellRatio = ratio;
		cellPx = px;
		vizKey = null;
	}

	return {
		drawViz,
		renderArt,
		hide,
		setCellRatio,
	};
}
