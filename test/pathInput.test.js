import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
	expandHome,
	fallbackDirectory,
	resolveDirectoryInput,
	resolveSavePath,
} from '../src/utils/pathInput.js';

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

describe('resolveSavePath (issues/057)', () => {
	it('uses the same ~ rule as go-to', () => {
		assert.equal(expandHome('~/lists', { home: '/home/u' }), '/home/u/lists');
		assert.equal(
			resolveSavePath('~/lists/trip.txt', {
				format: 'm3u',
				home: '/home/u',
				base: '/elsewhere',
			}),
			'/home/u/lists/trip.m3u',
		);
		assert.equal(
			resolveSavePath('~', { format: 'pls', home: '/home/u' }),
			'/home/u.pls',
		);
	});

	it('resolves relative paths against the labelled base', () => {
		assert.equal(
			resolveSavePath('lists/trip.txt', {
				format: 'm3u',
				base: '/music',
				home: '/home/u',
			}),
			'/music/lists/trip.m3u',
		);
	});

	it('replaces a typed extension, appends when absent, keeps the configured one', () => {
		const opts = { base: '/music', home: '/home/u' };
		assert.equal(
			resolveSavePath('trip.txt', { ...opts, format: 'm3u' }),
			'/music/trip.m3u',
		);
		assert.equal(
			resolveSavePath('trip.m3u8', { ...opts, format: 'pls' }),
			'/music/trip.pls',
		);
		assert.equal(
			resolveSavePath('trip', { ...opts, format: 'm3u' }),
			'/music/trip.m3u',
		);
		assert.equal(
			resolveSavePath('trip.m3u', { ...opts, format: 'm3u' }),
			'/music/trip.m3u',
		);
	});
});

describe('fallbackDirectory (issues/054)', () => {
	it('walks ancestors and stops at the first usable one', () => {
		const seen = [];
		const resolve = (candidate) => {
			seen.push(candidate);
			return candidate === '/mnt'
				? { path: candidate }
				: { path: candidate, error: `${candidate} does not exist` };
		};
		assert.equal(
			fallbackDirectory('/mnt/nas/music', { home: '/home/u', resolve }),
			'/mnt',
		);
		assert.deepStrictEqual(seen, ['/mnt/nas/music', '/mnt/nas', '/mnt']);
	});

	it('ends at home when no ancestor is usable, or is itself the ancestor', () => {
		const never = () => ({ error: 'does not exist' });
		assert.equal(
			fallbackDirectory('/mnt/nas/music', { home: '/home/u', resolve: never }),
			'/home/u',
		);
		const exists = (candidate) =>
			candidate === '/home/u' ? { path: candidate } : { error: 'gone' };
		assert.equal(
			fallbackDirectory('/home/u/gone', { home: '/home/u', resolve: exists }),
			'/home/u',
		);
	});

	it('finds the nearest existing ancestor on disk', () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-fallback-'));
		try {
			assert.equal(
				fallbackDirectory(path.join(base, 'gone', 'deeper'), { home: '/' }),
				base,
			);
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});
});
