// Visualizer: analysis state + renderers. All modes draw on the termdom
// cellgrid context — direct per-cell writes, whole-cell coords. The 2d
// bitmap context was removed: every fillRect there rasterizes a
// full-canvas mask (O(bitmap px) per rect — 32 bars at 1440p ≈ 180ms and
// audio starvation). Colors arrive as the theme's CSS values; the
// terminal theme's system names degrade gradients to a single band.
export class Visualizer {
	constructor() {
		this.mode = 'bars'; // bars, waveform, minimal, albumart
		this.data = { frequencyBins: [], amplitude: 0 };
		this.waveformBuffer = [];
		// cells; drawWaveformCells re-derives this from the grid every frame
		this.maxWaveformWidth = 80;
		this.peak = 0.0001;
		// Render-detail cap from the controller (quality → bar count).
		// 0 = uncapped: fill the width at the standard stride.
		this.maxBars = 0;
	}

	setMode(mode) {
		this.mode = mode;
		if (mode !== 'waveform') {
			this.waveformBuffer = [];
		}
	}

	setMaxBars(n) {
		this.maxBars = n;
	}

	update(data) {
		this.data = data;
		if (this.mode === 'waveform') {
			this.waveformBuffer.push(data.amplitude);
			while (this.waveformBuffer.length > this.maxWaveformWidth) {
				this.waveformBuffer.shift();
			}
		}
		this.peak = Math.max(this.peak * 0.995, Math.abs(data.amplitude), 0.0001);
	}

	/**
	 * Render the current mode onto the cellgrid.
	 * @param {CanvasCellGridContext} grid cols/rows in cells, fillRect in cells
	 * @param {{accent: string, playing: string, muted: string}} colors
	 */
	drawCells(grid, colors) {
		switch (this.mode) {
			case 'bars':
				this.drawBarsCells(grid, colors);
				break;
			case 'waveform':
				this.drawWaveformCells(grid, colors);
				break;
			case 'minimal':
				this.drawMinimalCells(grid, colors);
				break;
		}
	}

	// Normalized bar values (0..1) from frequency bins. Bands are
	// log-spaced (hearing is logarithmic: bar 0 spans a few bins, the last
	// spans hundreds); each bar shows the peak magnitude in its band with
	// dB-style log10 height scaling. Bin 0 is DC and is skipped; the raw
	// geometric edges round to duplicates at the bass end, so edges are
	// forced strictly increasing — every bar owns at least one distinct bin.
	barValues(frequencyBins, numBars) {
		const minBin = 1;
		const maxBin = frequencyBins.length - 1;
		const binRatio = maxBin / minBin;
		const edges = [minBin];
		for (let i = 1; i <= numBars; i++) {
			const raw = Math.floor(minBin * binRatio ** (i / numBars));
			edges.push(Math.max(raw, edges[i - 1] + 1));
		}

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

	// Bars on the cellgrid context. Every fill is a direct cell write and
	// every coordinate is whole cells, so bars land exactly on the
	// terminal grid — crisp edges, uniform gaps, and O(covered cells) per
	// frame instead of O(bitmap) per rect. The 2d path's vertical
	// gradient quantizes to horizontal bands (flat colours only on the
	// grid), accent at the bottom rising to playing at the top.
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
		// stride grows so the bars still fill the full width — fewer,
		// wider bars, quantized to whole cells.
		const fitBars = Math.max(1, Math.floor((cols + 1) / 3));
		const numBars = Math.max(1, Math.min(this.maxBars || fitBars, fitBars));
		const stride = cols / numBars;
		const barWidth = Math.max(1, Math.floor((stride * 2) / 3));
		const maxRows = rows - 1;

		const heights = this.barValues(frequencyBins, numBars).map((v) =>
			Math.round(v * maxRows),
		);
		const bands = gradientBands(
			colors.accent,
			colors.playing,
			Math.min(rows, 12),
		);
		// Band k spans rows [bandBounds[k][0], bandBounds[k][1]); clip
		// against each bar's top inside the loop.
		const bandBounds = bands.map((_, k) => [
			Math.round(rows - ((k + 1) * rows) / bands.length),
			Math.round(rows - (k * rows) / bands.length),
		]);

		grid.clearRect(0, 0, cols, rows);
		for (let i = 0; i < numBars; i++) {
			const barHeight = heights[i];
			if (barHeight <= 0) continue;
			const x = Math.round(i * stride);
			// The last bar absorbs the rounding remainder so the row fills
			// edge to edge — no dead margin on the right.
			const width = i === numBars - 1 ? cols - x : barWidth;
			const top = rows - barHeight;
			for (let k = 0; k < bands.length; k++) {
				const [bandTop, bottom] = bandBounds[k];
				const y = Math.max(top, bandTop);
				if (bottom <= y) continue;
				grid.fillStyle = bands[k];
				grid.fillRect(x, y, width, bottom - y);
			}
		}
	}

	// Scrolling symmetric waveform on the grid, right aligned: short
	// buffers grow in from the right edge. One sample per cell — pushed per
	// analysis event — so horizontal distance is time at a fixed cadence.
	// The 2d version's filled polygon + stroke become body columns (accent)
	// with a playing-colour cap at each extremum; the grid has no alpha,
	// so the body reads solid.
	drawWaveformCells(grid, colors) {
		grid.clearRect(0, 0, grid.cols, grid.rows);
		if (this.waveformBuffer.length === 0 || grid.rows < 3) {
			return;
		}

		this.maxWaveformWidth = grid.cols;
		// Slice guards the first paint after a shrink: the update-side trim
		// converges an update later than the draw.
		const buffer = this.waveformBuffer.slice(-this.maxWaveformWidth);
		const mid = Math.floor(grid.rows / 2);
		// amp = mid - 1: a full-scale column spans mid-amp..mid+amp, and
		// amp = mid would paint one row past the grid (rows+1 tall body).
		const amp = mid - 1;
		const n = buffer.length;
		for (let i = 0; i < n; i++) {
			const col = grid.cols - n + i;
			const value = Math.min(1, Math.abs(buffer[i]) / this.peak);
			const half = Math.round(value * amp);
			// Caps first: at half=0 the body overpaints both mid caps, so a
			// near-silent sample still reads as one accent cell.
			grid.fillStyle = colors.playing;
			grid.fillRect(col, mid - half, 1, 1);
			grid.fillRect(col, mid + half, 1, 1);
			grid.fillStyle = colors.accent;
			grid.fillRect(col, mid - half, 1, half * 2 + 1);
		}
	}

	// Minimal: one progress-style row, mid-screen. Track in muted, level in
	// the accent→playing gradient quantized to horizontal bands (flat
	// colours only on the grid).
	drawMinimalCells(grid, colors) {
		grid.clearRect(0, 0, grid.cols, grid.rows);
		const row = Math.floor(grid.rows / 2);
		const pad = 1;
		const trackWidth = grid.cols - pad * 2;
		if (trackWidth < 1) {
			return;
		}

		grid.fillStyle = colors.muted;
		grid.fillRect(pad, row, trackWidth, 1);

		const value = Math.min(1, Math.abs(this.data.amplitude || 0) / this.peak);
		const level = Math.round(trackWidth * value);
		if (level <= 0) {
			return;
		}
		const bands = gradientBands(
			colors.accent,
			colors.playing,
			Math.min(trackWidth, 12),
		);
		for (let k = 0; k < bands.length; k++) {
			const left = pad + Math.round((k * trackWidth) / bands.length);
			const right = pad + Math.round(((k + 1) * trackWidth) / bands.length);
			if (left >= pad + level) break;
			grid.fillStyle = bands[k];
			grid.fillRect(left, row, Math.min(right, pad + level) - left, 1);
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
