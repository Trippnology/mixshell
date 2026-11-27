import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

// One `~` rule for every path prompt: `~` and `~/…` mean the home dir.
// `home` is injectable for tests (DEVELOPMENT.md §Testing).
export function expandHome(input, { home = homedir() } = {}) {
	const text = String(input ?? '').trim();
	return text === '~'
		? home
		: text.startsWith('~/') || text.startsWith('~\\')
			? path.join(home, text.slice(2))
			: text;
}

// Shared resolver for `-d` and the three "Go to" prompts. Returns an
// absolute path plus an optional rejection message; validation follows
// symlinks (statSync), which is what lets a linked music folder be chosen.
// `home`/`base` are injectable for tests (DEVELOPMENT.md §Testing).
export function resolveDirectoryInput(
	input,
	{ base = process.cwd(), home = homedir() } = {},
) {
	const text = String(input ?? '').trim();
	if (!text) return { path: '', error: 'Enter a directory' };

	const resolved = path.resolve(base, expandHome(text, { home }));

	let stat;
	try {
		stat = fs.statSync(resolved);
	} catch {
		return { path: resolved, error: `${text} does not exist` };
	}
	if (!stat.isDirectory())
		return { path: resolved, error: `${text} is not a directory` };
	try {
		fs.accessSync(resolved, fs.constants.R_OK);
	} catch {
		return { path: resolved, error: `${text} is not readable` };
	}
	return { path: resolved };
}

// Playlist save target (issues/057): same `~` and labelled-base rules as
// go-to, plus a typed extension is replaced with `format` (one appended
// when absent). Pure — `home`/`base` are injectable for tests.
export function resolveSavePath(
	input,
	{ format, base = process.cwd(), home = homedir() } = {},
) {
	const expanded = expandHome(input, { home });
	const ext = path.extname(expanded);
	const target = ext
		? `${expanded.slice(0, -ext.length)}.${format}`
		: `${expanded}.${format}`;
	return path.resolve(base, target);
}

// Startup fallback (issues/054): nearest readable ancestor of an unusable
// directory, with home as the last candidate. Pure — `resolve`/`home` are
// injectable so the walk is testable without touching disk.
export function fallbackDirectory(
	input,
	{ home = homedir(), resolve = resolveDirectoryInput } = {},
) {
	let candidate = String(input ?? '');
	for (;;) {
		const result = resolve(candidate, { home });
		if (!result.error) return result.path;
		const parent = path.dirname(candidate);
		if (parent === candidate) break;
		candidate = parent;
	}
	return home;
}
