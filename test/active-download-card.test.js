'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { rootDir, getRendererSource } = require('./helpers/source');

let helpers;

before(async () => {
  helpers = await import(pathToFileURL(path.join(rootDir, 'renderer/download-helpers.js')).href);
});

describe('renderer/download-helpers.js', () => {
  test('cleanDestinationTitle strips quotes, directories, .part, extensions, and .fNNN suffixes', () => {
    assert.strictEqual(helpers.cleanDestinationTitle('C:\\Videos\\My Cool Video.f137.mp4'), 'My Cool Video');
    assert.strictEqual(helpers.cleanDestinationTitle('"D:/Audio/Song Title.v1.f140.m4a.part"'), 'Song Title.v1');
    assert.strictEqual(helpers.cleanDestinationTitle('/tmp/Clip.f248+251.webm'), 'Clip');
    assert.strictEqual(helpers.cleanDestinationTitle('C:\\Subs\\Talk.en.vtt'), 'Talk.en');
    assert.strictEqual(helpers.cleanDestinationTitle(''), '');
  });

  test('parseYtDlpProgressChunk takes latest \\r line and keeps same-chunk post-processor phases', () => {
    const chunk = [
      '[download]  12.0% of 42.10MiB at  4.10MiB/s ETA 00:07',
      '[download] 100% of 42.10MiB in 00:00:08 at 5.26MiB/s',
      '[Merger] Merging formats into "C:\\Downloads\\yt-videos\\Final Cut.mp4"'
    ].join('\r');

    const parsed = helpers.parseYtDlpProgressChunk(chunk);
    assert.ok(parsed.stats);
    assert.strictEqual(parsed.stats.percent, 100);
    assert.strictEqual(parsed.stats.size, '42.10MiB');
    assert.strictEqual(parsed.stats.speed, '5.26MiB/s');
    assert.strictEqual(parsed.stats.eta, '');
    assert.strictEqual(parsed.stats.isCompleteLine, true);
    assert.strictEqual(parsed.phase, 'Merging video and audio streams...');
    assert.strictEqual(parsed.title, 'Final Cut');
  });

  test('parseYtDlpProgressChunk clears Unknown speed/ETA and parses Twitch synthetic progress', () => {
    const unknown = helpers.parseYtDlpProgressChunk('[download]  15.3% of ~ 50.00MiB at Unknown B/s ETA Unknown');
    assert.strictEqual(unknown.stats.percent, 15.3);
    assert.strictEqual(unknown.stats.speed, '');
    assert.strictEqual(unknown.stats.eta, '');

    const twitch = helpers.parseYtDlpProgressChunk('[download]  50.0% of ~ 2.00MiB at 10.0x ETA 00:02');
    assert.strictEqual(twitch.stats.percent, 50);
    assert.strictEqual(twitch.stats.size, '2.00MiB');
    assert.strictEqual(twitch.stats.speed, '10.0x');
    assert.strictEqual(twitch.stats.eta, '00:02');
  });

  test('parseYtDlpProgressChunk handles playlist items, copied time, subtitles, and post-processors', () => {
    const playlist = helpers.parseYtDlpProgressChunk('[download] Downloading item 2 of 5\n[download] Destination: C:\\v\\Track.f140.m4a');
    assert.deepStrictEqual(playlist.playlistItem, { currentItem: 2, totalItems: 5 });
    assert.strictEqual(playlist.streamStarted, true);
    assert.strictEqual(playlist.title, 'Track');

    const copied = helpers.parseYtDlpProgressChunk('[download]  Copied 00:01:23 of media');
    assert.strictEqual(copied.copiedTime, '00:01:23');

    const subs = helpers.parseYtDlpProgressChunk('[info] Writing video subtitles to: C:\\subs\\Lecture.en.vtt');
    assert.strictEqual(subs.title, 'Lecture.en');
    assert.strictEqual(subs.phase, 'Writing subtitle files...');

    assert.strictEqual(helpers.parseYtDlpProgressChunk('[ExtractAudio] Destination: a.mp3').phase, 'Extracting audio track...');
    assert.strictEqual(helpers.parseYtDlpProgressChunk('[VideoConvertor] Converting video').phase, 'Converting video format...');
    assert.strictEqual(helpers.parseYtDlpProgressChunk('[download] C:\\v\\Done.mp4 has already been downloaded').alreadyDownloaded, true);
  });

  test('resolveCompleteCardTarget routes explicitly by download type regardless of active tab', () => {
    assert.strictEqual(helpers.resolveCompleteCardTarget('video', 'audio-tab'), 'video');
    assert.strictEqual(helpers.resolveCompleteCardTarget('stream-video', 'browser-tab'), 'video');
    assert.strictEqual(helpers.resolveCompleteCardTarget('stream-audio', 'video-tab'), 'audio');
    assert.strictEqual(helpers.resolveCompleteCardTarget('audio', 'settings-tab'), 'audio');
    assert.strictEqual(helpers.resolveCompleteCardTarget('subtitles', 'video-tab'), 'subtitles');
    assert.strictEqual(helpers.resolveCompleteCardTarget('ig-video', 'video-tab'), 'instagram');
    assert.strictEqual(helpers.resolveCompleteCardTarget('ig-audio', 'video-tab'), 'instagram');
    assert.strictEqual(helpers.resolveCompleteCardTarget('clip', 'video-tab'), 'clipper');
    assert.strictEqual(helpers.resolveCompleteCardTarget('clip-audio', 'video-tab'), 'clipper');
    assert.strictEqual(helpers.resolveCompleteCardTarget('twitch', 'video-tab'), 'twitch');
    assert.strictEqual(helpers.resolveCompleteCardTarget('twitch-audio', 'video-tab'), 'twitch');
    assert.strictEqual(helpers.resolveCompleteCardTarget('divider-import', 'divider-tab'), null);
  });

  test('formatCompleteBadge and formatErrorSummary format cleanly', () => {
    // The badge names the file that was saved, not the format that was asked for
    assert.strictEqual(helpers.formatCompleteBadge('video', 'video', 'a.mp4', { videoFormat: 'mkv' }), 'MP4');
    assert.strictEqual(helpers.formatCompleteBadge('video', 'video', '', { videoFormat: 'mkv' }), 'MKV');
    assert.strictEqual(helpers.formatCompleteBadge('instagram', 'ig-audio', 'a.flac', { audioFormat: 'flac' }), 'IG FLAC');
    assert.strictEqual(helpers.formatCompleteBadge('clipper', 'clip', 'a.webm', {}), 'CLIP WEBM');
    assert.strictEqual(helpers.formatCompleteBadge('subtitles', 'subtitles', 'a.en.srt', {}), 'SRT');
    assert.strictEqual(helpers.formatCompleteBadge('audio', 'stream-audio', 'a.mp3', { audioFormat: 'mp3' }), 'STREAM AUDIO');
    assert.strictEqual(helpers.formatCompleteBadge('twitch', 'twitch', 'vod.ts', {}), 'TWITCH TS');

    const summary = helpers.formatErrorSummary('[VIDEO]   Unable to extract.\nMore stack details here.');
    assert.strictEqual(summary, '[VIDEO] Unable to extract.');
    assert.ok(helpers.formatErrorSummary('x'.repeat(200)).length <= 140);
  });
});

describe('Active Download Card DOM, CSS, and Renderer Contracts', () => {
  const htmlContent = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const cssContent = fs.readFileSync(path.join(rootDir, 'styles.css'), 'utf8');
  const rendererCode = getRendererSource();

  test('index.html defines completion actions and dismiss button inside #download-progress-container', () => {
    const requiredIds = [
      'active-download-complete-actions',
      'btn-active-open-folder',
      'btn-active-open-file',
      'btn-active-copy-path',
      'btn-active-dismiss'
    ];
    for (const id of requiredIds) {
      assert.ok(htmlContent.includes(`id="${id}"`), `Missing #${id} in index.html`);
    }
  });

  test('styles.css prevents flex clipping and styles completed/error/indeterminate states', () => {
    assert.match(cssContent, /\.active-download-card\s*\{[^}]*flex-shrink:\s*0/);
    assert.match(cssContent, /\.status-terminal\s*\{[^}]*flex-shrink:\s*0/);
    assert.match(cssContent, /\.active-download-card\.is-completed/);
    assert.match(cssContent, /\.active-download-card\.is-error/);
    assert.match(cssContent, /\.active-download-card\.is-indeterminate/);
    assert.match(cssContent, /@keyframes\s+progressIndeterminate/);
  });

  test('renderer cancels pending rAF, handles cross-tab visibility, and tracks divider owner', () => {
    assert.match(rendererCode, /cancelAnimationFrame\(/);
    assert.match(rendererCode, /function\s+completeDownloadIndicator\s*\(/);
    assert.match(rendererCode, /function\s+failDownloadIndicator\s*\(/);
    assert.match(rendererCode, /function\s+syncActiveDownloadVisibility\s*\(/);
    assert.match(rendererCode, /Checking playlist details\.\.\./);
    assert.match(rendererCode, /owner:\s*['"]divider['"]/);
  });
});

describe('Main-process download cancel race and empty subtitles behavior', () => {
  const handlers = { on: {}, handle: {} };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-gui-active-card-'));
  const realSpawn = childProcess.spawn;
  let spawned = [];
  let nextProc = {};
  let ctx;

  function fakeSpawn(command, args) {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => { proc.killed = true; };
    spawned.push({ command, args, proc });
    const { stdout = '', stderr = '', code = 0 } = nextProc;
    setImmediate(() => {
      if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
      if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
      proc.emit('close', code);
    });
    return proc;
  }

  before(() => {
    const electron = {
      app: { getPath: () => tmpRoot },
      BrowserWindow: { fromWebContents: (sender) => sender.win },
      ipcMain: {
        on: (channel, fn) => { handlers.on[channel] = fn; },
        handle: (channel, fn) => { handlers.handle[channel] = fn; }
      }
    };
    const load = Module._load;
    Module._load = function (request, ...rest) {
      return request === 'electron' ? electron : load.call(this, request, ...rest);
    };
    childProcess.spawn = (...args) => fakeSpawn(...args);
    try {
      ctx = require('../src/main/ctx');
      for (const name of ['cache', 'progress', 'process-registry', 'paths', 'settings', 'ytdlp', 'deps', 'folders', 'downloads']) {
        require(`../src/main/${name}`);
      }
      ctx.initSettings();
      ctx.settings.downloadDir = tmpRoot;
    } finally {
      Module._load = load;
    }
  });

  after(() => {
    childProcess.spawn = realSpawn;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('cancel-download during async Instagram setup prevents yt-dlp from spawning', async () => {
    spawned = [];
    let releaseSync;
    const realSync = ctx.syncYtDlpChannel;
    ctx.syncYtDlpChannel = () => new Promise((resolve) => { releaseSync = resolve; });

    const sent = [];
    const win = { isDestroyed: () => false, webContents: { send: (ch, val) => sent.push([ch, val]) } };

    try {
      const dlPromise = handlers.on['download-instagram'](
        { sender: { win } },
        { url: 'https://www.instagram.com/reel/abc/', format: 'video' }
      );
      await new Promise((r) => setImmediate(r));
      await handlers.handle['cancel-download']({ sender: { win } });
      releaseSync(false);
      await dlPromise;

      assert.strictEqual(spawned.length, 0, 'yt-dlp must not spawn after cancel-download');
      assert.ok(sent.some(([ch]) => ch === 'download-error'));
    } finally {
      ctx.syncYtDlpChannel = realSync;
    }
  });

  test('download-subtitles exiting 0 with no files written emits download-error', async () => {
    spawned = [];
    nextProc = { code: 0, stdout: '[info] There are no subtitles for the requested languages\n' };
    const sent = [];
    const win = { isDestroyed: () => false, webContents: { send: (ch, val) => sent.push([ch, val]) } };

    await handlers.on['download-subtitles'](
      { sender: { win } },
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', lang: 'tr' }
    );
    for (let i = 0; i < 100 && !sent.some(([ch]) => ch === 'download-error' || ch === 'download-complete'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }

    assert.ok(sent.some(([ch]) => ch === 'download-error'), 'must emit download-error when no subtitle file exists');
    assert.ok(!sent.some(([ch]) => ch === 'download-complete'), 'must not emit download-complete with empty filePath');
  });
});
