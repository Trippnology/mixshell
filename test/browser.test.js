import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Browser } from '../src/components/browser.js';

function makeTree(root) {
	const files = [
		'root.mp3',
		'a/one.flac',
		'a/two.ogg',
		'a/deep/three.mp3',
		'b/four.m4a',
		'ignored.txt',
		path.join('a', '.hidden-file.mp3'),
		'.hidden-dir/nested.mp3',
	];
	for (const file of files) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), 'audio-bytes');
	}
	// Playlist containers are parse targets, not audio — never collected.
	fs.writeFileSync(path.join(root, 'setlist.m3u'), '#EXTM3U\n');
	return root;
}

function makeBrowser(root) {
	return new Browser(root);
}

describe('Browser collectAudioFiles', () => {
	let root;
	let browser;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-browser-'));
		makeTree(root);
		browser = makeBrowser(root);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('collects every audio file under the tree, depth first', async () => {
		const files = await browser.collectAudioFiles();
		assert.deepStrictEqual(
			files.map((f) => path.relative(root, f.path)),
			['a/deep/three.mp3', 'a/one.flac', 'a/two.ogg', 'b/four.m4a', 'root.mp3'],
		);
	});

	it('skips hidden files and directories', async () => {
		const files = await browser.collectAudioFiles();
		assert.ok(!files.some((f) => f.path.includes('.hidden')));
	});

	it('never collects playlist containers', async () => {
		const files = await browser.collectAudioFiles();
		assert.ok(!files.some((f) => f.path.endsWith('.m3u')));
	});

	it('collects an explicit subdirectory', async () => {
		const files = await browser.collectAudioFiles(path.join(root, 'a'));
		assert.deepStrictEqual(
			files.map((f) => path.basename(f.path)),
			['three.mp3', 'one.flac', 'two.ogg'],
		);
	});

	it('does not follow symlinks that escape the tree', async () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-out-'));
		fs.writeFileSync(path.join(outside, 'escape.mp3'), 'audio-bytes');
		fs.symlinkSync(outside, path.join(root, 'link'));
		try {
			const files = await browser.collectAudioFiles();
			assert.ok(!files.some((f) => f.path.startsWith(outside)));
			assert.ok(!files.some((f) => f.path.includes('link')));
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});

	it('returns an empty list for a tree with no audio', async () => {
		const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-empty-'));
		fs.writeFileSync(path.join(empty, 'notes.txt'), 'nope');
		try {
			assert.deepStrictEqual(await browser.collectAudioFiles(empty), []);
		} finally {
			fs.rmSync(empty, { recursive: true, force: true });
		}
	});

	it('does not fail on unreadable subdirectories', async function () {
		if (process.getuid?.() === 0) this.skip(); // root ignores file modes
		const locked = path.join(root, 'locked');
		fs.mkdirSync(locked, { recursive: true });
		fs.writeFileSync(path.join(locked, 'song.mp3'), 'audio-bytes');
		fs.chmodSync(locked, 0o000);
		try {
			const files = await browser.collectAudioFiles();
			assert.ok(!files.some((f) => f.path.startsWith(locked)));
			assert.ok(files.length > 0);
		} finally {
			fs.chmodSync(locked, 0o755);
		}
	});
});

describe('Browser navigation (issues/051)', () => {
	let root;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-browse-'));
		makeTree(root);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('lists symlinked directories as directories', () => {
		fs.symlinkSync(path.join(root, 'a'), path.join(root, 'linked'));
		const browser = makeBrowser(root);
		const linked = browser.entries.find((entry) => entry.name === 'linked');
		assert.equal(linked.isDirectory, true);
		browser.selectedIndex = browser.entries.indexOf(linked);
		assert.equal(browser.openSelected().type, 'directory');
		assert.equal(browser.currentDirectory, path.join(root, 'linked'));
	});

	it('keeps broken links as plain rows', () => {
		fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'broken'));
		const browser = makeBrowser(root);
		const broken = browser.entries.find((entry) => entry.name === 'broken');
		assert.equal(broken.isDirectory, false);
	});

	it('goBack with empty history loads the parent', () => {
		const browser = makeBrowser(path.join(root, 'a'));
		assert.equal(browser.goBack(), true);
		assert.equal(browser.currentDirectory, path.resolve(root));
		assert.deepStrictEqual(browser.history, []);
	});

	it('goBack at the filesystem root returns false', () => {
		const browser = makeBrowser(path.parse(root).root);
		assert.equal(browser.goBack(), false);
	});
});

describe('Browser.loadDirectory failures (issues/054)', () => {
	let root;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-fail-'));
		makeTree(root);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('exposes the reason and keeps the listing, cursor and history intact', () => {
		const browser = makeBrowser(path.join(root, 'a'));
		const { entries, history } = browser;
		const missing = path.join(root, 'gone');

		assert.equal(browser.loadDirectory(missing), false);
		assert.deepStrictEqual(browser.lastError, {
			path: missing,
			error: `${missing} does not exist`,
		});
		assert.equal(browser.currentDirectory, path.join(root, 'a'));
		assert.equal(browser.entries, entries);
		assert.equal(browser.selectedIndex, 0);
		assert.equal(browser.history, history);

		assert.equal(browser.loadDirectory(path.join(root, 'b')), true);
		assert.equal(browser.lastError, null);
	});
});
