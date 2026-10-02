const BAR_BLOCK = '█';
const SPARK_CHARS = '▁▂▃▄▅▆▇█';

export class Visualizer {
	constructor() {
		this.mode = 'bars'; // bars, waveform, minimal, albumart
		this.data = { frequencyBins: [], amplitude: 0 };
		this.waveformBuffer = [];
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
			if (this.waveformBuffer.length > this.maxWaveformWidth) {
				this.waveformBuffer.shift();
			}
		}
		this.peak = Math.max(this.peak * 0.995, Math.abs(data.amplitude), 0.0001);
	}

	/**
	 * Render the current mode into rows of text.
	 * @param {number} width width in columns
	 * @param {number} height height in rows
	 * @returns {string[]} one string per row, each padded to width
	 */
	render(width, height) {
		switch (this.mode) {
			case 'bars':
				return this.renderBars(width, height);
			case 'waveform':
				return this.renderWaveform(width, height);
			case 'minimal':
				return this.renderMinimal(width, height);
			default:
				return [];
		}
	}

	renderBars(width, height) {
		const { frequencyBins } = this.data;
		const rows = [];
		if (!frequencyBins || frequencyBins.length === 0) {
			return blankRows(width, height);
		}

		// Bars are 2 columns wide with a 1 column gap
		const numBars = Math.max(1, Math.floor((width + 1) / 3));
		const maxHeight = Math.max(1, height - 1);

		// Sample bins evenly across the available bars
		const barHeights = [];
		for (let i = 0; i < numBars; i++) {
			const binIndex = Math.floor((i / numBars) * frequencyBins.length);
			const binValue = frequencyBins[binIndex] || 0;

			// Perceptual gain: bass 1x, treble up to 4x
			const freqRatio = numBars > 1 ? i / (numBars - 1) : 0;
			const perceptualGain = 1 + freqRatio * 3;
			const baseMultiplier = numBars <= 16 ? 1000 : numBars <= 32 ? 500 : 250;

			const scaled = Math.log10(binValue * baseMultiplier * perceptualGain + 1);
			const normalizedHeight = Math.min(1, scaled) * maxHeight;
			barHeights.push(Math.round(normalizedHeight));
		}

		for (let row = 0; row < height; row++) {
			const level = height - row;
			let line = '';
			for (let i = 0; i < numBars; i++) {
				if (i > 0) line += ' ';
				line += barHeights[i] >= level ? BAR_BLOCK.repeat(2) : '  ';
			}
			rows.push(pad(line, width));
		}
		return rows;
	}

	renderWaveform(width, height) {
		const rows = blankRows(width, height);
		if (this.waveformBuffer.length === 0) {
			return rows;
		}

		// Scrolling sparkline of recent amplitude samples on the middle row
		const samples = this.waveformBuffer.slice(-width);
		const offset = width - samples.length;
		let line = ' '.repeat(Math.max(0, offset));
		for (const sample of samples) {
			const value = Math.min(1, Math.abs(sample) / this.peak);
			line +=
				SPARK_CHARS[
					Math.min(
						SPARK_CHARS.length - 1,
						Math.floor(value * SPARK_CHARS.length),
					)
				];
		}
		rows[Math.floor(height / 2)] = pad(line, width);
		return rows;
	}

	renderMinimal(width, height) {
		const rows = blankRows(width, height);
		const amplitude = Math.abs(this.data.amplitude || 0);
		const value = Math.min(1, amplitude / this.peak);
		const label = `♪ ${Math.round(value * 100)}%`;
		const barWidth = Math.max(0, width - label.length - 2);
		const filled = Math.round(value * barWidth);
		const row = `${label} ${BAR_BLOCK.repeat(filled)}${'░'.repeat(barWidth - filled)}`;
		rows[Math.floor(height / 2)] = pad(row, width);
		return rows;
	}
}

function blankRows(width, height) {
	return Array.from({ length: height }, () => ' '.repeat(width));
}

function pad(line, width) {
	if (line.length >= width) return line.slice(0, width);
	return line + ' '.repeat(width - line.length);
}
