// Log-spaced bin edges for one bar per band. Bin 0 is DC; edges are forced
// strictly increasing so every bar owns at least one distinct bin.
export function bandEdges(numBars, numBins) {
	const minBin = 1;
	const maxBin = numBins - 1;
	const binRatio = maxBin / minBin;
	const edges = [minBin];
	for (let i = 1; i <= numBars; i++) {
		const raw = Math.floor(minBin * binRatio ** (i / numBars));
		edges.push(Math.max(raw, edges[i - 1] + 1));
	}
	return edges;
}

// Bar values: log-spaced bands (hearing is logarithmic), peak magnitude
// per band, log10 height. Bin 0 (DC) skipped; edges forced increasing.
export function bandValues(frequencyBins, numBars) {
	const edges = bandEdges(numBars, frequencyBins.length);
	const maxBin = frequencyBins.length - 1;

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
