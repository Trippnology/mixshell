import assert from 'node:assert/strict';

import { Config } from '../src/components/config.js';
import { createSettingsPanel } from '../src/ui/settingsPanel.js';

// Headless settings panel: only the DOM surface createSubtabs touches.
const fakeNode = () => ({
	dataset: {},
	textContent: '',
	appendChild() {},
	addEventListener() {},
	classList: { toggle() {} },
});

function setup({ devices, audioDevice = null }) {
	let cursor = 0;
	const messages = [];
	const reset = [];
	const config = new Config({ platform: 'linux' });
	config.save = () => {}; // never write the real config file in a test
	config.set('audioDevice', audioDevice);
	const panel = createSettingsPanel({
		config,
		library: {},
		analyzer: {},
		els: {
			settingsSubtabs: fakeNode(),
			settingsPath: fakeNode(),
			settingsList: fakeNode(),
		},
		el: fakeNode,
		getCursor: () => cursor,
		setCursor: (index) => {
			cursor = index;
		},
		showMessage: (message) => messages.push(message),
		hideMessage() {},
		confirm: { isOpen: () => false, cancel() {} },
		refreshShortcuts() {},
		renderList() {},
		applyTheme() {},
		runOnboarding() {},
		onMediaDirectoryChanged() {},
		onArtStyleChanged() {},
		startVisualizer() {},
		listDevices: async () => devices,
		resetProbe: (id) => reset.push(id),
	});
	const flush = () => new Promise((resolve) => setImmediate(resolve));
	return {
		panel,
		config,
		messages,
		reset,
		rows: () => panel.rows(),
		setCursor: (index) => {
			cursor = index;
		},
		flush,
	};
}

describe('Settings output-device list (issue 058)', () => {
	it('lists devices on Enter, applies the chosen one, then leaves the list', async () => {
		const ctx = setup({
			devices: [
				{ id: 'pulse:one', name: 'Speakers' },
				{ id: 'hw:CARD=X,DEV=0', name: 'Headphones' },
			],
		});
		ctx.panel.render();
		ctx.panel.applySelected(); // Enter on the device row
		assert.deepEqual(ctx.rows(), [
			{ icon: ' ', text: 'Listing output devices…' },
		]);
		assert.ok(ctx.panel.isDeviceList());
		await ctx.flush();
		assert.deepEqual(
			ctx.rows().map((row) => row.text),
			['Default (system output)', 'Speakers', 'Headphones'],
		);

		ctx.setCursor(2);
		ctx.panel.chooseDevice();
		assert.equal(ctx.config.get('audioDevice'), 'hw:CARD=X,DEV=0');
		assert.deepEqual(ctx.reset, ['hw:CARD=X,DEV=0']);
		assert.equal(ctx.messages.at(-1), 'Output device: Headphones (next play)');
		assert.equal(ctx.panel.isDrilled(), false);
		assert.ok(ctx.rows()[0].text.startsWith('Output device:'));
	});

	it('keeps a stored but disconnected device visible for re-picking', async () => {
		const ctx = setup({
			devices: [{ id: 'pulse:one', name: 'Speakers' }],
			audioDevice: 'hw:CARD=OLD,DEV=0',
		});
		ctx.panel.render();
		ctx.panel.applySelected();
		await ctx.flush();
		assert.equal(ctx.rows().at(-1).text, 'hw:CARD=OLD,DEV=0 (not connected)');

		ctx.setCursor(ctx.rows().length - 1);
		ctx.panel.chooseDevice();
		assert.equal(ctx.config.get('audioDevice'), 'hw:CARD=OLD,DEV=0');
		assert.deepEqual(ctx.reset, ['hw:CARD=OLD,DEV=0']);
		assert.equal(ctx.panel.isDrilled(), false);
	});

	it('steps backward with ← without opening the list', async () => {
		const ctx = setup({
			devices: [
				{ id: 'pulse:one', name: 'Speakers' },
				{ id: 'hw:CARD=X,DEV=0', name: 'Headphones' },
			],
		});
		ctx.panel.render();
		assert.equal(ctx.panel.applySelected(-1), true);
		assert.equal(ctx.panel.isDrilled(), false);
		await ctx.flush();
		assert.equal(ctx.config.get('audioDevice'), 'hw:CARD=X,DEV=0');
		assert.equal(ctx.messages.at(-1), 'Output device: Headphones (next play)');

		// Action rows ignore arrows: ← reports "not stepped" so the
		// controller keeps its Back/no-op meaning there.
		ctx.setCursor(1);
		assert.equal(ctx.panel.applySelected(-1), false);
	});
});
