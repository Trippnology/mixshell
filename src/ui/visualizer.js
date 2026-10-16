// Visualizer: analysis state + 2D-canvas renderers. The engine samples the
// canvas bitmap to cells x 2 half-rows and paints truecolor half blocks, so
// drawing happens at sub-cell resolution; `cell` (px per cell) is passed in
// so shapes stay aligned to the terminal grid.
export class Visualizer {
	constructor() {
		this.mode = 'bars'; // bars, waveform, minimal, albumart
		this.data = { frequencyBins: [], amplitude: 0 };
		this.waveformBuffer = [];
		// cells; drawWaveform re-derives this from the canvas every frame
		this.maxWaveformWidth = 80;
		this.peak = 0.0001;
	}

	setMode(mode) {
		this.mode = mode;
		if (mode !== 'waveform') {
			this.waveformBuffer = [];
		}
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
	 * Render the current mode onto a 2D context.
	 * @param {CanvasRenderingContext2D} ctx
	 * @param {number} w canvas width in px
	 * @param {number} h canvas height in px
	 * @param {{accent: string, playing: string, muted: string}} colors
	 * @param {{w: number, h: number}} cell cell size in px
	 */
	draw(ctx, w, h, colors, cell) {
		switch (this.mode) {
			case 'bars':
				this.drawBars(ctx, w, h, colors, cell);
				break;
			case 'waveform':
				this.drawWaveform(ctx, w, h, colors, cell);
				break;
			case 'minimal':
				this.drawMinimal(ctx, w, h, colors, cell);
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

	drawBars(ctx, w, h, colors, cell) {
		const { frequencyBins } = this.data;
		if (!frequencyBins || frequencyBins.length === 0) {
			return;
		}

		// Bars are 2 cells wide with a 1 cell gap
		const numBars = Math.max(1, Math.floor((w + cell.w) / (3 * cell.w)));
		const maxRows = Math.max(1, Math.floor(h / cell.h) - 1);

		const barHeights = this.barValues(frequencyBins, numBars).map((v) =>
			Math.round(v * maxRows),
		);

		const gradient = ctx.createLinearGradient(0, h, 0, 0);
		gradient.addColorStop(0, colors.accent);
		gradient.addColorStop(1, colors.playing);
		ctx.fillStyle = gradient;
		for (let i = 0; i < numBars; i++) {
			const barHeight = barHeights[i] * cell.h;
			if (barHeight <= 0) continue;
			ctx.fillRect(i * 3 * cell.w, h - barHeight, 2 * cell.w, barHeight);
		}
	}

	drawWaveform(ctx, w, h, colors, cell) {
		if (this.waveformBuffer.length === 0) {
			return;
		}

		// Scrolling symmetric waveform of recent amplitude samples, right
		// aligned: short buffers grow in from the right edge. The window is
		// the canvas width in cells — one sample per cell, pushed per
		// analysis event, so horizontal distance is time at a fixed cadence
		// rather than a fixed 80-sample span squeezed to any width.
		this.maxWaveformWidth = Math.max(2, Math.floor(w / cell.w));
		// Slice guards the first paint after a shrink: the update-side trim
		// converges an update later than the draw.
		const buffer = this.waveformBuffer.slice(-this.maxWaveformWidth);
		const mid = h / 2;
		const amp = h / 2 - cell.h / 2;
		const n = buffer.length;
		const points = [];
		for (let i = 0; i < n; i++) {
			const x =
				((this.maxWaveformWidth - n + i) / (this.maxWaveformWidth - 1)) * w;
			const value = Math.min(1, Math.abs(buffer[i]) / this.peak);
			points.push([x, mid - value * amp]);
		}

		ctx.beginPath();
		ctx.moveTo(points[0][0], points[0][1]);
		for (let i = 1; i < points.length; i++) {
			ctx.lineTo(points[i][0], points[i][1]);
		}
		ctx.lineTo(w, mid);
		ctx.lineTo(points[0][0], mid);
		ctx.closePath();
		ctx.globalAlpha = 0.3;
		ctx.fillStyle = colors.accent;
		ctx.fill();

		ctx.beginPath();
		ctx.moveTo(points[0][0], points[0][1]);
		for (let i = 1; i < points.length; i++) {
			ctx.lineTo(points[i][0], points[i][1]);
		}
		ctx.globalAlpha = 1;
		ctx.strokeStyle = colors.playing;
		ctx.lineWidth = Math.max(1, cell.h / 4);
		ctx.stroke();
	}

	drawMinimal(ctx, w, h, colors, cell) {
		const barHeight = Math.max(2, Math.round(cell.h));
		const y = Math.round(h / 2 - barHeight / 2);
		const pad = cell.w;
		const trackWidth = w - pad * 2;

		ctx.globalAlpha = 0.25;
		ctx.fillStyle = colors.muted;
		ctx.fillRect(pad, y, trackWidth, barHeight);
		ctx.globalAlpha = 1;

		const value = Math.min(1, Math.abs(this.data.amplitude || 0) / this.peak);
		const gradient = ctx.createLinearGradient(pad, 0, pad + trackWidth, 0);
		gradient.addColorStop(0, colors.accent);
		gradient.addColorStop(1, colors.playing);
		ctx.fillStyle = gradient;
		ctx.fillRect(pad, y, Math.round(trackWidth * value), barHeight);
	}
}
