import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeEl } from '../src/ui/dom.js';
import { createOnboarding } from '../src/ui/onboarding.js';

// Headless dialog: only the DOM surface onboarding touches. Same approach
// used to verify the state machine for issues/041.
function fakeNode(tag) {
	const node = {
		tagName: tag.toUpperCase(),
		className: '',
		textContent: '',
		children: [],
		classes: new Set(),
		open: false,
		append(...nodes) {
			this.children.push(...nodes);
		},
		appendChild(child) {
			this.children.push(child);
			return child;
		},
		replaceChildren(...nodes) {
			this.children = nodes;
		},
		hasAttribute(name) {
			return name === 'open' && this.open;
		},
		showModal() {
			this.open = true;
		},
		close() {
			this.open = false;
		},
	};
	node.classList = { add: (name) => node.classes.add(name) };
	return node;
}

function setup({ startDirectory, mediaDirectory }) {
	const document = { createElement: fakeNode, body: fakeNode('body') };
	const config = {
		data: { mediaDirectory },
		get(key) {
			return this.data[key];
		},
		set(key, value) {
			this.data[key] = value;
		},
		save() {},
	};
	const finished = [];
	const onboarding = createOnboarding({
		document,
		el: makeEl(document),
		config,
		log() {},
		onFinished: (result) => finished.push(result),
		startDirectory,
		home: mediaDirectory,
		listDevices: async () => [],
	});
	const dialog = document.body.children[0];
	return {
		onboarding,
		config,
		finished,
		title: dialog.children[0],
		sub: dialog.children[1],
		body: dialog.children[2],
		hint: dialog.children[3],
	};
}

function type(onboarding, text) {
	for (const ch of text) onboarding.key({ key: ch });
}

describe('Onboarding directory picker (issues/051)', () => {
	let home;
	let music;

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'mixshell-onboard-home-'));
		music = path.join(home, 'music');
		fs.mkdirSync(music);
	});

	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('opens at the launch directory with the cursor on "This folder"', () => {
		const ui = setup({ startDirectory: music, mediaDirectory: home });
		ui.onboarding.start();
		assert.equal(ui.sub.textContent, music);
		assert.ok(ui.body.children[0].classes.has('selected'));
		assert.equal(ui.body.children[0].children[1].textContent, 'This folder/');
		// -d alone saves nothing.
		assert.equal(ui.config.get('mediaDirectory'), home);
		ui.onboarding.key({ key: 'Enter' });
		assert.equal(ui.config.get('mediaDirectory'), music);
		assert.equal(ui.title.textContent, 'Scan into the library?');
	});

	it('opens at $HOME with a notice for an unusable launch directory', () => {
		const missing = path.join(home, 'gone');
		const ui = setup({ startDirectory: missing, mediaDirectory: home });
		ui.onboarding.start();
		assert.match(ui.sub.textContent, new RegExp(`${missing} does not exist`));
		assert.match(ui.sub.textContent, new RegExp(`showing ${home}`));
	});

	it('opens at $HOME without a launch directory', () => {
		const ui = setup({ mediaDirectory: home });
		ui.onboarding.start();
		assert.equal(ui.sub.textContent, home);
	});

	it('g confirms a typed directory through confirmDir', () => {
		const ui = setup({ mediaDirectory: home });
		ui.onboarding.start();
		ui.onboarding.key({ key: 'g' });
		assert.match(ui.sub.textContent, /Go to \(from/);
		assert.match(ui.hint.textContent, /Esc cancel/);
		// Shortcut letters and digits insert text instead of firing actions.
		ui.onboarding.key({ key: 'q' });
		assert.match(ui.sub.textContent, /q▌/);
		ui.onboarding.key({ key: 'Backspace' });
		type(ui.onboarding, music);
		ui.onboarding.key({ key: 'Enter' });
		assert.equal(ui.config.get('mediaDirectory'), music);
		assert.equal(ui.title.textContent, 'Scan into the library?');
	});

	it('g rejects a bad path, keeps the prompt, then Esc cancels', () => {
		const ui = setup({ mediaDirectory: home });
		ui.onboarding.start();
		ui.onboarding.key({ key: 'g' });
		type(ui.onboarding, path.join(home, 'nope'));
		ui.onboarding.key({ key: 'Enter' });
		assert.match(ui.sub.textContent, /Go to \(from/);
		assert.match(ui.sub.textContent, /does not exist/);
		assert.equal(
			ui.title.textContent,
			'Welcome to MixShell — where is your music?',
		);
		assert.equal(ui.config.get('mediaDirectory'), home);
		ui.onboarding.key({ key: 'Escape' });
		assert.equal(ui.sub.textContent, home);
		assert.equal(ui.config.get('mediaDirectory'), home);
	});

	it('"This folder" confirms the current directory after navigation', () => {
		const ui = setup({ mediaDirectory: home });
		ui.onboarding.start();
		ui.onboarding.key({ key: 'ArrowDown' }); // ..
		ui.onboarding.key({ key: 'ArrowDown' }); // music/
		ui.onboarding.key({ key: 'ArrowRight' }); // open folder
		assert.equal(ui.sub.textContent, music);
		ui.onboarding.key({ key: 'Home' }); // "This folder"
		ui.onboarding.key({ key: 'Enter' });
		assert.equal(ui.config.get('mediaDirectory'), music);
		assert.equal(ui.title.textContent, 'Scan into the library?');
	});
});
