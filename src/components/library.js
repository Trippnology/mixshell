// UI-facing surface of the media library (issues/023). The panel, views,
// drill navigation and search mechanics in the controller are live; every
// data method below is a stub until the scan/index backend lands (which
// also adds the scanProgress/scanDone events and the play log).

export const LIBRARY_VIEWS = [
	{ key: 'artists', label: 'Artists' },
	{ key: 'albums', label: 'Albums' },
	{ key: 'genres', label: 'Genres' },
	{ key: 'years', label: 'Years' },
	{ key: 'mostplayed', label: 'Most Played' },
	{ key: 'recentadded', label: 'Recently Added' },
	{ key: 'recentplayed', label: 'Recently Played' },
	{ key: 'search', label: 'Search' },
];

// Smart views: view key → Library method (the row label is the view's).
export const LIB_SMART = {
	mostplayed: 'mostPlayed',
	recentadded: 'recentlyAdded',
	recentplayed: 'recentlyPlayed',
};

export class Library {
	// [{ value, count }] grouped by 'artists' | 'albums' | 'genres' | 'years'
	groupBy() {
		return [];
	}

	// [{ path, title, artist, album, genre, year, track, duration, playCount }]
	tracksWhere() {
		return [];
	}

	search() {
		return [];
	}

	mostPlayed() {
		return [];
	}

	recentlyAdded() {
		return [];
	}

	recentlyPlayed() {
		return [];
	}

	// Backend pending (issues/023): count a play on track start.
	recordPlay() {}
}
