import assert from 'node:assert';

import {
	listOutputDevices,
	parseAplayL,
	parsePactlSinks,
} from '../src/utils/audioDevices.js';

const PACTL_LONG = `Sink #0
	State: RUNNING
	Name: alsa_output.pci-0000_00_1f.3.analog-stereo
	Description: Built-in Audio Analog Stereo
	Driver: module-alsa-card.c
	Sample Specification: s16le 2ch 44100Hz
	Channel Map: front-left,front-right
	Properties:
		alsa.card = "0"

Sink #1
	State: SUSPENDED
	Name: alsa_output.pci-0000_00_1b.0.hdmi-stereo
	Description: Built-in Audio Digital Stereo (HDMI)
	Driver: module-alsa-card.c
`;

const APLAY_L = `**** List of PLAYBACK Hardware Devices ****
card 0: PCH [HDA Intel PCH], device 0: ALC1220 Analog [ALC1220 Analog]
  Subdevices: 1/1
  Subdevice #0: subdevice #0
card 0: PCH [HDA Intel PCH], device 3: HDMI 0 [HDMI 0]
card 1: USB [USB Audio Device], device 0: USB Audio [USB Audio]
`;

const runnerOf = (results) => (cmd, args) => {
	const key = `${cmd} ${args.join(' ')}`;
	if (!(key in results)) {
		return Promise.reject(
			Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
		);
	}
	const value = results[key];
	return typeof value === 'string'
		? Promise.resolve(value)
		: Promise.reject(value);
};

describe('audioDevices (issues/042)', () => {
	describe('parsePactlSinks', () => {
		it('maps sinks to pulse: ids with friendly descriptions', () => {
			assert.deepStrictEqual(parsePactlSinks(PACTL_LONG), [
				{
					id: 'pulse:alsa_output.pci-0000_00_1f.3.analog-stereo',
					name: 'Built-in Audio Analog Stereo',
				},
				{
					id: 'pulse:alsa_output.pci-0000_00_1b.0.hdmi-stereo',
					name: 'Built-in Audio Digital Stereo (HDMI)',
				},
			]);
		});

		it('tolerates Properties lines containing arbitrary text', () => {
			const out = `Sink #0
	Name: sink.one
	Description: One
	Properties:
		device.description = "fake Name: trap"
`;
			assert.deepStrictEqual(parsePactlSinks(out), [
				{ id: 'pulse:sink.one', name: 'One' },
			]);
		});
	});

	describe('parseAplayL', () => {
		it('maps cards/devices to CARD=…,DEV=… ids', () => {
			assert.deepStrictEqual(parseAplayL(APLAY_L), [
				{ id: 'hw:CARD=PCH,DEV=0', name: 'ALC1220 Analog (HDA Intel PCH)' },
				{ id: 'hw:CARD=PCH,DEV=3', name: 'HDMI 0 (HDA Intel PCH)' },
				{ id: 'hw:CARD=USB,DEV=0', name: 'USB Audio (USB Audio Device)' },
			]);
		});
	});

	describe('listOutputDevices', () => {
		it('merges pactl sinks and aplay hw entries on Linux', async () => {
			const devices = await listOutputDevices({
				platform: 'linux',
				run: runnerOf({
					'pactl list sinks': PACTL_LONG,
					'aplay -l': APLAY_L,
				}),
			});
			assert.strictEqual(devices.length, 5);
			assert.strictEqual(
				devices[0].id,
				'pulse:alsa_output.pci-0000_00_1f.3.analog-stereo',
			);
			assert.strictEqual(devices[2].id, 'hw:CARD=PCH,DEV=0');
		});

		it('falls back to aplay -l alone when pactl is missing (bare ALSA)', async () => {
			const devices = await listOutputDevices({
				platform: 'linux',
				run: runnerOf({ 'aplay -l': APLAY_L }),
			});
			assert.deepStrictEqual(
				devices.map((d) => d.id),
				['hw:CARD=PCH,DEV=0', 'hw:CARD=PCH,DEV=3', 'hw:CARD=USB,DEV=0'],
			);
		});

		it('resolves empty (never throws) when every probe fails', async () => {
			const devices = await listOutputDevices({
				platform: 'linux',
				run: () => Promise.reject(new Error('boom')),
			});
			assert.deepStrictEqual(devices, []);
		});

		it('returns default-only on macOS (CoreAudio ignores device strings)', async () => {
			const devices = await listOutputDevices({
				platform: 'darwin',
				run: () => {
					throw new Error('no probe should run on darwin');
				},
			});
			assert.deepStrictEqual(devices, []);
		});

		it('returns default-only on Windows (szPname not obtainable via CIM)', async () => {
			const devices = await listOutputDevices({
				platform: 'win32',
				run: () => {
					throw new Error('no probe should run on win32');
				},
			});
			assert.deepStrictEqual(devices, []);
		});
	});
});
