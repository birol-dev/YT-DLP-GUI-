'use strict';
// Problems people ran into: wrong quality for vertical videos, downloads that fail without a reason or
// never end, updates that claim too much, and the in-app browser getting in the way of websites.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { rootDir } = require('./helpers/source');

const DONE = ['download-complete', 'download-error', 'divider-import-complete', 'scan-error', 'scan-complete'];
const handlers = { on: {}, handle: {} };
const hooks = {}; // webRequest hooks of the in-app browser
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-gui-reliability-'));
const realSpawn = childProcess.spawn;
let spawned = [];
let reply = () => ({}); // (args) => { stdout, stderr, code, hang }
let ctx;
let browserView;
let compressor;
let ytdlpOutput;
let downloads;

function fakeSpawn(command, args, options) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => true;
  spawned.push({ command, args, options, proc });
  const { stdout = '', stderr = '', code = 0, hang = false } = reply(args) || {};
  if (!hang) {
    setImmediate(() => {
      if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
      if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
      proc.emit('close', code);
    });
  }
  return proc;
}

const guestSession = {
  setUserAgent() {},
  setPermissionRequestHandler() {},
  cookies: { get: async () => [], set: async () => {} },
  webRequest: {
    onBeforeSendHeaders: (filter, fn) => { hooks.request = fn; },
    onErrorOccurred: () => {},
    onHeadersReceived: (filter, fn) => { hooks.response = fn; }
  }
};

class FakeGuestContents extends EventEmitter {
  constructor() {
    super();
    this.debugger = Object.assign(new EventEmitter(), { isAttached: () => true, attach() {}, sendCommand: async () => {} });
    this.url = 'https://www.google.com/';
  }
  setUserAgent() {}
  setWindowOpenHandler() {}
  isDestroyed() { return false; }
  loadURL(url) { this.url = url; return Promise.resolve(); }
  getURL() { return this.url; }
  getTitle() { return ''; }
  executeJavaScript() { return Promise.resolve(); }
}

before(() => {
  const electron = {
    app: { getPath: () => tmpRoot, getVersion: () => '1.13.0', getPreferredSystemLanguages: () => ['en-US'] },
    BrowserWindow: { fromWebContents: (sender) => sender.win, getAllWindows: () => [] },
    WebContentsView: class { constructor() { this.webContents = new FakeGuestContents(); } setBounds() {} },
    session: { fromPartition: () => guestSession, defaultSession: { cookies: { get: async () => [] } } },
    ipcMain: {
      on: (channel, fn) => { handlers.on[channel] = fn; },
      handle: (channel, fn) => { handlers.handle[channel] = fn; }
    },
    dialog: {},
    shell: {}
  };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'electron' ? electron : load.call(this, request, ...rest);
  };
  childProcess.spawn = (...args) => fakeSpawn(...args);
  try {
    ctx = require('../src/main/ctx');
    for (const name of ['cache', 'progress', 'process-registry', 'paths', 'settings', 'ytdlp', 'deps', 'app-update', 'folders', 'clipper', 'divider', 'scan', 'gif']) {
      require(`../src/main/${name}`);
    }
    downloads = require('../src/main/downloads');
    browserView = require('../src/main/browser-view');
    compressor = require('../src/main/compressor');
    ytdlpOutput = require('../src/main/ytdlp-output');
    ctx.initSettings();
    ctx.syncYtDlpChannel = async () => false; // would fetch yt-dlp from GitHub
  } finally {
    Module._load = load;
  }
});

beforeEach(() => {
  spawned = [];
  reply = () => ({});
  ctx.settings.downloadDir = tmpRoot;
  ctx.settings.videoFormat = 'mp4';
  ctx.settings.audioFormat = 'mp3';
});

after(() => {
  childProcess.spawn = realSpawn;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function fakeWindow() {
  const sent = [];
  const win = {
    isDestroyed: () => false,
    webContents: { send: (name, value) => sent.push([name, value]) },
    contentView: { addChildView() {}, removeChildView() {} }
  };
  return { sent, win, last: (name) => (sent.filter(([n]) => n === name).pop() || [])[1] };
}

async function until(check) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
}

// Sends one IPC message and waits until the window hears how it ended
async function send(channel, payload) {
  const { sent, win, last } = fakeWindow();
  await handlers.on[channel]({ sender: { win } }, payload);
  await until(() => sent.some(([name]) => DONE.includes(name)));
  const ytdlp = spawned.filter(({ args }) => args.includes('-o'));
  return { sent, last, runs: ytdlp, args: ytdlp.length ? ytdlp[0].args : [] };
}

const after2 = (args, flag) => args[args.indexOf(flag) + 1];
const CLIP = { url: 'https://youtu.be/dQw4w9WgXcQ', quality: '1080', format: 'video', startTime: '00:00:01', endTime: '00:00:05' };

describe('What a download asks yt-dlp for', () => {
  test('1080p is measured on the short side, so vertical videos keep their quality', async () => {
    for (const [channel, payload] of [
      ['download-video', { url: 'https://www.youtube.com/shorts/Cpu37OcZkDs', quality: '1080' }],
      ['download-clip', CLIP],
      ['divider-import-url', { url: 'https://youtu.be/dQw4w9WgXcQ', quality: '1080' }]
    ]) {
      spawned = [];
      const { args } = await send(channel, payload);
      assert.strictEqual(after2(args, '-S'), 'res:1080', channel);
      assert.doesNotMatch(after2(args, '-f'), /height/, `${channel}: a height limit gives a 1080x1920 video only 480x854`);
    }
  });

  test('audio also works on sites whose files always hold picture and sound', async () => {
    for (const [channel, payload] of [
      ['download-audio', { url: 'https://example.com/v' }],
      ['download-clip', { ...CLIP, format: 'audio' }],
      ['download-instagram', { url: 'https://www.instagram.com/reel/abc/', format: 'audio' }]
    ]) {
      spawned = [];
      assert.strictEqual(after2((await send(channel, payload)).args, '-f'), 'bestaudio/best', channel);
    }
  });

  test('every download brings its own JavaScript runtime', async () => {
    for (const [channel, payload] of [
      ['download-video', { url: 'https://youtu.be/x', quality: '720' }],
      ['download-audio', { url: 'https://youtu.be/x' }],
      ['download-subtitles', { url: 'https://youtu.be/x', lang: 'en' }],
      ['download-instagram', { url: 'https://www.instagram.com/reel/abc/', format: 'video' }],
      ['download-clip', CLIP],
      ['divider-import-url', { url: 'https://youtu.be/x', quality: '720' }],
      ['scan-youtube-url', 'https://youtu.be/x']
    ]) {
      spawned = [];
      const { runs } = await send(channel, payload);
      assert.ok(runs.length > 0, channel);
      assert.strictEqual(after2(runs[0].args, '--js-runtimes'), `node:${process.execPath}`, channel);
      assert.strictEqual(runs[0].options.env.ELECTRON_RUN_AS_NODE, '1', channel);
    }
  });

  test('a link to a video inside a playlist downloads what was chosen', async () => {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabc';
    assert.ok((await send('download-video', { url, quality: '720', noPlaylist: true })).args.includes('--no-playlist'));
    spawned = [];
    assert.ok(!(await send('download-audio', { url, noPlaylist: false })).args.includes('--no-playlist'));
  });

  test('file names fit into a Windows path, and a % in the folder is not a placeholder', async () => {
    const odd = path.join(tmpRoot, '50% done');
    ctx.settings.downloadDir = odd;
    const output = after2((await send('download-video', { url: 'https://example.com/v', quality: '720' })).args, '-o');
    assert.ok(output.startsWith(odd.replace('%', '%%')), output);
    const room = Number(output.match(/%\(title\)\.(\d+)s/)[1]);
    assert.ok(room >= 40 && room <= 150 && path.join(odd, 'yt-videos').length + room < 259, `room for ${room} characters`);
  });
});

describe('Subtitles', () => {
  test('machine translations between other languages are left out', () => {
    const [[, , , pattern]] = downloads.subtitleAttempts('en');
    assert.match(pattern, /^en,/);
    // yt-dlp matches without looking at the case; (?-i:...) brings it back
    const region = new RegExp(`^${pattern.split(',')[1].replace('(?-i:', '(?:')}$`);
    for (const code of ['en-US', 'en-GB', 'en-419']) assert.match(code, region);
    for (const code of ['en-ja', 'en-de', 'en-en', 'en-orig']) assert.doesNotMatch(code, region);
    assert.ok(pattern.includes('(?-i:'));
    assert.match(downloads.subtitleAttempts('zh')[0][3], /zh-Hans,zh-Hant/);
  });

  test('"all" asks for uploaded tracks, and for automatic captions only when there are none', async () => {
    const { runs, last } = await send('download-subtitles', { url: 'https://youtu.be/x', lang: 'all' });
    assert.strictEqual(runs.length, 2);
    assert.ok(runs[0].args.includes('--write-subs') && !runs[0].args.includes('--write-auto-subs'));
    assert.ok(runs[1].args.includes('--write-auto-subs') && !runs[1].args.includes('--write-subs'));
    assert.match(last('download-error'), /no subtitles/);
  });

  test('SRT unless VTT was chosen', async () => {
    assert.strictEqual(after2((await send('download-subtitles', { url: 'https://youtu.be/x', lang: 'en' })).args, '--convert-subs'), 'srt');
    spawned = [];
    assert.strictEqual(after2((await send('download-subtitles', { url: 'https://youtu.be/x', lang: 'en', format: 'vtt' })).args, '--convert-subs'), 'vtt');
  });
});

describe('When a download goes wrong', () => {
  test('a save location that cannot be used is reported instead of waiting forever', async () => {
    const file = path.join(tmpRoot, 'a-file');
    fs.writeFileSync(file, 'x');
    ctx.settings.downloadDir = file; // stands in for a drive that is not connected
    for (const [channel, payload] of [
      ['download-video', { url: 'https://youtu.be/x', quality: '720' }],
      ['download-audio', { url: 'https://youtu.be/x' }],
      ['download-subtitles', { url: 'https://youtu.be/x', lang: 'en' }],
      ['download-instagram', { url: 'https://www.instagram.com/reel/abc/', format: 'video' }],
      ['download-clip', CLIP],
      ['divider-import-url', { url: 'https://youtu.be/x', quality: '720' }],
      ['download-media-stream', { url: 'https://example.com/a.mp4', title: 'a', contentType: 'video/mp4' }]
    ]) {
      spawned = [];
      const { last } = await send(channel, payload);
      assert.match(String(last('download-error')), /cannot be used\. Check Base Save Location/, channel);
      assert.strictEqual(spawned.length, 0, channel);
    }
  });

  test('the message says what happened, not "failed with code 1"', async () => {
    reply = () => ({ code: 1, stderr: 'WARNING: something\nERROR: [youtube] abc: Private video. Sign in if you\'ve been granted access\n' });
    const { last } = await send('download-video', { url: 'https://youtu.be/x', quality: '720' });
    assert.match(last('download-error'), /^\[VIDEO\] This video is private\./);
  });

  test('errors are put into plain words, and unknown ones lose their tags', () => {
    const say = ytdlpOutput.describeYtDlpError;
    assert.match(say('ERROR: [youtube] x: Sign in to confirm you’re not a bot'), /Browser tab/);
    assert.match(say("ERROR: [generic] None: 'abc' is not a valid URL"), /not a link/);
    assert.match(say('ERROR: unable to open for writing: [Errno 28] No space left on device'), /disk is full/);
    assert.match(say('ERROR: Could not copy Chrome cookie database. See https://x'), /cookies locked/);
    assert.strictEqual(say('ERROR: [site] abc-1: Odd thing; please report this issue on https://x'), 'Odd thing');
    assert.strictEqual(say('only a log line'), '');
    assert.match(say('ERROR: [DRM] The requested site is known to use DRM protection. It will NOT be supported.'), /copy-protected/);
    assert.match(say('ERROR: [youtube] aDRM-403xyz: Video unavailable'), /is unavailable/, 'an id is not a reason');
  });

  test('a playlist with one deleted video is saved without it', async () => {
    const saved = path.join(tmpRoot, 'yt-videos', 'Third.mp4');
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, 'x');
    reply = () => ({
      code: 1,
      stdout: `[download] Downloading item 1 of 3\n[download] Downloading item 2 of 3\n[download] Downloading item 3 of 3\n[download] Destination: ${saved}\n`,
      stderr: 'ERROR: [youtube] aaaaaaaaaaa: Video unavailable\nERROR: [youtube] aaaaaaaaaaa: again\n'
    });
    const { last } = await send('download-video', { url: 'https://www.youtube.com/playlist?list=PLx', quality: '720' });
    assert.strictEqual(last('download-error'), undefined);
    const { filePath, listLength, failedCount } = last('download-complete');
    assert.deepStrictEqual({ filePath, listLength, failedCount }, { filePath: saved, listLength: 3, failedCount: 1 });
  });

  test('a playlist of which nothing was saved is a failure', async () => {
    reply = () => ({ code: 1, stdout: '[download] Downloading item 1 of 2\n', stderr: 'ERROR: [youtube] aaaaaaaaaaa: Video unavailable\n' });
    const { last } = await send('download-video', { url: 'https://www.youtube.com/playlist?list=PLx', quality: '720' });
    assert.match(last('download-error'), /unavailable/);
  });
});

describe('GIF export and Music Finder', () => {
  test('a video that was moved away since it was picked is named as the reason', async () => {
    reply = () => ({ code: 1, stderr: 'Error opening input: No such file or directory\nError opening input files\n' });
    const { sent, win, last } = fakeWindow();
    const inputPath = path.join(tmpRoot, 'moved-away.mp4');
    await handlers.on['divide-video']({ sender: { win } }, { inputPath, mode: 'fast', options: { startTimeSeconds: 0, endTimeSeconds: 2 } });
    await until(() => sent.some(([name]) => name === 'divide-error'));
    assert.match(last('divide-error'), /no longer there/);
    const gif = await handlers.handle['convert-video-to-gif']({ sender: { win } }, { inputPath, fps: 10, width: 320, startTime: 0, endTime: 2 });
    assert.match(gif.error, /no longer there/);
  });

  test('a long GIF ends where it was asked to end', async () => {
    const input = path.join(tmpRoot, 'in.mp4');
    fs.writeFileSync(input, 'x');
    const { win } = fakeWindow();
    const result = await handlers.handle['convert-video-to-gif']({ sender: { win } }, { inputPath: input, fps: 15, width: '480', startTime: 5, endTime: 25 });
    assert.strictEqual(result.success, true);
    assert.strictEqual(spawned.length, 2, 'this size takes two passes');
    const { args } = spawned[1];
    // In front of the palette -t would limit only the palette, and the GIF would run to the end of the video
    assert.ok(args.indexOf('-t') < args.indexOf('-i'), args.join(' '));
    assert.strictEqual(after2(args, '-t'), '20.000');
  });

  test('cancelling a scan also ends the waiting for the recognition service', async () => {
    const input = path.join(tmpRoot, 'song.mp3');
    fs.writeFileSync(input, 'x');
    Object.assign(ctx.settings, { musicFinderService: 'acrcloud', acrcloudKey: 'k', acrcloudSecret: 's', acoustidScanInterval: 10 });
    const realFetch = global.fetch;
    const realProbe = ctx.probeLocalVideo;
    let lookups = 0;
    ctx.probeLocalVideo = async () => ({ duration: 300 });
    global.fetch = (url, { signal }) => {
      lookups += 1;
      return new Promise((resolve, reject) => {
        const stop = () => reject(new Error('aborted'));
        if (signal.aborted) stop(); // like the real fetch
        signal.addEventListener('abort', stop);
      });
    };
    reply = (args) => { fs.writeFileSync(args[args.length - 1], 'wav'); return {}; };
    try {
      const { sent, win } = fakeWindow();
      const scan = handlers.on['scan-local-file']({ sender: { win } }, input);
      await until(() => lookups > 0);
      await handlers.handle['cancel-scan']({ sender: { win } });
      await scan;
      const before = lookups;
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(lookups, before, 'no more lookups after cancelling');
      assert.ok(!sent.some(([name]) => name === 'scan-complete'));
    } finally {
      global.fetch = realFetch;
      ctx.probeLocalVideo = realProbe;
      ctx.settings.musicFinderService = 'acoustid';
    }
  });
});

describe('Updates', () => {
  test('installing one tool leaves the running download of another alone', async () => {
    const dir = path.join(tmpRoot, 'bin-test');
    fs.mkdirSync(dir, { recursive: true });
    const running = path.join(dir, `yt-dlp.tmp_${Date.now()}`);
    const leftover = path.join(dir, 'ffmpeg.tmp_1');
    fs.writeFileSync(running, 'x');
    fs.writeFileSync(leftover, 'x');
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    fs.utimesSync(leftover, yesterday, yesterday);
    await ctx.cleanupOldBinaries(dir);
    assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(running)]);
  });

  test('"up to date" is never said about something that was not checked', () => {
    const ffmpeg = { item: 'ffmpeg', status: 'up-to-date', version: '7.1-essentials_build-www.gyan.dev' };
    const fine = ctx.summarizeUpdateResults([{ item: 'yt-dlp', status: 'up-to-date', version: '2026.12.12' }, ffmpeg]);
    assert.strictEqual(fine.message, 'Everything is up to date (yt-dlp 2026.12.12 • FFmpeg 7.1).');
    const busy = ctx.summarizeUpdateResults([{ item: 'yt-dlp', status: 'postponed', message: 'yt-dlp was not checked.' }, ffmpeg]);
    assert.strictEqual(busy.incomplete, true);
    assert.doesNotMatch(busy.message, /up to date/i);
    const half = ctx.summarizeUpdateResults([{ item: 'yt-dlp', status: 'error', message: 'yt-dlp failed.' }, { item: 'ffmpeg', status: 'updated', message: 'FFmpeg updated.' }]);
    assert.match(half.message, /FFmpeg updated\..*yt-dlp failed\./);
    const both = ctx.summarizeUpdateResults([{ item: 'yt-dlp', status: 'updated', message: 'yt-dlp updated to 2026.12.30' }, { item: 'ffmpeg', status: 'updated', message: 'FFmpeg updated from 6.1 to 9.1' }]);
    assert.strictEqual(both.message, 'yt-dlp updated to 2026.12.30. FFmpeg updated from 6.1 to 9.1.');
  });

  test('an update check that a channel switch interrupts does not install the old channel', async () => {
    const realDownload = ctx.downloadFile;
    let downloaded = 0;
    ctx.downloadFile = async () => { downloaded += 1; };
    reply = (args) => {
      if (!args.includes('--update-to')) return { stdout: '2026.12.12\n', stderr: '[debug] yt-dlp version stable@2026.12.12 from yt-dlp/yt-dlp\n' };
      setImmediate(() => {
        const { proc } = spawned.find((s) => s.args.includes('--update-to'));
        ctx.killProcessTree(proc);
        proc.emit('close', 1);
      });
      return { hang: true };
    };
    try {
      const { win } = fakeWindow();
      const result = await ctx.checkUpdates(win);
      assert.strictEqual(result.status, 'postponed');
      assert.strictEqual(downloaded, 0);
    } finally {
      ctx.downloadFile = realDownload;
    }
  });

  test('a build named by date is not "version 2026"', () => {
    assert.strictEqual(ctx.isComparableVersion('2026-12-28-git-d65878e7c9-essentials_build-www.gyan.dev'), false);
    assert.strictEqual(ctx.isComparableVersion('7.1-essentials_build-www.gyan.dev'), true);
  });

  // Runs `check` as if on that system, with these answers from GitHub and the graphics driver
  async function asComputer({ platform = 'win32', arch = 'x64', release = null, driver = 0 }, check) {
    const real = { platform: process.platform, arch: process.arch, fetchLatestRelease: ctx.fetchLatestRelease, readNvidiaDriverVersion: ctx.readNvidiaDriverVersion };
    let driverReads = 0;
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'arch', { value: arch });
    ctx.fetchLatestRelease = async () => release;
    ctx.readNvidiaDriverVersion = async () => { driverReads += 1; return driver; };
    try {
      return { result: await check(), driverReads };
    } finally {
      Object.defineProperty(process, 'platform', { value: real.platform });
      Object.defineProperty(process, 'arch', { value: real.arch });
      ctx.fetchLatestRelease = real.fetchLatestRelease;
      ctx.readNvidiaDriverVersion = real.readNvidiaDriverVersion;
    }
  }
  const ffmpegRelease = (tag, file = `ffmpeg-${tag}-essentials_build.zip`) => ({ tag_name: tag, assets: [{ name: 'other.7z' }, { name: file }] });

  test('FFmpeg comes from gyan.dev on Windows and from ffbinaries elsewhere', async () => {
    for (const [platform, arch, expected] of [
      ['win32', 'x64', 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip'],
      ['darwin', 'arm64', 'https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v6.1/ffmpeg-6.1-macos-64.zip'],
      ['linux', 'x64', 'https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v6.1/ffmpeg-6.1-linux-64.zip'],
      ['linux', 'arm64', 'https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v6.1/ffmpeg-6.1-linux-arm-64.zip']
    ]) {
      assert.strictEqual((await asComputer({ platform, arch }, () => ctx.getFfmpegDownloadUrl())).result, expected);
    }
  });

  test('every computer gets the newest FFmpeg that it can use', async () => {
    for (const [why, release, driver, installed, expected] of [
      ['no NVIDIA card', ffmpegRelease('9.2'), 0, '6.1-full_build-www.gyan.dev', '9.2'],
      ['a current driver', ffmpegRelease('9.2'), 621.47, '6.1', '9.2'],
      ['GTX 10 and older: NVIDIA has no newer driver', ffmpegRelease('9.2'), 580.97, '6.1', '8.1.1'],
      ['the same on the first setup', ffmpegRelease('9.2'), 580.97, '', '8.1.1'],
      ['a development build is not a version', ffmpegRelease('2026-12-28-git-d65878e7c9'), 0, '6.1', '9.1'],
      ['a release without the file', ffmpegRelease('9.2', 'renamed.zip'), 0, '6.1', '9.1'],
      ['GitHub does not answer', null, 0, '', '9.1']
    ]) {
      const { result } = await asComputer({ release, driver }, () => ctx.findFfmpegVersion(installed));
      assert.strictEqual(result.version, expected, why);
      assert.strictEqual(result.checked, !!release, why);
    }
    const upToDate = await asComputer({ release: ffmpegRelease('9.2') }, () => ctx.findFfmpegVersion('9.2-essentials_build-www.gyan.dev'));
    assert.strictEqual(upToDate.driverReads, 0, 'asking wakes up the graphics card, so only when there is something to install');
    assert.strictEqual((await asComputer({ platform: 'linux', release: null, driver: 535 }, () => ctx.findFfmpegVersion(''))).result.version, '6.1');
  });

  test('the update check explains an FFmpeg that is kept older on purpose', async () => {
    reply = () => ({ stdout: 'ffmpeg version 8.1.1-essentials_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers\n' });
    const { result } = await asComputer({ release: ffmpegRelease('9.2'), driver: 580.97 }, () => ctx.checkFfmpegUpdate(null));
    assert.strictEqual(result.status, 'up-to-date');
    assert.strictEqual(result.message, 'FFmpeg 8.1.1 is the newest version that can use your graphics card. Version 9.2 needs NVIDIA driver 610.');
  });

  test('without an answer from GitHub only someone who asks for the update gets the known version', async () => {
    const https = require('node:https');
    const realGet = https.get;
    https.get = () => {
      const request = new EventEmitter();
      request.setTimeout = request.destroy = () => request;
      setImmediate(() => request.emit('error', new Error('offline')));
      return request;
    };
    ctx.saveSettingsInternal({ ffmpegInstalledVersion: '' });
    reply = () => ({ stdout: 'ffmpeg version 6.1-full_build-www.gyan.dev Copyright\n' });
    try {
      assert.strictEqual((await asComputer({}, () => ctx.checkFfmpegUpdate(null))).result.status, 'unchecked');
      const forced = (await asComputer({}, () => ctx.checkFfmpegUpdate(null, { force: true }))).result;
      assert.strictEqual(forced.status, 'error');
      assert.match(forced.message, /offline/, 'it tried to download');
    } finally {
      https.get = realGet;
    }
  });

  test('a newer version of the app is noticed', async () => {
    const real = ctx.fetchLatestReleaseTag;
    try {
      for (const [tag, available] of [['v1.14.0', true], ['v1.13.0', false], ['v1.9.5', false], [null, false]]) {
        ctx.fetchLatestReleaseTag = async () => tag;
        assert.strictEqual((await ctx.checkAppUpdate()).available, available, String(tag));
      }
    } finally {
      ctx.fetchLatestReleaseTag = real;
    }
  });
});

describe('In-app browser', () => {
  const respond = (details) => new Promise((resolve) => hooks.response({ id: 1, resourceType: 'xhr', ...details }, resolve));

  before(async () => {
    const { win } = fakeWindow();
    await handlers.on['browser-view-init']({ sender: { win } }, { x: 0, y: 0, width: 10, height: 10 });
  });

  test('sites decide themselves who may read their replies', async () => {
    const own = { 'access-control-allow-origin': ['https://www.youtube.com'], 'access-control-allow-credentials': ['true'] };
    const allowed = await respond({ url: 'https://rr1.googlevideo.com/videoplayback', responseHeaders: { ...own } });
    assert.deepStrictEqual(allowed.responseHeaders, own, 'a second header would make Chromium refuse the reply');
    const priv = await respond({ url: 'https://mail.example.com/inbox', responseHeaders: { 'content-type': ['application/json'] } });
    assert.ok(!Object.keys(priv.responseHeaders).some((name) => /^access-control/i.test(name)), 'any page could read it otherwise');
  });

  test('only the frames of video hosts may be shown where they refuse to', async () => {
    const headers = { 'X-Frame-Options': ['DENY'], 'Content-Security-Policy': ["default-src 'self'"] };
    const kept = async (url, resourceType) => Object.keys((await respond({ url, resourceType, responseHeaders: { ...headers } })).responseHeaders).length;
    assert.strictEqual(await kept('https://vidmoly.to/embed-1.html', 'subFrame'), 0);
    assert.strictEqual(await kept('https://accounts.google.com/', 'subFrame'), 2);
    assert.strictEqual(await kept('https://www.instagram.com/', 'mainFrame'), 2);
  });

  test('the address bar tells addresses from searches', () => {
    const go = browserView.toBrowserUrl;
    assert.strictEqual(go('example.com/a?b=1'), 'https://example.com/a?b=1');
    assert.strictEqual(go('müzik.com'), 'https://müzik.com');
    assert.strictEqual(go('localhost:3000'), 'http://localhost:3000');
    assert.strictEqual(go(' http://example.com '), 'http://example.com');
    assert.strictEqual(go('funny cats'), 'https://www.google.com/search?q=funny%20cats');
    assert.strictEqual(go('cats'), 'https://www.google.com/search?q=cats');
    assert.strictEqual(go('   '), '');
  });

  test('leaving the tab pauses what plays there, in embedded players too', () => {
    const ran = [];
    ctx.guestBrowserView.webContents.mainFrame = { framesInSubtree: ['page', 'player'].map((name) => ({ executeJavaScript: async (code) => { ran.push([name, code]); } })) };
    handlers.on['browser-view-hide']();
    assert.deepStrictEqual(ran.map(([name]) => name), ['page', 'player']);
    assert.match(ran[0][1], /pause\(\)/);
  });

  test('hosts that merely start like a private IPv6 address can be previewed', () => {
    const blocked = browserView.isBlockedPrivateHost;
    for (const url of ['https://fcdn.example.com/a.mp4', 'https://fd-video.net/a.mp4']) assert.strictEqual(blocked(url), false, url);
    for (const url of ['http://[fd00::1]/', 'http://[fe80::1]/', 'http://192.168.1.1/', 'http://localhost/']) assert.strictEqual(blocked(url), true, url);
  });

  test('YouTube video pages are offered, because their streams cannot be saved', () => {
    const offered = browserView.isYoutubeVideoPage;
    for (const url of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://m.youtube.com/shorts/Cpu37OcZkDs']) assert.strictEqual(offered(url), true, url);
    for (const url of ['https://www.youtube.com/', 'https://www.youtube.com/@MrBeast/shorts', 'https://notyoutube.com/watch?v=dQw4w9WgXcQ']) assert.strictEqual(offered(url), false, url);
  });
});

describe('Compress', () => {
  test('an NVIDIA driver that is too old is named, and looked at again next time', async () => {
    reply = (args) => {
      if (args.includes('-encoders')) return { stdout: 'ffmpeg version 9.1 Copyright\n ------\n V....D libx264 H.264\n V....D h264_nvenc NVIDIA NVENC H.264 encoder\n' };
      if (args.includes('h264_nvenc')) return { code: 1, stderr: '[h264_nvenc @ 0] Driver does not support the required nvenc API version. Required: 13.1 Found: 12.2\n[h264_nvenc @ 0] The minimum required Nvidia driver for nvenc is 610.00 or newer\n' };
      return {};
    };
    const cacheFile = path.join(tmpRoot, 'compress-capabilities.json');
    fs.rmSync(cacheFile, { force: true });
    const capabilities = await compressor.getCapabilities({ refresh: true });
    assert.strictEqual(capabilities.nvidiaDriverNeeded, '610');
    assert.strictEqual(capabilities.autoEncoder.h264, 'libx264');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(fs.existsSync(cacheFile), false);
  });

  test('a video the graphics card refuses goes to the processor, unless the encoder was picked by hand', () => {
    const { cpuFallbackFor } = compressor;
    const caps = { codecs: { h264: [{ name: 'libx264', hardware: false }, { name: 'h264_nvenc', hardware: true }] } };
    const failed = new Error('FFmpeg exited with code 1');
    const auto = { options: { codec: 'h264', encoder: 'auto' }, encoder: 'h264_nvenc' };
    assert.strictEqual(cpuFallbackFor(failed, auto, caps), 'libx264');
    assert.strictEqual(cpuFallbackFor(failed, { ...auto, encoder: 'libx264' }, caps), null);
    assert.strictEqual(cpuFallbackFor(failed, { ...auto, options: { codec: 'h264', encoder: 'h264_nvenc' } }, caps), null);
    assert.strictEqual(cpuFallbackFor(Object.assign(new Error('Cancelled'), { cancelled: true }), auto, caps), null);
  });
});

describe('Interface', () => {
  test('the setup dialogs scroll when they do not fit, so their buttons stay within reach', () => {
    const css = read('styles.css');
    for (const name of ['onboarding-modal', 'dependency-modal']) {
      const rule = css.match(new RegExp(`\\n\\.${name} \\{[^}]*\\}`))[0];
      assert.match(rule, /overflow-y: auto/, name);
      assert.match(rule, /align-items: safe center/, name);
    }
  });

  test('a file has the same size everywhere', () => {
    // The Compress queue once counted a megabyte as 1,000,000 bytes: 81.1 MB above it, 85.0 MB in it
    assert.doesNotMatch(read('renderer/compress-queue.js'), /1000000|1e6|function format\w*(?:Size|Bytes)/);
    assert.match(read('renderer/compress-queue.js'), /formatBytes\(job\.inputSize\)/);
  });

  const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
  let helpers;
  before(async () => { helpers = await import(pathToFileURL(path.join(rootDir, 'renderer/download-helpers.js')).href); });

  test('YouTube ids come from YouTube links only', () => {
    const id = helpers.extractVideoId;
    for (const url of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3', 'https://youtu.be/dQw4w9WgXcQ?si=x', 'youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ', 'https://music.youtube.com/watch?list=a&v=dQw4w9WgXcQ']) {
      assert.strictEqual(id(url), 'dQw4w9WgXcQ', url);
    }
    // Instagram ids have 11 characters too
    for (const url of ['https://www.instagram.com/tv/CxYzAbCdEfG/', 'https://example.com/v/dQw4w9WgXcQ', 'https://www.youtube.com/playlist?list=PLx', 'text', '']) {
      assert.strictEqual(id(url), null, url);
    }
  });

  test('only a link that means two things asks a question', () => {
    const ask = helpers.isVideoInPlaylist;
    assert.strictEqual(ask('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ&start_radio=1'), true);
    assert.strictEqual(ask('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
    assert.strictEqual(ask('https://www.youtube.com/playlist?list=PLx'), false);
  });

  test('the error card keeps the advice, the finished card tells what is missing', () => {
    const error = '[VIDEO] This video is unavailable. It may have been deleted or made private.';
    assert.strictEqual(helpers.formatErrorSummary(error), '[VIDEO] This video is unavailable.');
    assert.strictEqual(helpers.formatErrorAdvice(error), 'It may have been deleted or made private.');
    assert.match(helpers.describeCompletion({ listLength: 19, failedCount: 2 }), /^Saved 17 of 19\./);
    assert.strictEqual(helpers.describeCompletion({}), 'Download complete!');
  });

  test('everything that runs for long can be cancelled where it was started', () => {
    const html = read('index.html');
    for (const [id, file, call] of [
      ['btn-divider-cancel', 'renderer/divider.js', 'cancelActiveDownload()'],
      ['btn-gif-cancel', 'renderer/gif.js', 'electronAPI.cancelGif()'],
      ['btn-musicfinder-cancel', 'renderer/scan.js', 'electronAPI.cancelScan()']
    ]) {
      assert.ok(html.includes(`id="${id}"`), id);
      assert.ok(read(file).includes(id) && read(file).includes(call), id);
    }
  });

  test('every link box starts with Enter', () => {
    const src = read('renderer/download.js');
    for (const id of ['clipper-url', 'divider-url', 'musicfinder-url']) assert.ok(src.includes(`submitOnEnter(document.getElementById('${id}')`), id);
    for (const key of ['video', 'audio', 'subtitles', 'instagram']) assert.ok(src.includes(`submitOnEnter(linkInputs.${key},`), key);
  });
});
