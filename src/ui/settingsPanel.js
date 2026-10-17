import { createSubtabs } from './subtabs.js';

// Settings panel (issues/024): the Library panel's sub-screen pattern
// applied to settings. Views + rows come from Config's settingsViews
// getter; labels interpolate config values, so every render re-maps them.
export function createSettingsPanel({
	config,
	els,
	el,
	getCursor,
	setCursor,
	renderList,
}) {
	const subtabs = createSubtabs({
		views: config.settingsViews,
		el,
		mount: els.settingsSubtabs,
		onChange: () => {
			setCursor(0);
			render();
		},
	});

	// Fresh each call: view labels are static, but row labels interpolate
	// config values, so cycled values show up on the next render.
	function activeView() {
		return config.settingsViews[subtabs.active()];
	}

	function render() {
		subtabs.render();
		els.settingsPath.textContent = `Settings › ${activeView().label}`;
		renderList(els.settingsList, rows());
	}

	// Rows are [path, label] pairs; the label is what the list shows.
	function rows() {
		return activeView().rows.map(([, name]) => ({ icon: '·', text: name }));
	}

	return {
		render,
		rows,
		// Path of the row under the cursor — applySetting keys on it.
		selectedPath: () => activeView().rows[getCursor()]?.[0],
		cycleView: (delta) => subtabs.cycle(delta),
	};
}
