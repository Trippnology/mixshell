import assert from 'node:assert';

import { Config } from '../src/components/config.js';
import { DEFAULT_CONFIG } from '../src/constants.js';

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
});
