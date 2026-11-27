// Idle letter-field splash (issues/049) — a terminal take on the
// data-slot="field" canvas on opencode.ai/font: a grid of random letters
// cut from the wordmark, the word itself locked across the middle row,
// and a mouse-driven energy field that flips letters through the cycle
// and climbs a faint → ink → accent → inverted colour ladder, with
// ripples radiating from moves and clicks. Everything renders on the
// cellgrid, one plain terminal character per cell (the same sanctioned
// animation path as the visualizer; per-rect 2d fills and the kitty
// pixel path are banned, see DEVELOPMENT.md §Art & visualizer).

// The field letters are the wordmark's unique characters; the centre row
// spells the full word (8 letters, same centre math as the original's 8).
export const SPLASH_LETTERS = 'mixshel';
export const SPLASH_WORD = 'mixshell';

// Shared field radii, in cell units: the band around an expanding ripple
// ring and the pointer halo's reach (both also size the per-frame boxes).
export const RING_BAND = 1.6;
export const HALO_RADIUS = 4.5;

// Per-cell base letter from the original's sin hash — deterministic per
// cell index, so a re-fit keeps every surviving cell's letter.
export function hash01(i) {
	const v = Math.sin(i * 127.1 + 311.7) * 43758.5453;
	return v - Math.floor(v);
}

// Energy ladder → colour style: 0 faint (muted), 1 ink (fg), 2 accent,
// 3 inverted (accent tile, letter punched in bg). The centre word starts
// at ink instead of faint (locked cells never go below ink). Thresholds
// from the original: .12 / .36 / .66.
export function styleFor(energy, locked) {
	if (energy > 0.66) return 3;
	if (energy > 0.36) return 2;
	if (energy > 0.12 || locked) return 1;
	return 0;
}

// Letter-cycle steps from energy; locked centre letters resist until the
// field is hot (original: `t < .35 ? 0 : ceil(t * n)` for them).
export function flipSteps(energy, locked) {
	if (locked && energy < 0.35) return 0;
	if (energy <= 0.12) return 0;
	return Math.ceil(energy * SPLASH_LETTERS.length);
}

// Ripple ring contribution at cell (x, y): a 1.6-cell band around the
// expanding radius, fading over the ripple's life; elliptical through
// yWeight (the terminal cell aspect) so rings read as circles in pixels.
export function rippleEnergy(ripple, x, y, now, yWeight) {
	const age = now - ripple.born;
	if (age < 0 || age > ripple.life) return 0;
	const r = (age / 1000) * ripple.speed;
	const d = Math.hypot(x - ripple.x, (y - ripple.y) * yWeight);
	const ring = Math.max(0, 1 - Math.abs(d - r) / RING_BAND);
	return ring * ripple.strength * (1 - age / ripple.life);
}

// Persistent halo under the pointer: radius 4.5 cells, peak 0.9.
export function haloEnergy(px, py, x, y, yWeight) {
	const d = Math.hypot(x - px, (y - py) * yWeight);
	return Math.max(0, 1 - d / HALO_RADIUS) * 0.9;
}

export function createSplash({ els, win, document }) {
	const canvas = els.splash;

	const MOVE = { strength: 0.7, life: 700, speed: 9 };
	const CLICK = { strength: 1, life: 1800, speed: 26 };
	const MOVE_THROTTLE_MS = 45;

	let visible = false;
	let grid = null;
	let colors = null;
	let ratio = 2; // terminal cell aspect, kept in sync via setCellRatio
	let cols = 0;
	let rows = 0;
	let base = null; // Uint8Array: field letter per cell
	let locked = null; // Int8Array: word letter per cell, -1 = field
	let energy = null; // Float32Array: recomputed every frame
	let drawnCh = null; // last emitted char per cell
	let drawnStyle = null; // last emitted style per cell, 255 = blank
	let paintedKey = null;
	let ripples = [];
	let pointer = null;
	let raf = null;
	let lastMoveRipple = 0;

	function readColors() {
		const style = win.getComputedStyle(document.body);
		const read = (name) => style.getPropertyValue(name).trim();
		return {
			bg: read('--bg'),
			fg: read('--fg'),
			accent: read('--accent'),
			muted: read('--muted'),
		};
	}

	// Grid size comes from the canvas itself: CSS gives it the panel's full
	// inner width and every row left under the placeholder (issues/066), and
	// fit() reads that box back after it is shown.
	function buildGrid(w, h) {
		cols = w;
		rows = h;
		const n = cols * rows;
		base = new Uint8Array(n);
		for (let i = 0; i < n; i++)
			base[i] = Math.floor(hash01(i) * SPLASH_LETTERS.length);
		locked = new Int8Array(n).fill(-1);
		const mid = Math.floor(rows / 2);
		const start = Math.floor(cols / 2) - 4;
		for (let t = 0; t < SPLASH_WORD.length; t++) {
			const x = start + t;
			if (x >= 0 && x < cols)
				locked[mid * cols + x] = SPLASH_LETTERS.indexOf(SPLASH_WORD[t]);
		}
		energy = new Float32Array(n);
		drawnCh = new Array(n).fill(null);
		drawnStyle = new Uint8Array(n).fill(255);
		ripples = [];
		pointer = null;
	}

	function computeEnergies(now) {
		energy.fill(0);
		ripples = ripples.filter((r) => now - r.born <= r.life);
		const yw = ratio;
		for (const ripple of ripples) {
			// Outer edge of the ring band, in cells; y span shrinks by the
			// aspect so the touched box hugs the ellipse.
			const r = ((now - ripple.born) / 1000) * ripple.speed + RING_BAND;
			const spanY = Math.ceil(r / yw) + 1;
			const x0 = Math.max(0, Math.floor(ripple.x - r));
			const x1 = Math.min(cols - 1, Math.ceil(ripple.x + r));
			const y0 = Math.max(0, Math.floor(ripple.y - spanY));
			const y1 = Math.min(rows - 1, Math.ceil(ripple.y + spanY));
			for (let y = y0; y <= y1; y++) {
				for (let x = x0; x <= x1; x++) {
					const e = rippleEnergy(ripple, x, y, now, yw);
					const i = y * cols + x;
					if (e > energy[i]) energy[i] = e;
				}
			}
		}
		if (pointer) {
			const spanY = Math.ceil(HALO_RADIUS / yw) + 1;
			const x0 = Math.max(0, Math.floor(pointer.x - HALO_RADIUS));
			const x1 = Math.min(cols - 1, Math.ceil(pointer.x + HALO_RADIUS));
			const y0 = Math.max(0, Math.floor(pointer.y - spanY));
			const y1 = Math.min(rows - 1, Math.ceil(pointer.y + spanY));
			for (let y = y0; y <= y1; y++) {
				for (let x = x0; x <= x1; x++) {
					const e = haloEnergy(pointer.x, pointer.y, x, y, yw);
					const i = y * cols + x;
					if (e > energy[i]) energy[i] = e;
				}
			}
		}
	}

	function emit(x, y, c) {
		const i = y * cols + x;
		const isLocked = locked[i] >= 0;
		const e = energy[i];
		const style = styleFor(e, isLocked);
		const steps = flipSteps(e, isLocked);
		const b = isLocked ? locked[i] : base[i];
		const ch = SPLASH_LETTERS[(b + steps) % SPLASH_LETTERS.length];
		if (ch === drawnCh[i] && style === drawnStyle[i]) return;
		drawnCh[i] = ch;
		drawnStyle[i] = style;
		if (style === 3) {
			// Inverted: accent tile, letter punched out in the background
			// colour — no clearRect needed, the fill replaces the cell bg.
			grid.fillStyle = c.accent;
			grid.fillRect(x, y, 1, 1);
			grid.fillStyle = c.bg;
		} else {
			// Styles below invert must scrub any leftover tile bg first.
			grid.clearRect(x, y, 1, 1);
			grid.fillStyle = style === 0 ? c.muted : style === 1 ? c.fg : c.accent;
		}
		grid.fillText(ch, x, y);
	}

	function paint(now) {
		if (!grid || grid.cols !== cols || grid.rows !== rows) return;
		computeEnergies(now);
		for (let y = 0; y < rows; y++)
			for (let x = 0; x < cols; x++) emit(x, y, colors);
	}

	function tick(now) {
		raf = null;
		paint(now);
		if (ripples.length || pointer) raf = win.requestAnimationFrame(tick);
	}

	function ensureLoop() {
		if (!raf) raf = win.requestAnimationFrame(tick);
	}

	// The cellgrid re-derives cols/rows a frame or more after the box
	// resizes — same wait as renderArt's poll (≤30 tries, then draw). The
	// refit key is the canvas's own size, not the window's: the canvas now
	// changes whenever the chrome does, so a footer/header change refits.
	function fit() {
		colors = readColors();
		const w = Math.max(0, Math.round(canvas.getBoundingClientRect().width));
		const h = Math.max(0, Math.round(canvas.getBoundingClientRect().height));
		const key = `${w}x${h}x${ratio}|${colors.bg}|${colors.fg}|${colors.accent}|${colors.muted}`;
		if (paintedKey === key) return;
		paintedKey = key;
		buildGrid(w, h);
		let tries = 0;
		const settle = () => {
			grid ??= canvas.getContext('termdom-cellgrid');
			if ((grid.cols !== cols || grid.rows !== rows) && ++tries < 30) {
				win.requestAnimationFrame(settle);
				return;
			}
			grid.clearRect(0, 0, grid.cols, grid.rows);
			drawnCh.fill(null);
			drawnStyle.fill(255);
			paint(performance.now());
		};
		settle();
	}

	function toCell(e) {
		const rect = canvas.getBoundingClientRect();
		const x = Math.floor(e.clientX - rect.left);
		const y = Math.floor(e.clientY - rect.top);
		if (x < 0 || y < 0 || x >= cols || y >= rows) return null;
		return { x, y };
	}

	function onMove(e) {
		const cell = toCell(e);
		if (!cell) return;
		pointer = cell;
		const now = performance.now();
		if (now - lastMoveRipple >= MOVE_THROTTLE_MS) {
			lastMoveRipple = now;
			ripples.push({ x: cell.x, y: cell.y, born: now, ...MOVE });
		}
		ensureLoop();
	}

	function onLeave() {
		pointer = null;
		ensureLoop();
	}

	function onClick(e) {
		const cell = toCell(e);
		if (!cell) return;
		ripples.push({ x: cell.x, y: cell.y, born: performance.now(), ...CLICK });
		ensureLoop();
	}

	function attach() {
		canvas.addEventListener('mousemove', onMove);
		canvas.addEventListener('mouseleave', onLeave);
		canvas.addEventListener('click', onClick);
	}

	function detach() {
		canvas.removeEventListener('mousemove', onMove);
		canvas.removeEventListener('mouseleave', onLeave);
		canvas.removeEventListener('click', onClick);
	}

	return {
		show() {
			if (!visible) {
				visible = true;
				canvas.classList.remove('hidden');
				attach();
			}
			fit();
			paint(performance.now());
		},
		hide() {
			if (!visible) return;
			visible = false;
			canvas.classList.add('hidden');
			if (raf) {
				win.cancelAnimationFrame(raf);
				raf = null;
			}
			detach();
			pointer = null;
			ripples = [];
		},
		setCellRatio(r) {
			ratio = r;
			paintedKey = null;
		},
	};
}
