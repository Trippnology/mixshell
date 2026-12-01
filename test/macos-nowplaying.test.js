import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The macOS helper is a JXA script for `osascript`; nothing here can run that
// off a Mac. What *can* run anywhere is the script's own logic: execute it in
// a vm context against a fake ObjC bridge that speaks the same documented
// forms (property access for zero-argument methods, JSExport names, string
// `long`s), driving stdin chunks, key presses and EOF through the fake run
// loop. Catches typos, ReferenceErrors and framing bugs; the bridge semantics
// themselves still need a pass on real hardware (see issues/048).

const SOURCE = readFileSync(
	new URL('../src/mediakeys/macos-nowplaying.js', import.meta.url),
	'utf8',
);
const NSNOTFOUND = '9223372036854775807';
const UTF8 = 4;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const NIL = { isNil: () => true };
const CORE_COMMANDS = [
	'playCommand',
	'pauseCommand',
	'togglePlayPauseCommand',
	'stopCommand',
	'nextTrackCommand',
	'previousTrackCommand',
];

// What the fake bridge exports for the framework's info-dict key constants.
// Unlike any string a person would type, so the script has to read `$`.
const KEYS = {
	title: 'k:title',
	artist: 'k:artist',
	album: 'k:album',
	duration: 'k:duration',
	elapsed: 'k:elapsed',
	rate: 'k:rate',
};

// Minimal NSData stand-in. Lengths and ranges come back as strings, the way
// JXA hands over C unsigned longs.
class FakeData {
	constructor(bytes) {
		this.bytes = bytes;
	}

	isNil() {
		return false;
	}

	get length() {
		return String(this.bytes.length);
	}

	subdataWithRange(range) {
		const start = Number(range.location);
		return new FakeData(
			this.bytes.subarray(start, start + Number(range.length)),
		);
	}

	rangeOfDataOptionsRange(needle, _options, range) {
		const at = this.bytes.indexOf(needle.bytes, Number(range.location));
		return {
			location: at < 0 ? NSNOTFOUND : String(at),
			length: at < 0 ? '0' : String(needle.bytes.length),
		};
	}
}

// NSData is immutable and has no append; only NSMutableData does.
class FakeMutableData extends FakeData {
	appendData(other) {
		this.bytes = Buffer.concat([this.bytes, other.bytes]);
	}
}

function run({ events = [], idle = false } = {}) {
	const classes = new Map();
	const types = new Map();
	const state = {
		imports: [],
		activationPolicies: [],
		statuses: [],
		targets: new Map(),
		disabled: new Set(),
		enabled: new Set(),
		observer: null,
		armedReads: 0,
		nowPlaying: [],
		playbackStates: [],
		sleeps: 0,
		stdout: [],
	};

	const wrap = (value) => {
		if (value === undefined) return NIL;
		if (typeof value === 'number') return { value, isNil: () => false };
		return {
			value,
			isNil: () => false,
			dataUsingEncoding: () => new FakeData(Buffer.from(value, 'utf8')),
		};
	};
	const commandCenter = new Proxy(
		{},
		{
			get(_target, prop) {
				return {
					isNil: () => false,
					addTargetAction(target, selector) {
						// MediaPlayer raises on an action that returns no
						// MPRemoteCommandHandlerStatus, killing the helper.
						if (target.types[selector][0] === 'void')
							throw new Error('Unsupported action method signature.');
						state.targets.set(selector, target.methods[selector]);
					},
					setEnabled(enabled) {
						(enabled ? state.enabled : state.disabled).add(prop);
					},
				};
			},
		},
	);
	// Resolves `methods` lazily: instances exist before the class registers.
	const instance = (name) => ({
		get methods() {
			return classes.get(name);
		},
		get types() {
			return types.get(name);
		},
	});
	const api = {
		reader: instance('MixShellStdinReader'),
		target: instance('MixShellCommandTarget'),
	};
	const recordInfo = (info) =>
		info.isNil()
			? null
			: Object.fromEntries(
					info.pairs.map(([key, value]) => [key, value.value]),
				);

	const $ = Object.assign(wrap, {
		MPMediaItemPropertyTitle: KEYS.title,
		MPMediaItemPropertyArtist: KEYS.artist,
		MPMediaItemPropertyAlbumTitle: KEYS.album,
		MPMediaItemPropertyPlaybackDuration: KEYS.duration,
		MPNowPlayingInfoPropertyElapsedPlaybackTime: KEYS.elapsed,
		MPNowPlayingInfoPropertyPlaybackRate: KEYS.rate,
		NSNotFound: NSNOTFOUND,
		NSUTF8StringEncoding: UTF8,
		NSFileHandleNotificationDataItem: 'NSFileHandleNotificationDataItem',
		NSFileHandleReadCompletionNotification:
			'NSFileHandleReadCompletionNotification',
		NSMakeRange: (location, length) => ({
			location: String(location),
			length: String(length),
		}),
		NSMutableData: {
			get data() {
				return new FakeMutableData(Buffer.alloc(0));
			},
			dataWithData: (data) => new FakeMutableData(data.bytes),
		},
		NSString: {
			alloc: {
				initWithDataEncoding: (data) => {
					try {
						return { isNil: () => false, js: utf8.decode(data.bytes) };
					} catch {
						return NIL;
					}
				},
			},
		},
		// A fresh dictionary per access, as the class method would return.
		NSMutableDictionary: {
			get dictionary() {
				return {
					isNil: () => false,
					pairs: [],
					setObjectForKey(value, key) {
						this.pairs.push([key, value]);
					},
				};
			},
		},
		NSFileHandle: {
			fileHandleWithStandardOutput: {
				writeData: (data) => state.stdout.push(Buffer.from(data.bytes)),
			},
			fileHandleWithStandardInput: {
				get readInBackgroundAndNotify() {
					state.armedReads += 1;
					return true;
				},
			},
		},
		NSNotificationCenter: {
			defaultCenter: {
				addObserverSelectorNameObject: (observer, selector) => {
					state.observer = { observer, selector };
				},
			},
		},
		NSApplication: {
			sharedApplication: {
				setActivationPolicy: (policy) => state.activationPolicies.push(policy),
			},
		},
		MPNowPlayingInfoCenter: {
			defaultCenter: {
				setNowPlayingInfo: (info) => state.nowPlaying.push(recordInfo(info)),
				setPlaybackState: (value) => state.playbackStates.push(value),
			},
		},
		MPRemoteCommandCenter: { sharedCommandCenter: commandCenter },
		NSRunLoop: {
			currentRunLoop: {
				runModeBeforeDate: () => {
					const next = events.shift();
					if (next) next(api);
					else api.feed(Buffer.alloc(0)); // EOF
					return !idle;
				},
			},
		},
		NSDate: { dateWithTimeIntervalSinceNow: (seconds) => ({ seconds }) },
		NSThread: {
			sleepForTimeInterval: () => {
				state.sleeps += 1;
			},
		},
	});
	api.notification = (bytes) => ({
		userInfo: { objectForKey: () => new FakeData(bytes) },
	});
	api.feed = (chunk) =>
		api.reader.methods['readCompleted:'](api.notification(chunk));
	api.press = (selector, event = {}) =>
		state.statuses.push(state.targets.get(selector)(event));

	const context = vm.createContext({
		$,
		ObjC: {
			import: (name) => state.imports.push(name),
			// Registered classes appear on `$`, as in the real bridge.
			registerSubclass: ({ name, methods }) => {
				classes.set(
					name,
					Object.fromEntries(
						Object.entries(methods).map(([selector, spec]) => [
							selector,
							spec.implementation,
						]),
					),
				);
				types.set(
					name,
					Object.fromEntries(
						Object.entries(methods).map(([selector, spec]) => [
							selector,
							spec.types,
						]),
					),
				);
				$[name] = { alloc: { init: instance(name) } };
			},
		},
	});
	vm.runInContext(SOURCE, context);

	const lines = Buffer.concat(state.stdout)
		.toString('utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	return { ...state, lines };
}

const state = (fields) => ({ type: 'state', ...fields });
const feed = (text) => (api) => api.feed(Buffer.from(text, 'utf8'));
const press = (selector, event) => (api) => api.press(selector, event);

describe('macOS media-key helper (issues/048)', () => {
	it('reports ready, stays out of the Dock and binds the transport keys', () => {
		const result = run();
		assert.deepEqual(result.imports, ['Cocoa', 'MediaPlayer']);
		assert.deepEqual(result.activationPolicies, [2]);
		assert.equal(result.lines[0].type, 'ready');
		assert.deepEqual([...result.targets.keys()].sort(), [
			'next:',
			'pause:',
			'play:',
			'position:',
			'previous:',
			'stop:',
			'toggle:',
		]);
		// Advertised buttons must all be ones MixShell can honour.
		assert.deepEqual(
			[...result.disabled].filter((name) => CORE_COMMANDS.includes(name)),
			[],
		);
		assert.ok(result.disabled.has('ratingCommand'));
		assert.equal(result.enabled.size, 0);
		assert.deepEqual(result.observer.selector, 'readCompleted:');
		// Armed once at start; the EOF read is not re-armed.
		assert.equal(result.armedReads, 1);
	});

	it('publishes the Now Playing card from state lines', () => {
		const track = {
			title: 'Song',
			artist: 'Artist',
			album: 'Album',
			duration: 200,
		};
		const line = (fields) =>
			feed(`${JSON.stringify(state({ ...track, ...fields }))}\n`);
		const card = (elapsed, rate) => ({
			[KEYS.title]: 'Song',
			[KEYS.artist]: 'Artist',
			[KEYS.album]: 'Album',
			[KEYS.elapsed]: elapsed,
			[KEYS.rate]: rate,
			[KEYS.duration]: 200,
		});
		const result = run({
			events: [
				line({ status: 'playing', position: 10 }),
				line({ status: 'paused', position: 30 }),
				line({ status: 'stopped', position: 30 }),
			],
		});
		assert.deepEqual(result.nowPlaying, [
			card(10, 1),
			card(30, 0),
			null,
			null, // EOF
		]);
		assert.deepEqual(result.playbackStates, [1, 2, 3, 3]);
	});

	it('forwards media keys and scrubber seeks to MixShell', () => {
		const result = run({
			events: [
				press('play:'),
				press('toggle:'),
				press('next:'),
				press('previous:'),
				press('position:', { positionTime: 42.5 }),
				press('position:', NIL),
			],
		});
		assert.deepEqual(result.lines, [
			{ type: 'ready' },
			{ type: 'command', name: 'play' },
			{ type: 'command', name: 'toggle' },
			{ type: 'command', name: 'next' },
			{ type: 'command', name: 'previous' },
			{ type: 'seek', position: 42.5 },
		]);
		// MPRemoteCommandHandlerStatusSuccess from every handler.
		assert.deepEqual(result.statuses, [0, 0, 0, 0, 0, 0]);
	});

	it('frames lines by bytes: split UTF-8, several lines and garbage per read', () => {
		const first = state({ status: 'playing', title: 'Café' });
		const second = state({ status: 'paused', title: 'Über' });
		const bytes = Buffer.from(
			`${JSON.stringify(first)}\nnot json\n${JSON.stringify(second)}\n`,
			'utf8',
		);
		// Cut inside the é (0xC3 0xA9), and again mid-line.
		const cut = bytes.indexOf(0xc3) + 1;
		const later = bytes.indexOf(Buffer.from('paused')) + 3;
		const result = run({
			events: [
				feed(bytes.subarray(0, cut)),
				feed(bytes.subarray(cut, later)),
				feed(bytes.subarray(later)),
			],
		});
		assert.deepEqual(
			result.nowPlaying.map((info) => info?.[KEYS.title]),
			['Café', 'Über', null],
		);
		assert.deepEqual(result.playbackStates, [1, 2, 3]);
		// start + one re-arm per chunk
		assert.equal(result.armedReads, 4);
	});

	it('clears the card and exits on EOF', () => {
		const result = run({
			events: [feed('{"type":"state","status":"playing","title":"Song"}\n')],
		});
		assert.deepEqual(result.lines, [{ type: 'ready' }]);
		assert.deepEqual(result.nowPlaying, [
			{
				[KEYS.title]: 'Song',
				[KEYS.artist]: '',
				[KEYS.album]: '',
				[KEYS.elapsed]: 0,
				[KEYS.rate]: 1,
			},
			null,
		]);
		assert.deepEqual(result.playbackStates, [1, 3]);
	});

	it('sleeps instead of spinning when the run loop is idle', () => {
		const result = run({
			idle: true,
			events: [feed('{"type":"state","status":"playing","title":"Song"}\n')],
		});
		assert.ok(result.sleeps >= 2);
		assert.deepEqual(result.playbackStates, [1, 3]);
	});
});
