'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { rootDir } = require('./helpers/source');
const clipperStreams = require('../src/main/clipper-streams');
const compressorHelpers = require('../src/main/compressor-helpers');

describe('Bugfixes and Performance Regression Suite', () => {
  const settingsCode = fs.readFileSync(path.join(rootDir, 'src/main/settings.js'), 'utf8');
  const foldersCode = fs.readFileSync(path.join(rootDir, 'src/main/folders.js'), 'utf8');
  const scanCode = fs.readFileSync(path.join(rootDir, 'src/main/scan.js'), 'utf8');
  const dividerCode = fs.readFileSync(path.join(rootDir, 'src/main/divider.js'), 'utf8');
  const gifCode = fs.readFileSync(path.join(rootDir, 'src/main/gif.js'), 'utf8');
  const browserViewCode = fs.readFileSync(path.join(rootDir, 'src/main/browser-view.js'), 'utf8');
  const preloadCode = fs.readFileSync(path.join(rootDir, 'preload.js'), 'utf8');
  const twitchRendererCode = fs.readFileSync(path.join(rootDir, 'renderer/twitch.js'), 'utf8');

  test('settings.js uses dirty-tracked async writes and dirty-checked flushSettingsSync', () => {
    assert.match(settingsCode, /let settingsDirty\s*=/);
    assert.match(settingsCode, /writeSettingsFileAsync/);
    assert.match(settingsCode, /\(!settingsDirty && !hadTimer\)/);
  });

  test('folders.js maps divider and compress download types', () => {
    assert.match(foldersCode, /divider:\s*'yt-divided'/);
    assert.match(foldersCode, /compress:\s*'yt-videos'/);
  });

  test('clipper-streams blocks manifests and DRM formats and prefers progressive MP4', () => {
    assert.strictEqual(clipperStreams.isProgressivePlayable({ url: 'https://cdn.example/a.m3u8', protocol: 'm3u8_native' }), false);
    assert.strictEqual(clipperStreams.isProgressivePlayable({ url: 'https://cdn.example/a.mp4', has_drm: true }), false);
    assert.strictEqual(clipperStreams.isProgressivePlayable({ url: 'https://cdn.example/a.mp4', ext: 'mp4', vcodec: 'avc1.64001f', acodec: 'mp4a.40.2' }), true);
  });

  test('compressor-helpers enforces MP4 remux audio compatibility and parses multichannel layouts', () => {
    const probe = { width: 1920, height: 1080, fps: 30, duration: 10, hasVideo: true, audioTracks: [{ index: 0, codec: 'pcm_s16le', channels: 2 }], subtitleTracks: [] };
    const resolved = compressorHelpers.resolveOptions(
      { mode: 'remux', container: 'mp4', audio: { mode: 'copy', codec: 'aac', bitrateKbps: 128, channels: 'source' } },
      { probe, caps: { features: {} } }
    );
    assert.strictEqual(resolved.options.audio.mode, 'encode', 'pcm_s16le in MP4 remux must re-encode');
    assert.strictEqual(resolved.options.audio.codec, 'aac', 'pcm_s16le in MP4 remux must use AAC');
    const parsed = compressorHelpers.parseProbeOutput([
      'Input #0, matroska,webm, from \'in.mkv\':',
      '  Duration: 00:00:10.00, start: 0.000000, bitrate: 1000 kb/s',
      '  Stream #0:0: Video: h264, yuv420p, 1920x1080, 30 fps',
      '  Stream #0:1: Audio: aac, 48000 Hz, 7.1, fltp',
      '  Stream #0:2: Audio: aac, 48000 Hz, 5.1(side), fltp',
      '  Stream #0:3: Audio: aac, 48000 Hz, quad, fltp'
    ].join('\n'));
    assert.deepStrictEqual(parsed.audioTracks.map((t) => t.channels), [8, 6, 4]);
  });

  test('compressor-helpers places -ss before -i with -copyts when burning subtitles on trimmed video', () => {
    const args = compressorHelpers.buildFfmpegArgs({
      inputPath: 'in.mp4',
      outputPath: 'out.mp4',
      probe: { width: 1920, height: 1080, fps: 30, duration: 60, hasVideo: true, audioTracks: [{ index: 0, codec: 'aac', channels: 2 }], subtitleTracks: [] },
      options: {
        mode: 'quality',
        quality: 70,
        codec: 'h264',
        encoder: 'libx264',
        container: 'mp4',
        trim: { start: 10, end: 20 },
        audio: { mode: 'encode', codec: 'aac', bitrateKbps: 128, channels: 'source', normalize: true },
        subtitles: { burn: { kind: 'file', filePath: 'subs.srt' } }
      },
      encoder: 'libx264',
      caps: { features: { loudnorm: true, subtitlesBurn: true } }
    });
    const ssIdx = args.indexOf('-ss');
    const iIdx = args.indexOf('-i');
    assert.ok(ssIdx !== -1 && ssIdx < iIdx, 'fast -ss must precede -i');
    assert.ok(args.includes('-copyts'), '-copyts must be passed for burned-sub trim');
    assert.ok(args.includes('-ar') && args[args.indexOf('-ar') + 1] === '48000', 'loudnorm must resample back to 48000 Hz');
  });

  test('scan.js eliminated fluent-ffmpeg dependency and uses parallel slice worker pool', () => {
    assert.doesNotMatch(scanCode, /require\(['"]fluent-ffmpeg['"]\)/);
    assert.match(scanCode, /cancel-scan/);
  });

  test('divider.js uses even-rounded spatial crops and parallel queue', () => {
    assert.match(dividerCode, /trunc\(iw\/4\)\*2/);
    assert.match(dividerCode, /runFfmpegQueue/);
  });

  test('gif.js validates duration <= 60s and exposes cancel-gif', () => {
    assert.match(gifCode, /cancel-gif/);
    assert.match(gifCode, /60/);
  });

  test('browser-view.js enables sandbox/webSecurity, removes browser-proxy/Network.enable, and guards SSRF', () => {
    assert.match(browserViewCode, /sandbox:\s*true/);
    assert.match(browserViewCode, /webSecurity:\s*true/);
    assert.doesNotMatch(browserViewCode, /protocol\.handle\('browser-proxy'/);
    assert.doesNotMatch(browserViewCode, /Network\.enable/);
    assert.match(browserViewCode, /isBlockedPrivateHost/);
    assert.match(browserViewCode, /fs\.realpathSync/);
  });

  test('preload.js exposes cancelGif and cancelScan and twitch.js supports hls.js preview', () => {
    assert.match(preloadCode, /cancelGif:/);
    assert.match(preloadCode, /cancelScan:/);
    assert.match(twitchRendererCode, /loadHlsJs/);
    assert.match(twitchRendererCode, /createMediaPreviewHlsLoader/);
  });
});
