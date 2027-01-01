'use strict';

// Behavioural tests for downloads, dependency setup, settings and the Divider. The main-process
// modules run against a stubbed `electron` and `child_process.spawn`; nothing leaves the machine.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');
const childProcess = require('node:child_process');

const { rootDir } = require('./helpers/source');
const { createLineSplitter, createOutputTracker } = require('../src/main/ytdlp-output');

const handlers = { on: {}, handle: {} };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-gui-quality-'));
const realSpawn = childProcess.spawn;
const realHttpsGet = https.get;
const noNetwork = () => { throw new Error('tests must not use the network'); };
let spawned = [];
let nextProc = {};
let ctx;

function fakeSpawn(command, args) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => { proc.killed = true; };
  spawned.push({ command, args, proc });
  const { stdout = '', stderr = '', code = 0, hang = false } = nextProc;
  if (!hang) {
    setImmediate(() => {
      if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
      if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
      proc.emit('close', code);
    });
  }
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
    for (const name of ['cache', 'progress', 'process-registry', 'paths', 'settings', 'ytdlp', 'deps', 'folders', 'downloads', 'clipper', 'divider', 'scan']) {
      require(`../src/main/${name}`);
    }
    ctx.initSettings();
    ctx.settings.downloadDir = tmpRoot;
    ctx.syncYtDlpChannel = async () => false; // would fetch yt-dlp from GitHub
    https.get = noNetwork;
  } finally {
    Module._load = load;
  }
});

after(() => {
  childProcess.spawn = realSpawn;
  https.get = realHttpsGet;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// Sends one IPC message and resolves with what the window received once `until` shows up.
async function send(channel, payload, until, proc = {}) {
  spawned = [];
  nextProc = proc;
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { send: (name, value) => sent.push([name, value]) } };
  await handlers.on[channel]({ sender: { win } }, payload);
  for (let i = 0; i < 200 && !sent.some(([name]) => until.includes(name)); i++) await new Promise((r) => setTimeout(r, 5));
  return { sent, args: spawned.length ? spawned[0].args : [], last: (name) => (sent.filter(([n]) => n === name).pop() || [])[1] };
}

describe('yt-dlp output tracking', () => {
  test('a line split over two chunks is still read as one', () => {
    const tracker = createOutputTracker();
    tracker.push('[download] Destination: C:\\v\\My vi');
    tracker.push('deo.f137.mp4\r\n[Merger] Merging formats into "C:\\v\\My vid');
    tracker.push('eo.mp4"');
    assert.deepStrictEqual(tracker.end(), { filePath: 'C:\\v\\My video.mp4', existed: false });
  });

  test('a file that was already there is reported as such', () => {
    const tracker = createOutputTracker();
    tracker.push('[download] C:\\v\\Old.mp4 has already been downloaded\n[download] 100% of 5MiB\n');
    assert.deepStrictEqual(tracker.end(), { filePath: 'C:\\v\\Old.mp4', existed: true });
  });

  test('a playlist that also saved something new does not count as already downloaded', () => {
    const tracker = createOutputTracker();
    tracker.push('[download] C:\\v\\1.mp4 has already been downloaded\n[download] Destination: C:\\v\\2.mp4\n');
    assert.strictEqual(tracker.end().existed, false);
  });

  test('the line splitter treats \\r updates as lines and flushes the rest at the end', () => {
    const lines = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    splitter.push('a\rb\r\nc');
    assert.deepStrictEqual(lines, ['a', 'b']);
    splitter.end();
    assert.deepStrictEqual(lines, ['a', 'b', 'c']);
  });
});

describe('download arguments', () => {
  const LIST_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw&list=PL123';
  const done = ['download-complete', 'download-error', 'divider-import-complete', 'scan-error'];

  test('yt-dlp prints UTF-8, so non-English titles give real paths', async () => {
    const { args } = await send('download-video', { url: LIST_URL, quality: '720' }, done);
    assert.strictEqual(args[args.indexOf('--encoding') + 1], 'utf-8');
  });

  test('clips, divider imports and music scans take one video, never the whole list', async () => {
    const clip = { url: LIST_URL, quality: '720', format: 'video', startTime: '00:00:01', endTime: '00:00:05' };
    for (const [channel, payload] of [['download-clip', clip], ['divider-import-url', { url: LIST_URL, quality: '720' }], ['scan-youtube-url', LIST_URL]]) {
      const { args } = await send(channel, payload, done);
      assert.ok(args.includes('--no-playlist'), `${channel}: ${args.join(' ')}`);
    }
    // The Video tab downloads lists on purpose.
    assert.ok(!(await send('download-video', { url: LIST_URL, quality: '720' }, done)).args.includes('--no-playlist'));
  });

  test('Instagram file names carry the post id, because every post has the same title', async () => {
    const { args } = await send('download-instagram', { url: 'https://www.instagram.com/reel/abc/', format: 'video' }, done);
    const output = spawned.map((s) => s.args).find((a) => a.includes('-o')) || args;
    assert.match(output[output.indexOf('-o') + 1], /\[%\(id\)s\]\.%\(ext\)s$/);
  });

  test('every format choice respects the chosen quality', async () => {
    for (const format of ['mp4', 'mkv', 'webm']) {
      ctx.settings.videoFormat = format;
      const { args } = await send('download-video', { url: 'https://example.com/v', quality: '480' }, done);
      // Sorting covers all alternatives of -f at once, also the ones for sites with combined files only
      assert.strictEqual(args[args.indexOf('-S') + 1], 'res:480', `${format}: ${args.join(' ')}`);
    }
    ctx.settings.videoFormat = 'mp4';
  });

  test('pasted text can never be read as a yt-dlp option', async () => {
    const { args } = await send('download-audio', { url: '--exec=calc' }, done);
    assert.deepStrictEqual(args.slice(-2), ['--', '--exec=calc']);
  });

  test('an earlier download is passed on as "already existed"', async () => {
    const file = path.join(tmpRoot, 'Türkçe şarkı.mp4');
    fs.writeFileSync(file, 'x');
    const { last } = await send('download-video', { url: 'https://youtu.be/x', quality: '720' }, done,
      { stdout: `[download] ${file} has already been downloaded\n` });
    assert.strictEqual(last('download-complete').filePath, file);
    assert.strictEqual(last('download-complete').alreadyExisted, true);
  });

  test('a clip shows real progress and refuses an empty range', async () => {
    const clip = { url: 'https://youtu.be/x', quality: '720', format: 'video', startTime: '00:00:10', endTime: '00:00:20' };
    const { sent } = await send('download-clip', clip, done, { stderr: 'frame= 120 fps= 28 size= 256KiB time=00:00:05.00 bitrate= 900kbits/s speed=1.0x\r[libx264 @ 0x1] chatter\n' });
    const progress = sent.filter(([name]) => name === 'download-progress').map(([, value]) => value).join('\n');
    assert.match(progress, /\[download\]\s+50\.0%/);
    assert.doesNotMatch(progress, /chatter/);
    const empty = await send('download-clip', { ...clip, endTime: clip.startTime }, done);
    assert.match(empty.last('download-error'), /after its start/);
    assert.strictEqual(empty.args.length, 0);
  });
});

describe('yt-dlp process handling', () => {
  test('a timed-out call stops the whole process tree', async () => {
    const real = ctx.killProcessTree;
    const killed = [];
    ctx.killProcessTree = async (proc) => { killed.push(proc); };
    try {
      nextProc = { hang: true };
      spawned = [];
      const result = await ctx.runYtDlpProcess(['--version'], false, 20);
      assert.strictEqual(result.timedOut, true);
      assert.deepStrictEqual(killed, [spawned[0].proc]);
      spawned[0].proc.emit('close', null); // leaves the registry, as a real process would
    } finally {
      ctx.killProcessTree = real;
    }
  });

  test('the installed version is read once per binary', async () => {
    fs.mkdirSync(path.dirname(ctx.localYtDlp), { recursive: true });
    fs.writeFileSync(ctx.localYtDlp, 'one');
    nextProc = { stderr: '[debug] yt-dlp version master@2026.12.06 from yt-dlp/yt-dlp-master-builds [abc]\n' };
    spawned = [];
    const [a, b] = await Promise.all([ctx.getYtDlpVersionInfo(), ctx.getYtDlpVersionInfo()]);
    assert.strictEqual(a.version, '2026.12.06');
    assert.strictEqual(b.installedChannel, 'master');
    await ctx.getYtDlpVersionInfo();
    assert.strictEqual(spawned.length, 1);
    fs.writeFileSync(ctx.localYtDlp, 'a different build');
    await ctx.getYtDlpVersionInfo();
    assert.strictEqual(spawned.length, 2, 'a new binary is asked again');
  });
});

describe('automatic updates', () => {
  test('setup does not start an update check when automatic updates are off', async () => {
    const real = { check: ctx.checkAndUpdateAllDependencies, setting: ctx.settings.autoUpdateDependencies };
    let checks = 0;
    ctx.checkAndUpdateAllDependencies = () => { checks += 1; };
    nextProc = {}; // every tool answers its version call, so nothing has to be installed
    const win = { isDestroyed: () => false, webContents: { send() {} } };
    try {
      ctx.settings.autoUpdateDependencies = false;
      await ctx.setupDependencies(win);
      assert.strictEqual(checks, 0);
      ctx.settings.autoUpdateDependencies = true;
      await ctx.setupDependencies(win);
      assert.strictEqual(checks, 1);
    } finally {
      ctx.checkAndUpdateAllDependencies = real.check;
      ctx.settings.autoUpdateDependencies = real.setting;
    }
  });

  test('after an update the new version is reported, also for a yt-dlp from PATH', async () => {
    fs.rmSync(ctx.localYtDlp, { force: true });
    nextProc = { stderr: '[debug] yt-dlp version master@2026.12.14 from yt-dlp/yt-dlp-master-builds [abc]\n' };
    ctx.settings.ytDlpChannel = 'master';
    await ctx.getYtDlpVersionInfo();
    nextProc = { stderr: '[debug] yt-dlp version master@2026.12.18 from yt-dlp/yt-dlp-master-builds [def]\n', stdout: 'Updated yt-dlp to master@2026.12.18\n' };
    const result = await ctx.checkUpdates(null);
    assert.strictEqual(result.version, '2026.12.18');
    assert.strictEqual(result.status, 'updated');
  });
});

describe('dependency downloads', () => {
  async function download(respond) {
    const server = http.createServer(respond);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    https.get = (url, options, cb) => http.get(`http://127.0.0.1:${server.address().port}/`, options, cb);
    const target = path.join(tmpRoot, 'dl', 'tool.bin');
    try {
      await ctx.downloadFile('https://example.com/tool', target, null, 'tool');
      return fs.readFileSync(target);
    } finally {
      https.get = noNetwork;
      server.closeAllConnections();
      server.close();
    }
  }

  test('a connection that drops halfway fails instead of hanging', { timeout: 5000 }, async () => {
    await assert.rejects(download((req, res) => {
      res.writeHead(200, { 'Content-Length': 100000 });
      res.write(Buffer.alloc(1000));
      setTimeout(() => res.destroy(), 30);
    }), /interrupted/);
    assert.ok(!fs.existsSync(path.join(tmpRoot, 'dl', 'tool.bin')), 'no half file is left behind');
  });

  test('a complete download is saved, an error status is reported', async () => {
    assert.strictEqual((await download((req, res) => res.end('binary'))).toString(), 'binary');
    await assert.rejects(download((req, res) => { res.statusCode = 404; res.end(); }), /404/);
  });
});

describe('FFmpeg updates', () => {
  test('a running ffmpeg.exe is replaced without stopping its work', { skip: process.platform !== 'win32' && 'Windows file locking only' }, async () => {
    fs.mkdirSync(ctx.localBinDir, { recursive: true });
    fs.copyFileSync(process.execPath, ctx.localFfmpeg); // any real program will do
    const busy = realSpawn(ctx.localFfmpeg, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    await new Promise((resolve) => busy.once('spawn', resolve));
    // Started from PowerShell 7, the app inherits module folders whose Expand-Archive does not work in
    // Windows PowerShell. This stand-in fails the same way.
    const brokenModules = path.join(tmpRoot, 'modules');
    const archiveModule = path.join(brokenModules, 'Microsoft.PowerShell.Archive');
    fs.mkdirSync(archiveModule, { recursive: true });
    fs.writeFileSync(path.join(archiveModule, 'Microsoft.PowerShell.Archive.psm1'), "function Expand-Archive { throw 'wrong PowerShell edition' }\nExport-ModuleMember -Function Expand-Archive\n");
    const realModulePath = process.env.PSModulePath;
    try {
      const payload = path.join(tmpRoot, 'payload', 'ffmpeg.exe');
      const zip = path.join(tmpRoot, 'update.zip');
      fs.mkdirSync(path.dirname(payload));
      fs.writeFileSync(payload, Buffer.alloc(1100000, 'new build '));
      childProcess.execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -LiteralPath '${payload}' -DestinationPath '${zip}'`]);
      process.env.PSModulePath = brokenModules;
      await ctx.installFfmpegArchive(zip);
      assert.strictEqual(fs.readFileSync(ctx.localFfmpeg).subarray(0, 9).toString(), 'new build');
      assert.strictEqual(busy.exitCode, null, 'the running job goes on');
      assert.ok(!fs.existsSync(zip));
    } finally {
      if (realModulePath === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = realModulePath;
      busy.kill();
      await new Promise((resolve) => busy.once('exit', resolve));
      fs.rmSync(ctx.localFfmpeg, { force: true });
    }
  });
});

describe('FFmpeg archives', () => {
  test('the program is found in the folder that gyan.dev packs it into', { skip: process.platform !== 'win32' && 'Windows archives only' }, async () => {
    fs.mkdirSync(ctx.localBinDir, { recursive: true });
    const bin = path.join(tmpRoot, 'gyan', 'ffmpeg-9.1-essentials_build', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'ffmpeg.exe'), Buffer.alloc(1100000, 'the encoder '));
    fs.writeFileSync(path.join(bin, 'ffprobe.exe'), Buffer.alloc(1100000, 'not this one '));
    const zip = path.join(tmpRoot, 'gyan.zip');
    const windowsTar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
    childProcess.execFileSync(windowsTar, ['-a', '-cf', zip, '-C', path.join(tmpRoot, 'gyan'), 'ffmpeg-9.1-essentials_build']);
    try {
      await ctx.installFfmpegArchive(zip);
      assert.strictEqual(fs.readFileSync(ctx.localFfmpeg).subarray(0, 11).toString(), 'the encoder');
      assert.deepStrictEqual(fs.readdirSync(ctx.localBinDir).filter((name) => /ffmpeg|ffprobe/.test(name)), ['ffmpeg.exe'], 'nothing else is left');
    } finally {
      fs.rmSync(ctx.localFfmpeg, { force: true });
    }
  });
});

describe('settings file', () => {
  test('a damaged file is kept aside before the defaults replace it', () => {
    const file = path.join(tmpRoot, 'settings.json');
    fs.writeFileSync(file, '{"acoustidKey":"my-key","downloadDir":"D:/vid');
    const error = console.error;
    console.error = () => {};
    try { ctx.initSettings(); } finally { console.error = error; }
    ctx.flushSettingsSync();
    assert.match(fs.readFileSync(`${file}.damaged`, 'utf8'), /my-key/);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).videoFormat, 'mp4');
    assert.ok(!fs.existsSync(`${file}.tmp`));
    ctx.settings.downloadDir = tmpRoot;
  });
});

describe('Divider cuts', () => {
  const cut = (mode, start, end) => send('divide-video', {
    inputPath: path.join(tmpRoot, 'movie.mp4'), mode,
    options: { startTimeStr: `00:00:0${start}.000`, endTimeStr: `00:00:0${end}.000`, startTimeSeconds: start, endTimeSeconds: end }
  }, ['divide-complete', 'divide-error']);

  test('a second cut never replaces the first', async () => {
    const first = (await cut('fast', 1, 2)).last('divide-complete').filePaths[0];
    fs.writeFileSync(first, 'first cut');
    const second = (await cut('fast', 3, 4)).last('divide-complete').filePaths[0];
    assert.notStrictEqual(second, first);
    assert.match(path.basename(second), /^movie_fast_cut_2\.mp4$/);
  });

  test('a precise cut seeks before decoding', async () => {
    const { args } = await cut('precise', 2, 5);
    assert.ok(args.indexOf('-ss') < args.indexOf('-i'), args.join(' '));
    assert.strictEqual(args[args.indexOf('-t') + 1], '3.000');
  });

  test('a cut that ends before it starts is refused', async () => {
    const { last, args } = await cut('precise', 5, 5);
    assert.match(last('divide-error'), /after its start/);
    assert.strictEqual(args.length, 0);
  });
});

describe('renderer helpers', () => {
  const load = (rel) => import(pathToFileURL(path.join(rootDir, rel)).href);

  test('text that is not a time becomes 0, not NaN', async () => {
    const time = await load('renderer/time.js');
    assert.strictEqual(time.hhmmssToSecondsWithMs('abc'), 0);
    assert.strictEqual(time.hhmmssToSecondsWithMs('1:xx'), 0);
    assert.strictEqual(time.hhmmssToSecondsWithMs('00:01:02.500'), 62.5);
  });

  test('a damaged Recents list does not stop the app from starting', async () => {
    const store = { 'yt-recents': '[{"url":' };
    globalThis.localStorage = { getItem: (key) => store[key] ?? null, setItem: (key, value) => { store[key] = value; } };
    globalThis.document = { getElementById: () => null };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const recents = await load('renderer/recents.js');
      assert.deepStrictEqual(recents.getRecents(), []);
      store['yt-recents'] = '[null, {"url":"https://x"}]';
      assert.strictEqual(recents.getRecents().length, 1);
    } finally {
      console.warn = warn;
      delete globalThis.localStorage;
      delete globalThis.document;
    }
  });
});
