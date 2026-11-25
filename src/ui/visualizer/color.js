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
export function gradientBands(accent, playing, k) {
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

// Ring fade: 3 colour steps from the ring colour toward the theme bg;
// gradientBands' single-band fallback covers unparseable names.
export function fadeBands(ring, bg) {
	return gradientBands(ring, bg, 3).reverse();
}

// Shared lookup for the flat colour bands: every renderer clamps its index
// to the available bands. A single-band fallback has no row for the upper
// runs, so reuse its only band instead of assigning undefined to fillStyle.
export function bandAt(bands, i) {
	return bands[Math.max(0, Math.min(bands.length - 1, i))];
}
