// MixShell media-key helper for macOS (issues/048).
//
// Run by `osascript -l JavaScript` from src/components/mediakeys.js. It only
// uses the public MediaPlayer framework — MPNowPlayingInfoCenter publishes the
// Now Playing card, MPRemoteCommandCenter receives the F7–F9 keys and Control
// Center commands — so there is nothing to compile and no private API to
// re-verify after each macOS release.
//
// Protocol (newline-delimited JSON over stdio), MixShell → helper:
//   {"type":"state","status":"playing|paused|stopped","position":<s>,
//    "duration":<s>,"title":"…","artist":"…","album":"…"}   whole snapshot
// helper → MixShell:
//   {"type":"ready"}
//   {"type":"command","name":"play|pause|toggle|stop|next|previous"}
//   {"type":"seek","position":<seconds>}
// EOF on stdin means MixShell has quit: clear the card and exit.
//
// Written against the documented JXA ObjC-bridge forms only (property access
// for zero-argument methods, JSExport names for the rest, target/action
// instead of blocks) because this file can't be exercised off macOS. The
// framework's own key constants (`$.MPMediaItemPropertyTitle`, …) are used
// as-is: their exported strings are easy to get wrong and a wrong key fails
// silently, so there are no hand-typed fallbacks. Syntax likewise stays
// plain — no `?.` or `??`, which the system JavaScriptCore of macOS 10.15
// (Node 22's floor) predates.
//
// JXA quirk to keep in mind while editing: C `long`/`unsigned long` results
// come back as JS strings, hence every `Number(...)` below.

// NSApplicationActivationPolicyProhibited
const PROHIBITED = 2;
// MPNowPlayingPlaybackState (0 is Unknown)
const PLAYING = 1;
const PAUSED = 2;
const STOPPED = 3;
// MPRemoteCommandHandlerStatusSuccess
const SUCCESS = 0;

function main() {
	ObjC.import('Cocoa');
	ObjC.import('MediaPlayer');

	const out = $.NSFileHandle.fileHandleWithStandardOutput;
	const input = $.NSFileHandle.fileHandleWithStandardInput;
	const center = $.MPNowPlayingInfoCenter.defaultCenter;
	const commands = $.MPRemoteCommandCenter.sharedCommandCenter;
	const newline = $('\n').dataUsingEncoding($.NSUTF8StringEncoding);
	const track = {
		status: 'stopped',
		position: 0,
		duration: 0,
		title: '',
		artist: '',
		album: '',
	};
	let running = true;
	// Raw bytes of the stdin line(s) not yet terminated.
	let buffer = $.NSMutableData.data;

	function emit(message) {
		const line = $(`${JSON.stringify(message)}\n`);
		out.writeData(line.dataUsingEncoding($.NSUTF8StringEncoding));
	}

	// Mirror MixShell's state onto the Now Playing card. Stopped means no
	// card, which hands the media keys back to whichever app played last.
	function publish() {
		if (track.status === 'stopped') {
			center.setNowPlayingInfo($());
			center.setPlaybackState(STOPPED);
			return;
		}
		const info = $.NSMutableDictionary.dictionary;
		info.setObjectForKey($(track.title), $.MPMediaItemPropertyTitle);
		info.setObjectForKey($(track.artist), $.MPMediaItemPropertyArtist);
		info.setObjectForKey($(track.album), $.MPMediaItemPropertyAlbumTitle);
		info.setObjectForKey(
			$(track.position),
			$.MPNowPlayingInfoPropertyElapsedPlaybackTime,
		);
		// The rate lets the system advance the scrubber between updates.
		info.setObjectForKey(
			$(track.status === 'playing' ? 1 : 0),
			$.MPNowPlayingInfoPropertyPlaybackRate,
		);
		if (track.duration > 0)
			info.setObjectForKey(
				$(track.duration),
				$.MPMediaItemPropertyPlaybackDuration,
			);
		center.setNowPlayingInfo(info);
		center.setPlaybackState(track.status === 'playing' ? PLAYING : PAUSED);
	}

	// MixShell sends whole snapshots, so a state line is simply the new
	// track record.
	function apply(message) {
		if (!message) return;
		if (message.type !== 'state') return;
		delete message.type;
		Object.assign(track, message);
		publish();
	}

	// Split on newline *bytes* before decoding, so a chunk that ends mid
	// UTF-8 sequence can't corrupt a title.
	function drain() {
		for (;;) {
			const total = Number(buffer.length);
			const range = buffer.rangeOfDataOptionsRange(
				newline,
				0,
				$.NSMakeRange(0, total),
			);
			const end = Number(range.location);
			if (end === Number($.NSNotFound)) return;
			const line = buffer.subdataWithRange($.NSMakeRange(0, end));
			buffer = $.NSMutableData.dataWithData(
				buffer.subdataWithRange($.NSMakeRange(end + 1, total - end - 1)),
			);
			const text = $.NSString.alloc.initWithDataEncoding(
				line,
				$.NSUTF8StringEncoding,
			);
			if (text.isNil()) continue;
			try {
				apply(JSON.parse(text.js));
			} catch {
				// Not JSON: ignore the line, keep the helper alive.
			}
		}
	}

	ObjC.registerSubclass({
		name: 'MixShellStdinReader',
		methods: {
			'readCompleted:': {
				types: ['void', ['id']],
				implementation: (notification) => {
					const data = notification.userInfo.objectForKey(
						$.NSFileHandleNotificationDataItem,
					);
					// An empty read is EOF: MixShell has exited.
					if (data.isNil() || Number(data.length) === 0) {
						running = false;
						return;
					}
					buffer.appendData(data);
					drain();
					input.readInBackgroundAndNotify;
				},
			},
		},
	});
	const reader = $.MixShellStdinReader.alloc.init;

	const handlers = {};
	for (const [selector, name] of [
		['play:', 'play'],
		['pause:', 'pause'],
		['toggle:', 'toggle'],
		['stop:', 'stop'],
		['next:', 'next'],
		['previous:', 'previous'],
	]) {
		handlers[selector] = {
			types: ['long long', ['id']],
			implementation: () => {
				emit({ type: 'command', name });
				return SUCCESS;
			},
		};
	}
	handlers['position:'] = {
		types: ['long long', ['id']],
		// The scrubber in Control Center / Now Playing: an absolute seek.
		implementation: (event) => {
			const position = Number(event.positionTime);
			if (Number.isFinite(position)) emit({ type: 'seek', position });
			return SUCCESS;
		},
	};
	ObjC.registerSubclass({ name: 'MixShellCommandTarget', methods: handlers });
	const target = $.MixShellCommandTarget.alloc.init;

	// MPRemoteCommandCenter only routes key events to a live NSApplication;
	// Prohibited keeps this helper out of the Dock and the Cmd-Tab switcher.
	const app = $.NSApplication.sharedApplication;
	app.setActivationPolicy(PROHIBITED);

	// Every command touched here exists since macOS 10.13; Node 22, MixShell's
	// floor, needs 10.15. An unknown selector would simply kill the helper
	// into MixShell's one-debug-line failure path.
	commands.playCommand.addTargetAction(target, 'play:');
	commands.pauseCommand.addTargetAction(target, 'pause:');
	commands.togglePlayPauseCommand.addTargetAction(target, 'toggle:');
	commands.stopCommand.addTargetAction(target, 'stop:');
	commands.nextTrackCommand.addTargetAction(target, 'next:');
	commands.previousTrackCommand.addTargetAction(target, 'previous:');
	commands.changePlaybackPositionCommand.addTargetAction(target, 'position:');
	// Everything else would only advertise buttons MixShell can't honour.
	commands.changePlaybackRateCommand.setEnabled(false);
	commands.seekBackwardCommand.setEnabled(false);
	commands.seekForwardCommand.setEnabled(false);
	commands.skipBackwardCommand.setEnabled(false);
	commands.skipForwardCommand.setEnabled(false);
	commands.ratingCommand.setEnabled(false);
	commands.likeCommand.setEnabled(false);
	commands.dislikeCommand.setEnabled(false);
	commands.bookmarkCommand.setEnabled(false);

	$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
		reader,
		'readCompleted:',
		$.NSFileHandleReadCompletionNotification,
		input,
	);
	input.readInBackgroundAndNotify;
	emit({ type: 'ready' });

	const loop = $.NSRunLoop.currentRunLoop;
	const soon = () => $.NSDate.dateWithTimeIntervalSinceNow(0.25);
	while (running) {
		// runMode returns at once when nothing is scheduled — sleep rather
		// than spin. Wakes are at most 50 ms late, the loop itself blocks.
		if (!loop.runModeBeforeDate('NSDefaultRunLoopMode', soon()))
			$.NSThread.sleepForTimeInterval(0.05);
	}

	// EOF: MixShell is gone — clear the card so the keys move on.
	center.setNowPlayingInfo($());
	center.setPlaybackState(STOPPED);
}

main();
