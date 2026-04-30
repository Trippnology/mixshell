import termkit from 'terminal-kit';
import { appendFile } from 'node:fs';
import { join } from 'node:path';
import { cwd } from 'node:process';
const { terminal: term } = termkit;

// Block characters for different intensity levels
const BLOCKS = [' ', '░', '▒', '▓', '█'];
const WAVE_CHARS = [' ', '╱', '│', '╲'];

// Color gradients for frequency bands
const COLORS = {
	bass: 'red', // Low frequencies
	lowMid: 'yellow', // Low-mid frequencies
	mid: 'green', // Mid frequencies
	highMid: 'cyan', // High-mid frequencies
	treble: 'blue', // High frequencies
};

// Get color based on frequency index
function getColorForIndex(index, total) {
	const ratio = index / total;
	if (ratio < 0.2) return COLORS.bass;
	if (ratio < 0.4) return COLORS.lowMid;
	if (ratio < 0.6) return COLORS.mid;
	if (ratio < 0.8) return COLORS.highMid;
	return COLORS.treble;
}

export class Visualizer {
	constructor() {
		this.mode = 'bars'; // bars, waveform, circle, minimal, albumart
		this.data = { frequencyBins: [], amplitude: 0 };
		this.waveformBuffer = [];
		this.maxWaveformWidth = 80;
		// Fixed scale for stable visualization (no running max)
		this.fixedScale = 1.0;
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
	}

	draw(x, y, width, height) {
		switch (this.mode) {
			case 'bars':
				this.drawBars(x, y, width, height);
				break;
			case 'waveform':
				this.drawWaveform(x, y, width, height);
				break;
			case 'circle':
				this.drawCircle(x, y, width, height);
				break;
			case 'minimal':
				this.drawMinimal(x, y, width, height);
				break;
		}
	}

	drawBars(x, y, width, height) {
		const { frequencyBins } = this.data;
		if (!frequencyBins || frequencyBins.length === 0) return;

		// Calculate bar width and spacing
		const numBars = frequencyBins.length;
		const totalSpacing = numBars - 1;
		const barWidth = Math.max(1, Math.floor((width - totalSpacing) / numBars));
		const actualWidth = barWidth * numBars + totalSpacing;

		// Adjust x position to center the visualization
		const startX = x + Math.floor((width - actualWidth) / 2);

		// Use perceptual scaling to balance bass/mids/highs
		const maxHeight = height - 2;

		// Pre-calculate bar heights with perceptual weighting
		const barHeights = [];
		for (let i = 0; i < numBars; i++) {
			const binValue = frequencyBins[i];

			// Calculate frequency ratio (0 = bass, 1 = treble)
			const freqRatio = i / (numBars - 1);

			// Apply perceptual gain boost to higher frequencies
			// Bass gets 1x, mids get 2x, highs get 3-4x boost
			const perceptualGain = 1 + (freqRatio * 3); // 1x to 4x gain based on frequency

			// Base multiplier for all frequencies - INCREASED for better responsiveness
			const baseMultiplier = numBars <= 16 ? 1000 : numBars <= 32 ? 500 : 250;

			// Apply combined scaling with perceptual gain
			const scaled = Math.log10(binValue * baseMultiplier * perceptualGain + 1);
			const normalizedHeight = scaled * maxHeight;

			// Clamp to valid range and round
			barHeights.push(
				Math.min(
					Math.max(Math.round(normalizedHeight), 0),
					maxHeight,
				)
			);
		}

		// Phase 1.2: Build row buffers grouped by color to minimize cursor movements
		// Instead of moving cursor for each bar, build entire rows and draw once
		const rowBuffers = [];
		const barBottomY = y + height - 2;

		for (let rowOffset = 0; rowOffset < height - 2; rowOffset++) {
			const drawY = barBottomY - rowOffset;
			const rowParts = {};

			for (let i = 0; i < numBars; i++) {
				const barHeight = barHeights[i];
				if (rowOffset <= barHeight) {
					const barX = startX + i * (barWidth + 1);
					const color = getColorForIndex(i, numBars);

					// Group characters by color for this row
					if (!rowParts[color]) rowParts[color] = { x: barX, chars: '' };
					// Add spacing before bar (except first bar)
					if (i > 0 && rowParts[color].chars.length > 0 && rowParts[color].x + rowParts[color].chars.length < barX) {
						rowParts[color].chars += ' '.repeat(barX - (rowParts[color].x + rowParts[color].chars.length));
					}
					rowParts[color].chars += '█'.repeat(barWidth);
				}
			}

			// Store row data for later drawing
			if (Object.keys(rowParts).length > 0) {
				rowBuffers.push({ y: drawY, parts: rowParts });
			}
		}

		// Phase 1.2: Clear the area efficiently with fewer operations
		const clearLine = ' '.repeat(width);
		for (let row = 0; row < height; row++) {
			term.moveTo(x, y + row);
			term(clearLine);
		}

		// Phase 1.2: Draw all row buffers grouped by color (reduces cursor movements)
		for (const { y: drawY, parts } of rowBuffers) {
			// Sort parts by x position to ensure correct drawing order
			const sortedParts = Object.entries(parts).sort((a, b) => a[1].x - b[1].x);
			for (const [color, data] of sortedParts) {
				term.moveTo(data.x, drawY);
				term[color](data.chars);
			}
		}

		// Draw frequency labels at bottom
		term.moveTo(startX, y + height - 1);
		term.brightBlack('Low'.padStart(actualWidth / 2));
		term.moveTo(startX + actualWidth / 2, y + height - 1);
		term.brightBlack('High'.padStart(actualWidth / 2));
	}

	drawWaveform(x, y, width, height) {
		if (this.waveformBuffer.length === 0) return;

		// Clear the area
		for (let row = 0; row < height; row++) {
			term.moveTo(x, y + row);
			term(' '.repeat(width));
		}

		const centerY = y + Math.floor(height / 2);

		// Draw baseline
		term.moveTo(x, centerY);
		term.brightBlack('─'.repeat(Math.min(width, this.waveformBuffer.length)));

		// Draw waveform
		for (let i = 0; i < this.waveformBuffer.length && i < width; i++) {
			const amplitude = this.waveformBuffer[i];
			// Scale amplitude for visibility
			const waveHeight = Math.floor(amplitude * (height / 2 - 1));

			// Draw both above and below center line
			for (let h = 0; h <= waveHeight; h++) {
				// Above center
				const upperY = centerY - h;
				if (upperY >= y && upperY < y + height && h > 0) {
					term.moveTo(x + i, upperY);
					const intensity = h / (height / 2);
					if (intensity > 0.6) term.red('█');
					else if (intensity > 0.3) term.yellow('▓');
					else term.green('▒');
				}

				// Below center
				const lowerY = centerY + h;
				if (lowerY >= y && lowerY < y + height && h > 0) {
					term.moveTo(x + i, lowerY);
					const intensity = h / (height / 2);
					if (intensity > 0.6) term.red('█');
					else if (intensity > 0.3) term.yellow('▓');
					else term.green('▒');
				}
			}
		}
	}

	drawCircle(x, y, width, height) {
		const { frequencyBins } = this.data;
		if (!frequencyBins || frequencyBins.length === 0) return;

		// Clear the area
		for (let row = 0; row < height; row++) {
			term.moveTo(x, y + row);
			term(' '.repeat(width));
		}

		const centerX = x + Math.floor(width / 2);
		const centerY = y + Math.floor(height / 2);
		const radius = Math.min(Math.floor(width / 2), Math.floor(height / 2)) - 2;

		// Use perceptual scaling to balance bass/mids/highs
		const numBars = frequencyBins.length;
		const baseMultiplier = numBars <= 16 ? 1000 : numBars <= 32 ? 500 : 250;

		// Draw bars radiating from center (optimized to avoid excessive terminal operations)
		const angleStep = (2 * Math.PI) / numBars;

		for (let i = 0; i < numBars; i++) {
			const binValue = frequencyBins[i];

			// Calculate frequency ratio for perceptual gain
			const freqRatio = i / (numBars - 1);
			const perceptualGain = 1 + (freqRatio * 3);

			// Apply logarithmic scaling with perceptual gain
			const scaled = Math.log10(binValue * baseMultiplier * perceptualGain + 1);
			const barLength = Math.round(scaled * radius);

			// Skip drawing if bar length is 0 or invalid
			if (!isFinite(barLength) || barLength <= 0) continue;

			const angle = i * angleStep;
			const color = getColorForIndex(i, numBars);

			// Draw bar from center outward with fewer terminal operations
			// Draw in segments of 3 to reduce operations while maintaining appearance
			for (let r = 0; r < barLength; r += 3) {
				const drawX = Math.round(centerX + r * Math.cos(angle));
				const drawY = Math.round(centerY + Math.floor(r / 2) * Math.sin(angle));

				if (
					drawX >= x &&
					drawX < x + width &&
					drawY >= y &&
					drawY < y + height
				) {
					term.moveTo(drawX, drawY);

					// Use different characters for different distances from center
					// FIX: Protect against division by zero
					const intensity = barLength > 0 ? r / barLength : 0;
					if (intensity > 0.8) term[color]('█');
					else if (intensity > 0.5) term[color]('▓');
					else term[color]('▒');
				}
			}
		}

		// Draw center circle
		term.moveTo(centerX - 1, centerY);
		term.brightWhite('○');
	}

	drawMinimal(x, y, width, height) {
		const { frequencyBins } = this.data;
		if (!frequencyBins || frequencyBins.length === 0) return;

		// Clear the area
		term.moveTo(x, y);
		term(' '.repeat(width));

		// Draw single-line visualization with blocks
		const numBars = Math.min(frequencyBins.length, width);

		// Use perceptual scaling to balance bass/mids/highs
		const baseMultiplier = numBars <= 16 ? 1000 : numBars <= 32 ? 500 : 250;

		for (let i = 0; i < numBars; i++) {
			const binValue = frequencyBins[i];

			// Calculate frequency ratio for perceptual gain
			const freqRatio = i / (numBars - 1);
			const perceptualGain = 1 + (freqRatio * 3);

			// Apply logarithmic scaling with perceptual gain
			const scaled = Math.log10(binValue * baseMultiplier * perceptualGain + 1);
			const normalizedHeight = scaled;

			// Select block character based on magnitude
			let block;
			if (normalizedHeight > 0.8) block = '█';
			else if (normalizedHeight > 0.6) block = '▓';
			else if (normalizedHeight > 0.4) block = '▒';
			else if (normalizedHeight > 0.2) block = '░';
			else block = ' ';

			term.moveTo(x + i, y);

			// Color based on position
			const color = getColorForIndex(i, numBars);
			term[color](block);
		}
	}
}
