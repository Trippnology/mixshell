import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveDirectoryInput } from '../src/utils/pathInput.js';

describe('resolveDirectoryInput', () => {
	let home;
	let base;

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-home-'));
		base = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-base-'));
		fs.mkdirSync(path.join(home, 'music'));
		fs.mkdirSync(path.join(base, 'tunes'));
		fs.writeFileSync(path.join(base, 'song.mp3'), 'audio');
	});

	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
		fs.rmSync(base, { recursive: true, force: true });
	});

	it('expands a leading ~ and trims whitespace', () => {
		assert.deepStrictEqual(
			resolveDirectoryInput('  ~/music  ', { home, base }),
			{
				path: path.join(home, 'music'),
			},
		);
		assert.equal(resolveDirectoryInput('~', { home, base }).path, home);
	});

	it('resolves relative input against the labelled base', () => {
		assert.equal(
			resolveDirectoryInput('tunes', { home, base }).path,
			path.join(base, 'tunes'),
		);
		assert.equal(
			resolveDirectoryInput('../tunes', {
				home,
				base: path.join(base, 'tunes'),
			}).path,
			path.join(base, 'tunes'),
		);
	});

	it('rejects empty, missing and file paths with a named reason', () => {
		assert.match(
			resolveDirectoryInput('   ', { home, base }).error,
			/directory/i,
		);
		const missing = resolveDirectoryInput('gone', { home, base });
		assert.equal(missing.path, path.join(base, 'gone'));
		assert.match(missing.error, /gone/);
		assert.match(
			resolveDirectoryInput('song.mp3', { home, base }).error,
			/not a directory/,
		);
	});

	it('rejects unreadable directories', function () {
		if (process.getuid?.() === 0) this.skip(); // root ignores file modes
		const locked = path.join(base, 'locked');
		fs.mkdirSync(locked);
		fs.chmodSync(locked, 0o000);
		try {
			assert.match(
				resolveDirectoryInput('locked', { home, base }).error,
				/readable/,
			);
		} finally {
			fs.chmodSync(locked, 0o755);
		}
	});
});
