import { EDGE, OVERSCAN } from './constants.js';
import { makeEl } from './dom.js';

// Windowed lists: only a slice of rows lives in the DOM; two spacers
// (px height == rows) keep the active panel (the engine scroll container)
// at the full list height so element scrollTop clamping and edge reveals
// behave as with a fully rendered list. Selection renders re-derive the
// window and reveal via scrollIntoView; each panel's scroll listener
// re-derives the window from the panel's scrollTop and never writes it
// (no loop).
export function createListView({
	document,
	getCursor,
	setCursor,
	onSelectionChange,
	onActivate,
	activeContainer,
	getViewportBase,
}) {
	const el = makeEl(document);
	const listWindows = new Map(); // container -> { first, top, scroll, items, selRow }

	// Viewport budget in rows for a list container. Every panel spends its
	// top rows on chrome that sits above the scroll port — the pinned
	// .panel-title breadcrumb and, in the sub-screen panels (library,
	// settings — issues/024), the sub-tab row. Measured, not assumed,
	// because the view labels can wrap on narrow terminals (px == rows in
	// the engine). Each pinned chrome row costs its height plus one margin
	// row.
	function viewportRows(container) {
		let chrome = 0;
		const panel = container.closest('.panel');
		for (const selector of ['.subtabs', ':scope > .panel-title']) {
			const pinned = panel?.querySelector(selector);
			if (pinned) {
				chrome += Math.round(pinned.getBoundingClientRect().height) + 1;
			}
		}
		return Math.max(8, getViewportBase() - chrome);
	}

	function listStateFor(container) {
		let st = listWindows.get(container);
		if (!st) {
			st = { first: 0, top: 0, scroll: 0, items: null, selRow: null };
			listWindows.set(container, st);
		}
		return st;
	}

	// Rebuild the visible window into `container`. No scrollTop writes.
	function paintWindow(container, items, first) {
		const len = items.length;
		const capacity = viewportRows(container);
		const st = listStateFor(container);
		const stop = Math.min(len, first + capacity + OVERSCAN);

		const topSpacer = el('div', 'list-spacer');
		topSpacer.style.height = `${first}px`;
		container.replaceChildren(topSpacer);
		let firstRow = null;
		let selRow = null;
		for (let i = first; i < stop; i++) {
			const item = items[i];
			const row = el('div', 'list-item');
			if (i === getCursor()) {
				row.classList.add('selected');
				selRow = row;
			}
			if (item.current) row.classList.add('current');
			if (item.audio) row.classList.add('audio');
			row.appendChild(el('span', 'icon', item.icon || ''));
			row.appendChild(el('span', 'text', item.text));
			// Optional trailing detail (playlist lengths, issues/046) — its
			// own span so themes keep it at the default text colour while
			// the row paints current/audio green.
			if (item.suffix) row.appendChild(el('span', 'suffix', item.suffix));
			row.addEventListener('click', () => {
				if (getCursor() === i) return;
				setCursor(i);
				onSelectionChange();
			});
			// Double-click (issues/044): termdom synthesizes dblclick from the
			// terminal's mouse reports (same point, same button, 500ms), carrying
			// the SGR modifier bits for the Alt+double-click queue variants.
			row.addEventListener('dblclick', (e) => {
				onActivate(e);
			});
			container.appendChild(row);
			if (!firstRow) firstRow = row;
		}
		const bottomSpacer = el('div', 'list-spacer');
		bottomSpacer.style.height = `${Math.max(0, len - stop)}px`;
		container.appendChild(bottomSpacer);

		st.first = first;
		st.items = items; // scroll reslicing reuses this (no per-event re-map)
		st.selRow = selRow;
		// Layout flushes on demand in TermDOM, so this reads fresh geometry.
		// The selected row sits at list offset `selected` regardless of the
		// window (topSpacer stands in for the rows above), so list offset ==
		// item index; `top` anchors the list inside its scrolling panel.
		const scroller = container.parentElement;
		const anchor = firstRow || topSpacer.nextSibling || container;
		st.top =
			anchor.getBoundingClientRect().top -
			scroller.getBoundingClientRect().top +
			scroller.scrollTop -
			first;
		// Baseline the scroll listener measures movement from.
		st.scroll = scroller.scrollTop;
	}

	// Window start for a scroll offset, decode-style: OVERSCAN rows above
	// the port top, clamped to the list. Shared by the scroll listener and
	// render's post-reveal clamp.
	function windowForScroll(st, container, scroll) {
		const maxFirst = Math.max(0, st.items.length - viewportRows(container));
		return Math.max(
			0,
			Math.min(maxFirst, Math.floor(scroll - st.top) - OVERSCAN),
		);
	}

	// Selection-driven render: keep the selection at least EDGE rows inside
	// the window, then let the engine reveal the row in the panel scroller.
	function render(container, items) {
		const selected = getCursor();
		const capacity = viewportRows(container);
		const len = items.length;
		const st = listStateFor(container);
		const maxFirst = Math.max(0, len - capacity);
		let first = Math.min(st.first, maxFirst);
		if (len > capacity) {
			if (selected < first + EDGE) {
				first = Math.max(0, selected - EDGE);
			} else if (selected > first + capacity - 1 - EDGE) {
				first = Math.min(maxFirst, selected - capacity + 1 + EDGE);
			}
		}
		paintWindow(container, items, first);
		st.selRow?.scrollIntoView({ block: 'nearest' });
		// The edge logic counts from the window, the reveal from the port:
		// with the cursor pinned at the port bottom the engine will not
		// scroll as far as the window grew, leaving rows [scrollTop, first)
		// unpainted. The reveal's own offset is final (sync scrollTop
		// setter, read after write), so re-derive the window from it, as the
		// scroll listener would have.
		const revealed = container.parentElement.scrollTop;
		if (first > revealed) {
			paintWindow(container, items, windowForScroll(st, container, revealed));
		}
		// The reveal scrolls; re-settle so it isn't read as user movement.
		st.scroll = container.parentElement.scrollTop;
	}

	// Scroll-driven render. The engine applies the offset synchronously in the
	// scrollTop setter and dispatches scroll after the paint, so scrollTop is
	// final here — no microtask. Element scroll does not bubble (only the
	// document's), hence one listener per scroll container; the .panel-scroll
	// wrappers are static markup, so nothing rebinds on tab switch. Reads
	// scrollTop only. Items come from the last paintWindow; data changes go
	// through render(). The listener reads the list's parent as the
	// scroller, which is the .panel-scroll wrapper in every list-bearing
	// panel.
	document.querySelectorAll('.panel-scroll').forEach((scrollEl) => {
		scrollEl.addEventListener('scroll', () => {
			const container = activeContainer();
			if (!container) return;
			const st = listWindows.get(container);
			if (!st?.items) return;
			const scroller = container.parentElement;
			if (scroller.scrollTop === st.scroll) return;
			st.scroll = scroller.scrollTop; // settle even without a repaint
			const first = windowForScroll(st, container, scroller.scrollTop);
			if (first !== st.first) {
				paintWindow(container, st.items, first);
			}
		});
	});

	// Cursor-only navigation reuses the rows painted by the last render.
	// Panel renderers (Library) build rows from SQLite; rebuilding them on
	// every held arrow key stalls the TUI and the audio thread (issues/053
	// follow-up). Data changes still go through render(), which refreshes
	// these items.
	function activeList() {
		const container = activeContainer();
		const st = container && listWindows.get(container);
		return st?.items ? { container, st } : null;
	}

	function selectBy(delta) {
		const hit = activeList();
		if (!hit || hit.st.items.length === 0) return;
		const len = hit.st.items.length;
		setCursor((getCursor() + delta + len) % len);
		render(hit.container, hit.st.items);
	}

	function selectAt(index) {
		const hit = activeList();
		if (!hit || hit.st.items.length === 0) return;
		setCursor(Math.min(Math.max(0, index), hit.st.items.length - 1));
		render(hit.container, hit.st.items);
	}

	return { render, selectBy, selectAt };
}
