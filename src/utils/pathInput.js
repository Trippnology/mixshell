import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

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

	const expanded =
		text === '~'
			? home
			: text.startsWith('~/') || text.startsWith('~\\')
				? path.join(home, text.slice(2))
				: text;
	const resolved = path.resolve(base, expanded);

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
