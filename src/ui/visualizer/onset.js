// Kick bin 1..~160Hz, snare ~1.5-6kHz: an edge at Hz h is
// round(n·h/(sr/2)), so the range holds at every fftSize and rate.
// Missing sampleRate falls back to the analyzer's 44100 default.
export function onsetBandEdges(binCount, sampleRate) {
	const rate =
		Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 44100;
	const atHz = (hz) => Math.round((binCount * hz) / (rate / 2));
	const kickHi = Math.max(2, Math.min(binCount - 1, atHz(160)));
	const snareLo = Math.max(kickHi + 1, Math.min(binCount - 2, atHz(1500)));
	const snareHi = Math.max(snareLo + 1, Math.min(binCount - 1, atHz(6000)));
	return { kickHi, snareLo, snareHi };
}

// Onset band state: pulse/level/top/sustain/hitAt plus decay/noise/flux
// floors. Kick and snare share the shape with different tunings.
export function freshBand(decayTau, noiseFloor, fluxFloor) {
	return {
		pulse: 0,
		level: 0,
		top: 0,
		sustain: 0,
		hitAt: -1e9,
		decayTau,
		noiseFloor,
		fluxFloor,
	};
}

// Kick ≈ 40-160Hz (tonal → band peak), snare ≈ 1.5-6kHz (broadband,
// bins ~25× tinier → band mean). onsetBandEdges maps Hz with the
// payload's real sampleRate, so the range holds at every fftSize.
// stepBand turns those energies into flux-gated, amplitude-locked hits.
export function updateCircles(viz, frequencyBins, now, sampleRate) {
	const bins = frequencyBins;
	const n = bins.length;
	const dtSec =
		viz._circlesAt == null
			? 0
			: Math.min(0.5, Math.max(0, (now - viz._circlesAt) / 1000));
	viz._circlesAt = now;

	const bandPeak = (lo, hi) => {
		let peak = 0;
		for (let b = lo; b <= hi; b++) {
			if (bins[b] > peak) peak = bins[b];
		}
		return peak;
	};
	const bandMean = (lo, hi) => {
		let sum = 0;
		for (let b = lo; b <= hi; b++) sum += bins[b];
		return sum / (hi - lo + 1);
	};

	// Kick: bin 1 .. ~160Hz. At least two bins so one silent bin can't
	// blank the band at the smallest fftSize.
	const { kickHi, snareLo, snareHi } = onsetBandEdges(n, sampleRate);

	const kickHit = stepBand(
		viz.circles.kick,
		n > 0 ? bandPeak(1, kickHi) : 0,
		now,
		dtSec,
	);
	const snareHit = stepBand(
		viz.circles.snare,
		n > 0 ? bandMean(snareLo, snareHi) : 0,
		now,
		dtSec,
	);
	return { dtSec, kickHit, snareHit };
}

function stepBand(band, energy, now, dtSec) {
	let hit = false;
	// Positive flux — sustained material rides the level, never gates.
	const flux = Math.max(0, energy - band.level);
	// Lock-in reference: the band's most powerful recent amplitude.
	// Instant attack, τ ≈ 4s decay; gates and strength scale with the
	// pre-attack value (prevTop) — comparing against the in-flight
	// attack would make every rising hit read full strength.
	band.top *= 0.5 ** (dtSec / 4);
	const prevTop = band.top;
	if (energy > band.top) {
		band.top = energy;
	}
	const gate = Math.max(band.fluxFloor, prevTop * 0.2);
	// Armed again once energy dips below the last hit's plateau (or
	// after a hard timeout) — a sustained tone's slow attack can't
	// re-trigger past the refractory window.
	const armed = energy < band.sustain * 0.7 || now - band.hitAt > 400;
	if (
		energy > band.noiseFloor &&
		flux > gate &&
		energy > band.top * 0.3 &&
		armed &&
		now - band.hitAt > 120
	) {
		band.hitAt = now;
		band.sustain = energy;
		// Strength vs the pre-hit top: the strongest recent hit drives
		// the full radius, weaker ones proportionally less.
		band.pulse = Math.max(
			band.pulse,
			Math.min(1, Math.max(0.35, energy / Math.max(prevTop, 1e-6))),
		);
		hit = true;
	}
	// Fast trailing level (τ ≈ 0.06s): sustained tones stop producing
	// flux inside the refractory window, dips between hits survive.
	band.level += (energy - band.level) * (1 - Math.exp(-dtSec / 0.06));
	// Release back toward the center; snare τ shorter than kick.
	band.pulse *= 0.5 ** (dtSec / band.decayTau);
	return hit;
}

// Any hit lifts the cube pulse; the latest hit's band picks the edge
// colour. Angles advance on the analysis clock, not the draw loop.
export function updateCube(viz, { dtSec, kickHit, snareHit }) {
	if (kickHit) {
		viz.cube.pulse = Math.max(viz.cube.pulse, viz.circles.kick.pulse);
		viz.cube.color = 'accent';
	}
	if (snareHit) {
		viz.cube.pulse = Math.max(viz.cube.pulse, viz.circles.snare.pulse);
		viz.cube.color = 'playing';
	}
	viz.cube.pulse *= 0.5 ** (dtSec / 0.3);
	viz.cube.ax += 0.9 * dtSec;
	viz.cube.ay += 1.3 * dtSec;
}
