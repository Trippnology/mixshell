import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findFolderArt } from '../src/utils/folderArt.js';

describe('folderArt', () => {
	let root;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-folderart-'));
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('finds cover.jpg in the track directory', async () => {
		fs.writeFileSync(path.join(root, 'cover.jpg'), 'cover');
		const art = await findFolderArt(root);
		assert.ok(art);
		assert.strictEqual(art.data.toString(), 'cover');
	});

	it('matches case-insensitively', async () => {
		fs.writeFileSync(path.join(root, 'COVER.JPG'), 'cover');
		const art = await findFolderArt(root);
		assert.strictEqual(art.data.toString(), 'cover');
	});

	it('prefers cover over folder and jpg over png', async () => {
		fs.writeFileSync(path.join(root, 'folder.jpg'), 'folder');
		fs.writeFileSync(path.join(root, 'cover.png'), 'coverpng');
		const art = await findFolderArt(root);
		assert.strictEqual(art.data.toString(), 'coverpng');
	});

	it('falls back to folder.jpeg when no cover exists', async () => {
		fs.writeFileSync(path.join(root, 'folder.jpeg'), 'folderjpeg');
		const art = await findFolderArt(root);
		assert.strictEqual(art.data.toString(), 'folderjpeg');
	});

	it('ignores lookalike names, directories and artless dirs', async () => {
		fs.writeFileSync(path.join(root, 'coverart.jpg'), 'nope');
		fs.mkdirSync(path.join(root, 'cover.jpg')); // dir, not a file
		assert.strictEqual(await findFolderArt(root), null);
	});

	it('returns null instead of throwing for a missing directory', async () => {
		assert.strictEqual(await findFolderArt(path.join(root, 'gone')), null);
	});

	it('caches both hit and miss', async () => {
		fs.writeFileSync(path.join(root, 'cover.jpg'), 'cover');
		const first = await findFolderArt(root);
		const second = await findFolderArt(root);
		assert.strictEqual(first, second);
		assert.strictEqual(await findFolderArt(path.join(root, 'gone')), null);
	});
});
