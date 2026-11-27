import assert from 'node:assert';

import { Config } from '../src/components/config.js';
import { DEFAULT_CONFIG } from '../src/constants.js';
import { THEMES } from '../src/ui/constants.js';

const generalView = (config) =>
	config.settingsViews.find((view) => view.key === 'general');

const generalPaths = (platform) =>
	generalView(new Config({ platform })).rows.map(([path]) => path);

describe('Config settings views (issues/048)', () => {
	it('offers the media-key toggle only where a helper is bundled', () => {
		assert.ok(generalPaths('darwin').includes('media_keys'));
		assert.ok(!generalPaths('linux').includes('media_keys'));
		assert.ok(!generalPaths('win32').includes('media_keys'));
	});

	it('labels the toggle from the setting, which starts opted out', () => {
		assert.equal(DEFAULT_CONFIG.mediaKeys, false);
		const config = new Config({ platform: 'darwin' });
		const label = () =>
			generalView(config).rows.find(([path]) => path === 'media_keys')[1];
		assert.equal(label(), 'Media Keys: OFF');
		config.set('mediaKeys', true);
		assert.equal(label(), 'Media Keys: ON');
	});

	it('exposes the auto-play-first toggle in General, on by default', () => {
		assert.equal(DEFAULT_CONFIG.play_when_first_track_queued, true);
		const config = new Config({ platform: 'linux' });
		assert.ok(generalPaths('linux').includes('auto_play_first'));
		const label = () =>
			generalView(config).rows.find(([path]) => path === 'auto_play_first')[1];
		assert.equal(label(), 'Auto-play First Queued: ON');
		config.set('play_when_first_track_queued', false);
		assert.equal(label(), 'Auto-play First Queued: OFF');
	});

	it('steps settings backward and forward, wrapping both ways', () => {
		const config = new Config({ platform: 'linux' });
		config.save = () => {}; // never write the real config file in a test
		config.set('theme', 'nord');
		assert.equal(config.step('theme', THEMES, -1), 'terminal');
		assert.equal(config.step('theme', THEMES, 1), 'nord');
		assert.equal(config.cycle('theme', THEMES), 'dracula');
		config.set('theme', THEMES[0]);
		assert.equal(config.step('theme', THEMES, -1), THEMES.at(-1));
		config.set('theme', 'not-an-option');
		assert.equal(config.step('theme', THEMES, -1), THEMES.at(-1));
		assert.equal(config.step('theme', THEMES, 1), THEMES[0]);
	});
});
