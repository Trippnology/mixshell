import { pathToFileURL } from 'node:url';

import { DBG } from '../utils/debug.js';

const MPRIS_BUS_NAME = 'org.mpris.MediaPlayer2.mixshell';
const MPRIS_OBJECT_PATH = '/org/mpris/MediaPlayer2';
const ROOT_IFACE = 'org.mpris.MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const TRACK_ID_BASE = '/com/trippnology/mixshell/Track';

// Repeat mode (issues/037) ↔ MPRIS LoopStatus.
const LOOP_STATUS = { off: 'None', all: 'Playlist', one: 'Track' };
const LOOP_TO_MODE = { None: 'off', Playlist: 'all', Track: 'one' };

const trackIdFor = (index) => `${TRACK_ID_BASE}/${Math.max(0, index)}`;

// Pure mapping of the current playlist track + parsed metadata to the
// MPRIS Metadata property's members (plain values — the interface getter
// wraps them in D-Bus Variants). Exported for tests.
export function buildMetadata(metadata, track, currentIndex) {
	return {
		trackId: trackIdFor(currentIndex),
		lengthUs: secondsToUs(metadata?.duration || 0),
		title: metadata?.title || track?.name || '',
		artists: metadata?.artist ? [metadata.artist] : [],
		album: metadata?.album || '',
		url: track?.path ? pathToFileURL(track.path).href : '',
	};
}

function secondsToUs(seconds) {
	return BigInt(Math.round(seconds * 1e6));
}

// Linux desktop integration (issues/029): owns the MPRIS2 well-known bus
// name, exposes Root + Player interfaces and pushes PropertiesChanged as
// Player/Playlist state moves. Every failure path is graceful — one debug
// line and a null return; MixShell runs exactly as without it.
//
// dbus-next declares its service members with a decorator API that needs a
// Babel plugin; instead we use its official non-decorator surface,
// `Interface.configureMembers()` (the class defines plain methods/getters
// and members are registered in one static call).
export async function startMpris({ player, playlist, quit }) {
	if (process.platform !== 'linux') {
		DBG('mpris: skipped (not linux)');
		return null;
	}

	let dbus;
	try {
		const mod = await import('dbus-next');
		dbus = mod.default ?? mod;
	} catch {
		DBG('mpris: dbus-next not installed — desktop integration disabled');
		return null;
	}

	const { Interface, ACCESS_READ, ACCESS_READWRITE } = dbus.interface;
	const { Variant } = dbus;

	let bus;
	try {
		bus = dbus.sessionBus();
	} catch (error) {
		DBG(`mpris: no session bus (${error?.message}) — disabled`);
		return null;
	}
	// A dead session bus (desktop logout) must never take the player down —
	// swallow into the debug log instead of the unhandled-'error' crash.
	bus.on('error', (error) => DBG(`mpris: bus error: ${error?.message}`));

	class MprisRoot extends Interface {
		get CanQuit() {
			return true;
		}
		get CanRaise() {
			return false;
		}
		get HasTrackList() {
			return false;
		}
		get Identity() {
			return 'MixShell';
		}
		get DesktopEntry() {
			return 'mixshell';
		}
		get SupportedUriSchemes() {
			return ['file'];
		}
		get SupportedMimeTypes() {
			return [];
		}
		Raise() {
			// Terminal app: nothing to raise.
		}
		Quit() {
			quit?.();
		}
	}
	MprisRoot.configureMembers({
		methods: {
			Raise: { inSignature: '', outSignature: '' },
			Quit: { inSignature: '', outSignature: '' },
		},
		properties: {
			CanQuit: { signature: 'b', access: ACCESS_READ },
			CanRaise: { signature: 'b', access: ACCESS_READ },
			HasTrackList: { signature: 'b', access: ACCESS_READ },
			Identity: { signature: 's', access: ACCESS_READ },
			DesktopEntry: { signature: 's', access: ACCESS_READ },
			SupportedUriSchemes: { signature: 'as', access: ACCESS_READ },
			SupportedMimeTypes: { signature: 'as', access: ACCESS_READ },
		},
	});

	class MprisPlayer extends Interface {
		get PlaybackStatus() {
			return player.isPlaying
				? player.isPaused
					? 'Paused'
					: 'Playing'
				: 'Stopped';
		}
		get LoopStatus() {
			return LOOP_STATUS[playlist.repeat] ?? 'None';
		}
		set LoopStatus(value) {
			const mode = LOOP_TO_MODE[value];
			if (mode) {
				playlist.setRepeat(mode);
			}
		}
		get Shuffle() {
			return Boolean(playlist.shuffle);
		}
		set Shuffle(value) {
			if (Boolean(value) !== Boolean(playlist.shuffle)) {
				playlist.toggleShuffle();
			}
		}
		get Metadata() {
			const meta = buildMetadata(
				player.metadata,
				playlist.current,
				playlist.currentIndex,
			);
			const entry = {
				'mpris:trackid': new Variant('o', meta.trackId),
				'mpris:length': new Variant('x', meta.lengthUs),
			};
			if (meta.title) entry['xesam:title'] = new Variant('s', meta.title);
			if (meta.artists.length > 0) {
				entry['xesam:artist'] = new Variant('as', meta.artists);
			}
			if (meta.album) entry['xesam:album'] = new Variant('s', meta.album);
			if (meta.url) entry['xesam:url'] = new Variant('s', meta.url);
			return entry;
		}
		get Volume() {
			return player.muted ? 0 : player.volume;
		}
		set Volume(value) {
			const level = Number(value);
			if (Number.isFinite(level)) {
				player.setVolume(Math.max(0, Math.min(1, level)));
			}
		}
		get Position() {
			return secondsToUs(player.position || 0);
		}
		Play() {
			player.play();
		}
		Pause() {
			player.pause();
		}
		PlayPause() {
			player.togglePlayPause();
		}
		Stop() {
			player.stop();
		}
		Next() {
			player.next();
		}
		Previous() {
			player.previous();
		}
		Seek(offsetUs) {
			player.seek(player.position + Number(offsetUs) / 1e6);
		}
		SetPosition(trackId, positionUs) {
			if (trackId !== trackIdFor(playlist.currentIndex)) return;
			player.seek(Number(positionUs) / 1e6);
		}
		Seeked(positionUs) {
			return positionUs;
		}
	}
	MprisPlayer.configureMembers({
		methods: {
			Play: { inSignature: '', outSignature: '' },
			Pause: { inSignature: '', outSignature: '' },
			PlayPause: { inSignature: '', outSignature: '' },
			Stop: { inSignature: '', outSignature: '' },
			Next: { inSignature: '', outSignature: '' },
			Previous: { inSignature: '', outSignature: '' },
			Seek: { inSignature: 'x', outSignature: '' },
			SetPosition: { inSignature: 'ox', outSignature: '' },
		},
		properties: {
			PlaybackStatus: { signature: 's', access: ACCESS_READ },
			LoopStatus: { signature: 's', access: ACCESS_READWRITE },
			Shuffle: { signature: 'b', access: ACCESS_READWRITE },
			Metadata: { signature: 'a{sv}', access: ACCESS_READ },
			Volume: { signature: 'd', access: ACCESS_READWRITE },
			Position: { signature: 'x', access: ACCESS_READ },
			// Position has no change signal by spec — clients poll it and the
			// Seeked signal covers discontinuities.
			Rate: { signature: 'd', access: ACCESS_READ },
			CanGoNext: { signature: 'b', access: ACCESS_READ },
			CanGoPrevious: { signature: 'b', access: ACCESS_READ },
			CanPlay: { signature: 'b', access: ACCESS_READ },
			CanPause: { signature: 'b', access: ACCESS_READ },
			CanSeek: { signature: 'b', access: ACCESS_READ },
			CanControl: { signature: 'b', access: ACCESS_READ },
		},
		signals: {
			Seeked: { signature: 'x' },
		},
	});

	// Fixed-rate player; these capabilities never change while running.
	const FIXED = {
		Rate: 1.0,
		CanGoNext: true,
		CanGoPrevious: true,
		CanPlay: true,
		CanPause: true,
		CanSeek: true,
		CanControl: true,
	};
	for (const [name, value] of Object.entries(FIXED)) {
		Object.defineProperty(MprisPlayer.prototype, name, { get: () => value });
	}

	const push = (...names) =>
		Interface.emitPropertiesChanged(
			playerIface,
			Object.fromEntries(names.map((name) => [name, playerIface[name]])),
		);

	// Export interfaces BEFORE claiming the name: desktop media-key daemons
	// react to the name appearing and introspect immediately — a name with
	// no interfaces yet can get cached as a broken player and never retried.
	const rootIface = new MprisRoot(ROOT_IFACE);
	const playerIface = new MprisPlayer(PLAYER_IFACE);
	bus.export(MPRIS_OBJECT_PATH, rootIface);
	bus.export(MPRIS_OBJECT_PATH, playerIface);

	let nameReply;
	try {
		nameReply = await bus.requestName(
			MPRIS_BUS_NAME,
			dbus.NameFlag.DO_NOT_QUEUE,
		);
	} catch (error) {
		DBG(`mpris: bus name request failed (${error?.message}) — disabled`);
		bus.disconnect();
		return null;
	}
	if (nameReply !== dbus.RequestNameReply.PRIMARY_OWNER) {
		DBG('mpris: bus name already owned (another MixShell?) — disabled');
		bus.disconnect();
		return null;
	}

	// State out: push PropertiesChanged so media-key apps and playerctl see
	// changes without polling. Listeners live until the process exits (the
	// only close() callers — shutdown and tests — exit right after).
	player.on('play', () => {
		push('PlaybackStatus', 'Metadata');
		playerIface.Seeked(secondsToUs(player.position || 0));
	});
	player.on('pause', () => push('PlaybackStatus'));
	player.on('resume', () => push('PlaybackStatus'));
	player.on('stop', () => push('PlaybackStatus'));
	player.on('metadataUpdate', () => push('Metadata'));
	player.on('volumeChange', () => push('Volume'));
	player.on('muteChange', () => push('Volume'));
	player.on('seek', (seconds) => playerIface.Seeked(secondsToUs(seconds)));
	playlist.on('repeatToggled', () => push('LoopStatus'));
	playlist.on('shuffleToggled', () => push('Shuffle'));

	DBG(`mpris: serving ${MPRIS_BUS_NAME} on ${MPRIS_OBJECT_PATH}`);
	return {
		close() {
			// Stop inbound processing before closing the socket: the daemon
			// still announces the released name on the dying connection, and
			// dbus-next's handler tries to answer over the closed stream —
			// an uncaught async throw. _connection is private API of the
			// library; re-check when upgrading dbus-next.
			bus._connection?.removeAllListeners('message');
			bus.disconnect();
		},
	};
}
