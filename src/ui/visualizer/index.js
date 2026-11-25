import { bars } from './bars.js';
import { circles } from './circles.js';
import { cube } from './cube.js';
import { freshBand } from './onset.js';
import { bandValues } from './spectrum.js';
import { DB_TICKS, vu } from './vu.js';
import { waveform } from './waveform.js';

// Cellgrid-only rule and half-grid helpers live in ./grid.js; modes never
// touch a 2d context or the kitty path (album art owns #artCanvas).

// Mode registry: the only place the facade learns about renderers. Each
// mode owns its needsSpectrum flag, box shape and draw/update behaviour;
// modes never import each other or the facade.
export const MODES = { bars, waveform, vu, circles, cube };

export class Visualizer {
	static DB_TICKS = DB_TICKS;

	// Injectable clock for pulse decay tests.
	constructor({ now = () => performance.now() } = {}) {
		this.mode = 'bars'; // vu, bars, waveform, circles, cube, albumart
		this.data = { frequencyBins: [], amplitude: 0 };
		// Render-detail cap; 0 = uncapped (standard stride).
		this.maxBars = 0;
		this._now = now;
		// Circles bands are bin fractions; the analyzer stays mode-agnostic.
		this.cellRatio = 2;
		this._circlesAt = null;
		// Floors scale with the band metric's range: the kick's peak-bin
		// magnitudes run ~25× the snare's band-mean.
		this.circles = {
			kick: freshBand(0.18, 0.008, 0.006),
			// Snare releases much faster than the kick thump.
			snare: freshBand(0.08, 0.0015, 0.001),
		};
		// Cube pulse/colour/angles, advanced on the analysis clock.
		this.cube = { pulse: 0, color: 'accent', ax: 0, ay: 0 };
	}

	setMode(mode) {
		this.mode = mode;
	}

	setMaxBars(n) {
		this.maxBars = n;
	}

	// Cell aspect from the controller; circles trade it for a smaller
	// vertical radius. Defaults to 2:1 until measured.
	setCellRatio(ratio) {
		this.cellRatio = ratio;
	}

	/**
	 * Step onset state from one analysis frame.
	 * @param {{frequencyBins: number[], sampleRate?: number, amplitude?: number, amplitudeL?: number, amplitudeR?: number}} data
	 */
	update(data) {
		this.data = data;
		MODES[this.mode]?.update?.(data, this, this._now());
	}

	/**
	 * Render the current mode onto the cellgrid (cols/rows in cells).
	 * @param {{accent: string, playing: string, muted: string, bg?: string}} colors
	 */
	drawCells(grid, colors) {
		grid.clearRect(0, 0, grid.cols, grid.rows);
		MODES[this.mode]?.draw?.(grid, colors, this);
	}

	barValues(frequencyBins, numBars) {
		return bandValues(frequencyBins, numBars);
	}

	drawBarsCells(grid, colors) {
		bars.draw(grid, colors, this);
	}

	drawWaveformCells(grid, colors) {
		waveform.draw(grid, colors, this);
	}

	drawVUCells(grid, colors) {
		vu.draw(grid, colors, this);
	}

	drawCirclesCells(grid, colors) {
		circles.draw(grid, colors, this);
	}

	drawCubeCells(grid, colors) {
		cube.draw(grid, colors, this);
	}
}
