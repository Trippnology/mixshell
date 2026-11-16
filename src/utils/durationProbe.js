import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import ffmpeg from '@ffmpeg-installer/ffmpeg';

// Duration prober (issues/046). The project ships the ffmpeg static
// binary (no ffprobe), but `ffmpeg -i <file>` prints the input header —
// including the `Duration:` line — to stderr before failing on the
// missing output file, which is exactly a header-length read. Never
// decodes: the process exits as soon as the header is printed.

const PROBE_TIMEOUT_MS = 10000;

// `Duration: 00:03:05.12`, the only stable marker in the banner. Locale
// independent (digits, not words).
const DURATION_LINE = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/;

const execFileP = promisify(execFile);
const defaultRun = (cmd, args) =>
	execFileP(cmd, args, { timeout: PROBE_TIMEOUT_MS });

// stderr text → seconds, or null when no usable Duration line. Exported
// for tests.
export function parseFfmpegDuration(stderr) {
	const match = String(stderr ?? '').match(DURATION_LINE);
	if (!match) return null;
	const seconds =
		Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
	return seconds > 0 ? seconds : null;
}

// One file → duration in seconds, or null (unreadable / no header).
// Never throws; `run` is injectable for tests (same contract as
// audioDevices.js probeDevice: resolves or rejects with `{ stderr }`).
// `-nostdin` is load-bearing (engines/ffmpeg.js precedent): without it
// ffmpeg consumes stdin and eats TUI keystrokes. No output file follows,
// so ffmpeg exits nonzero right after printing the header — the exec
// rejection is the expected path and carries the stderr we parse.
export async function probeDuration(filePath, { run = defaultRun } = {}) {
	let stderr = '';
	try {
		const result = await run(ffmpeg.path, ['-nostdin', '-i', filePath]);
		stderr = result?.stderr ?? '';
	} catch (err) {
		stderr = err?.stderr ?? '';
	}
	return parseFfmpegDuration(stderr);
}
