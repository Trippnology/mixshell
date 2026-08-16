import { createElement, insert } from '@opentui/solid';
import { createEffect } from 'solid-js';
import { getStore } from '../../state/index.js';
import { debug } from '../../../utils/debug.js';

// 1/8 block characters for smooth bar rendering (9 levels)
const BLOCK_CHARS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

// Color gradient across frequency spectrum
function getColorForIndex(index, total) {
	const ratio = index / total;
	if (ratio < 0.15) return 'red'; // Bass
	if (ratio < 0.3) return 'magenta'; // Low-mid
	if (ratio < 0.45) return 'yellow'; // Mid-low
	if (ratio < 0.6) return 'green'; // Mid
	if (ratio < 0.75) return 'cyan'; // High-mid
	if (ratio < 0.9) return 'blue'; // Mid-high
	return 'brightBlue'; // Treble
}

// Logarithmic scaling for bar height (compresses dynamic range)
function getBarHeight(binValue, maxHeight) {
	if (binValue <= 0) return 0;
	const scaled = Math.log10(binValue * 1000 + 1) * 3; // Log scale with multiplier
	return Math.min(scaled, maxHeight);
}

// Get character for fractional height
function getCharForFraction(fraction) {
	if (fraction < 0.125) return ' ';
	if (fraction < 0.25) return '▁';
	if (fraction < 0.375) return '▂';
	if (fraction < 0.5) return '▃';
	if (fraction < 0.625) return '▄';
	if (fraction < 0.75) return '▅';
	if (fraction < 0.875) return '▆';
	return '▇';
}

export default function CavaVisualizer() {
	const container = createElement('box');
	container.flexDirection = 'column';
	container.width = '100%';
	container.height = 10;
	container.alignItems = 'center';
	container.justifyContent = 'flex-end';
	container.marginTop = 1;

	// Pre-allocate rows (10 rows for bar height)
	const maxBins = 64; // High quality max
	const rows = [];

	for (let rowIndex = 0; rowIndex < 10; rowIndex++) {
		const row = createElement('box');
		row.flexDirection = 'row';
		row.width = '100%';
		row.height = 1;
		row.alignItems = 'flex-end';
		row.justifyContent = 'center';

		// Pre-allocate text elements for each bin
		const binElements = [];
		for (let binIndex = 0; binIndex < maxBins; binIndex++) {
			const text = createElement('text');
			text.content = ' ';
			insert(row, text);
			binElements.push(text);
		}

		rows.push({ element: row, bins: binElements });
		insert(container, row);
	}

	// FPS throttling
	let lastUpdateTime = 0;
	let cachedBins = [];
	let lastEnabled = false;

	createEffect(() => {
		const store = getStore();
		const bins = store.frequencyBins();
		const visEnabled = store.visualizerEnabled();
		const playing = store.isPlaying();
		const mode = store.visualizerMode();
		const fps = store.config.get('visualizerFPS') || 7;
		const enabled = visEnabled && playing && mode === 'cava';

		// Log state changes only
		if (enabled !== lastEnabled) {
			debug('CavaVisualizer', enabled ? 'ENABLED' : 'DISABLED');
			lastEnabled = enabled;
		}

		// Hide all bars if not enabled
		if (!enabled || bins.length === 0) {
			for (const row of rows) {
				for (let i = 0; i < maxBins; i++) {
					row.bins[i].content = ' ';
				}
			}
			return;
		}

		// Cache the latest data
		cachedBins = bins;

		// FPS throttling - only update at configured rate
		const now = Date.now();
		const interval = 1000 / fps;

		if (now - lastUpdateTime < interval) {
			return; // Skip this update
		}

		lastUpdateTime = now;

		// Calculate bar heights for all bins
		const barHeights = bins.map((binValue) => getBarHeight(binValue, 10));

		debug('CavaVisualizer bar heights', {
			sampleBins: bins.slice(0, 3),
			sampleHeights: barHeights.slice(0, 3),
		});

		// Clear all rows first to prevent stuck bars
		for (const row of rows) {
			for (let i = 0; i < maxBins; i++) {
				row.bins[i].content = ' ';
			}
		}

		// Render bars from bottom (row 9) to top (row 0)
		for (let rowIndex = 9; rowIndex >= 0; rowIndex--) {
			const row = rows[rowIndex];

			for (let binIndex = 0; binIndex < bins.length; binIndex++) {
				const barHeight = barHeights[binIndex];
				const rowsFromBottom = 10 - rowIndex;

				if (barHeight >= rowsFromBottom) {
					// Full row - use solid block
					row.bins[binIndex].content = '█';
					row.bins[binIndex].fg = getColorForIndex(
						binIndex,
						bins.length,
					);
				} else if (barHeight > rowsFromBottom - 1) {
					// Partial row - use fractional block
					const fraction = barHeight - (rowsFromBottom - 1);
					row.bins[binIndex].content = getCharForFraction(fraction);
					row.bins[binIndex].fg = getColorForIndex(
						binIndex,
						bins.length,
					);
				} else {
					// Empty
					row.bins[binIndex].content = ' ';
				}
			}

			// Clear unused bins
			for (let i = bins.length; i < maxBins; i++) {
				row.bins[i].content = ' ';
			}
		}

		debug('CavaVisualizer rendered', {
			visible: rows[0].bins[0].content !== ' ',
			char: rows[0].bins[0].content,
			color: rows[0].bins[0].fg,
		});
	});

	return container;
}
