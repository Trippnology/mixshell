import { Worker } from "node:worker_threads";
import { Jimp } from "jimp";

// Luminance ramps, dark to bright. Block characters (░▒▓█) measure one cell
// on most Latin-configured terminals; if a font reports them ambiguous-wide
// the art's column alignment will skew. 'blocks' uses only block shades;
// 'complex' is the classic 70-level density ramp plus 100% block.
export const CHARSETS = {
	binary: " 10",
	blocks: " ░▒▓█",
	basic: " .:-=+*#%@",
	braille: " ⠁⠒⠩⠷⡿",
	braille_plus: " ⠁⠒⠩⠷⡿░▒▓█",
	medium: ` .·,-':;I=+"^/\\|_░*xoO0XH8#▒$@▓█`,
	complex:
		" .'^\":,;Il!i><~+_-?][}{1)(|/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$█",
};

// Terminal cells are roughly twice as tall as they are wide, so sample two
// pixel rows per character row to keep the art's aspect ratio correct.
const PIXELS_PER_ROW = 2;

// Quantize color channels to multiples of this to cut distinct runs.
const COLOR_STEP = 32;

function quantize(value) {
	return Math.min(255, Math.round(value / COLOR_STEP) * COLOR_STEP);
}

export async function convertToRuns(data, size, charset = "complex") {
	const maxCols = size?.width || 36;
	const maxRows = size?.height || 12;
	const chars = CHARSETS[charset] || CHARSETS.complex;

	const img = await Jimp.read(Buffer.isBuffer(data) ? data : Buffer.from(data));
	const scale = Math.min(
		maxCols / img.width,
		(maxRows * PIXELS_PER_ROW) / img.height,
	);
	const cols = Math.max(1, Math.round(img.width * scale));
	const sampleHeight = Math.max(PIXELS_PER_ROW, Math.round(img.height * scale));
	img.resize({ w: cols, h: sampleHeight });

	const { width, height, data: buf } = img.bitmap;
	const rows = [];

	for (let y = 0; y < height; y += PIXELS_PER_ROW) {
		const runs = [];
		let run = null;

		for (let x = 0; x < width; x++) {
			let r = 0;
			let g = 0;
			let b = 0;
			let a = 0;
			let n = 0;
			for (let dy = 0; dy < PIXELS_PER_ROW && y + dy < height; dy++) {
				const i = ((y + dy) * width + x) * 4;
				r += buf[i];
				g += buf[i + 1];
				b += buf[i + 2];
				a += buf[i + 3];
				n++;
			}
			r /= n;
			g /= n;
			b /= n;
			a /= n;

			let ch;
			let color = null;
			if (a < 128) {
				ch = " ";
			} else {
				const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
				ch = chars[Math.round(lum * (chars.length - 1))];
				color = `${quantize(r)},${quantize(g)},${quantize(b)}`;
			}

			if (run && run.color === color) {
				run.text += ch;
			} else {
				run = { text: ch, color };
				runs.push(run);
			}
		}
		rows.push(runs);
	}

	return { width: cols, height: rows.length, rows };
}

const WORKER_URL = new URL("./artWorker.js", import.meta.url);

let worker = null;
let nextId = 1;
const pending = new Map();

function failWorkerRequests(err) {
	worker = null;
	const callbacks = [...pending.values()];
	pending.clear();
	for (const callback of callbacks) {
		callback(err);
	}
}

function getWorker() {
	if (worker) return worker;
	let w;
	try {
		w = new Worker(WORKER_URL);
	} catch {
		return null;
	}
	w.on("message", ({ id, ok, art, error }) => {
		const callback = pending.get(id);
		if (!callback) return;
		pending.delete(id);
		if (ok) callback(null, art);
		else callback(new Error(error));
	});
	w.on("error", (err) => failWorkerRequests(err));
	w.on("exit", (code) => {
		if (worker) {
			failWorkerRequests(
				new Error(`art worker exited unexpectedly (code ${code})`),
			);
		}
	});
	worker = w;
	return w;
}

export function imgToAscii(data, options, callback) {
	const size = {
		width: options?.size?.width || 36,
		height: options?.size?.height || 12,
	};
	const charset = options?.charset || "complex";
	const w = getWorker();
	if (w) {
		const id = nextId++;
		pending.set(id, callback);
		const src = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
		const bytes = new Uint8Array(src.byteLength ?? src.length);
		bytes.set(src);
		w.postMessage({ id, data: bytes, size, charset }, [bytes.buffer]);
		return;
	}
	setImmediate(() => {
		convertToRuns(data, size)
			.then((art) => callback(null, art))
			.catch((err) => callback(err));
	});
}

export function disposeArtWorker() {
	const w = worker;
	worker = null;
	const callbacks = [...pending.values()];
	pending.clear();
	for (const callback of callbacks) {
		callback(new Error("art worker disposed"));
	}
	if (w) {
		w.removeAllListeners();
		w.terminate().catch(() => {});
	}
}
