// What the app does with a file a page of ScrutifAI downloads (src/downloads.js), with stand-ins for Electron's objects.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { NOT_FINISHED, guardDownloads, safeName, freePath } = require('../src/downloads.js');

const ORIGIN = 'http://127.0.0.1:8642';
const FOLDER = path.resolve('/home/sam/Downloads');
const LINK = `${ORIGIN}/teams/7/get/Lead/home/agent/team/final/report.pdf?uid=1&exp=2&sig=abcdef`;

/** One download as Electron hands it to 'will-download'. */
function fakeItem(url, filename, total = 0) {
  const item = new EventEmitter();
  item.savePath = '';
  item.received = 0;
  item.getURL = () => url;
  item.getFilename = () => filename;
  item.setSavePath = (p) => { item.savePath = p; };
  item.getSavePath = () => item.savePath;
  item.getTotalBytes = () => total;
  item.getReceivedBytes = () => item.received;
  item.cancelled = 0;
  item.cancel = () => { item.cancelled += 1; item.emit('done', {}, 'cancelled'); };
  return item;
}

/** The session of the app's pages with the download rule on, a clock to move, a disk of names, and what was shown,
 *  said and written to the log. */
function downloads(more = {}) {
  const w = { now: 10_000, origin: ORIGIN, folder: FOLDER, onDisk: new Set(), shown: [], said: [], log: [], bar: [], later: [] };
  w.ses = new EventEmitter();
  guardDownloads(w.ses, {
    origin: () => w.origin, now: () => w.now, log: (l) => w.log.push(l),
    folder: () => { if (w.folder instanceof Error) throw w.folder; return w.folder; },
    exists: (p) => [...w.onDisk].some((there) => there.toLowerCase() === p.toLowerCase()), // as Windows answers
    show: (p) => w.shown.push(p), say: (note) => w.said.push(note), progress: (v) => w.bar.push(v),
    later: (job) => w.later.push(job),
    ...more,
  });
  /** A page asks for a download: the item, and whether the app stopped it. */
  w.ask = (url, filename, total) => {
    const item = fakeItem(url, filename, total);
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    w.ses.emit('will-download', event, item, {});
    return { item, prevented: event.prevented };
  };
  /** The download ends: the file is on the disk when it completed. */
  w.end = (item, state = 'completed') => {
    if (state === 'completed' && item.savePath) w.onDisk.add(item.savePath);
    item.emit('done', {}, state);
  };
  return w;
}

test('a file from ScrutifAI on this PC is saved in the Downloads folder under its own name, with no question, and then shown in that folder', () => {
  const w = downloads();
  const { item, prevented } = w.ask(LINK, 'report.pdf', 5);
  assert.equal(prevented, false);
  assert.equal(item.savePath, path.join(FOLDER, 'report.pdf'), 'a save path is set, so Electron opens no dialog');
  assert.deepEqual(w.shown, [], 'nothing is shown before the file is there');
  w.end(item);
  assert.deepEqual(w.shown, [path.join(FOLDER, 'report.pdf')]);
  assert.deepEqual(w.said, []);
});

test('a name that is taken gets a number, also while another download with that name is still running, and capitals do not make it a new name', () => {
  const w = downloads();
  w.onDisk.add(path.join(FOLDER, 'report.pdf'));
  const second = w.ask(LINK, 'report.pdf').item;
  assert.equal(second.savePath, path.join(FOLDER, 'report (2).pdf'));
  const third = w.ask(LINK, 'Report.PDF').item; // the second is not on the disk yet
  assert.equal(third.savePath, path.join(FOLDER, 'Report (3).PDF'));
  w.end(second);
  w.end(third);
  assert.equal(w.ask(LINK, 'report.pdf').item.savePath, path.join(FOLDER, 'report (4).pdf'));
  // a name with no ending, and one that starts with a dot
  w.onDisk.add(path.join(FOLDER, 'notes'));
  w.onDisk.add(path.join(FOLDER, '.profile'));
  assert.equal(w.ask(LINK, 'notes').item.savePath, path.join(FOLDER, 'notes (2)'));
  assert.equal(w.ask(LINK, '.profile').item.savePath, path.join(FOLDER, '.profile (2)'));
});

test('a file that is already there is never written over', () => {
  const w = downloads();
  for (let n = 0; n < 30; n++) {
    const { item } = w.ask(LINK, 'everything.zip');
    assert.ok(!w.onDisk.has(item.savePath), item.savePath);
    w.end(item);
  }
  assert.equal(w.onDisk.size, 30);
});

test('a download that is not from ScrutifAI on this PC is stopped: another site, a look-alike, and what is not a web address', () => {
  const w = downloads();
  for (const url of ['https://example.com/tool.exe', 'http://127.0.0.1:9999/x.zip', 'http://127.0.0.1.example.com:8642/x.zip', 'http://localhost:8642/x.zip',
    `http://user:pass@127.0.0.1:8642/x.zip`, `blob:${ORIGIN}/1f0c`, 'data:text/plain,hello', 'file:///C:/Windows/win.ini', '', undefined]) {
    const { item, prevented } = w.ask(url, 'x.zip');
    assert.equal(prevented, true, String(url));
    assert.equal(item.savePath, '', String(url));
    assert.equal(item.listenerCount('done'), 0);
  }
  assert.deepEqual(w.shown, []);
  assert.ok(w.log.length > 0 && w.log.every((l) => l === 'app: a download that is not from ScrutifAI on this PC was stopped'));
});

test('before the sign-in link came there is no install: every download is stopped', () => {
  const w = downloads();
  w.origin = null;
  assert.equal(w.ask(LINK, 'report.pdf').prevented, true);
});

test('the name can never lead out of the Downloads folder', () => {
  const w = downloads();
  const names = ['../../evil.bat', '..\\..\\evil.bat', '/etc/passwd', 'C:\\Windows\\win.ini', '..', '.', '', '   ', 'a/b/c.txt', 'x\u0000y.txt', 'line\nbreak.txt',
    'CON', 'nul.txt', 'COM1.log', 'what?.txt', 'a:b.txt', 'tab\there.txt', 'ends with a dot.', 'ends with a space ', '<script>.html', 'a'.repeat(400) + '.txt',
    '\u202egnp.exe', undefined, null, 7];
  for (const name of names) {
    const { item, prevented } = w.ask(LINK, name);
    assert.equal(prevented, false, String(name));
    assert.equal(path.dirname(item.savePath), FOLDER, `${String(name)} -> ${item.savePath}`);
    const base = path.basename(item.savePath);
    assert.ok(base && base !== '.' && base !== '..', String(name));
    assert.doesNotMatch(base, /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*\\/]/, String(name));
    assert.doesNotMatch(base, /[. ]$/, String(name));
    assert.ok(base.length <= 200, String(name));
  }
});

test('safeName: what a Linux computer may call a file becomes a name every PC can keep', () => {
  assert.equal(safeName('report.pdf'), 'report.pdf');
  assert.equal(safeName('Screenshot from 2026-12-31 10:22:33.png'), 'Screenshot from 2026-12-31 10_22_33.png');
  assert.equal(safeName('what?.txt'), 'what_.txt');
  assert.equal(safeName('a/b/c.txt'), 'c.txt');
  assert.equal(safeName('..\\..\\evil.bat'), 'evil.bat');
  assert.equal(safeName('CON'), '_CON');
  assert.equal(safeName('nul.txt'), '_nul.txt');
  assert.equal(safeName('.bashrc'), '.bashrc');
  assert.equal(safeName('..'), 'download');
  assert.equal(safeName(''), 'download');
  assert.equal(safeName(undefined), 'download');
  assert.equal(safeName('تقرير نهائي.pdf'), 'تقرير نهائي.pdf', 'letters of any language stay');
  const long = safeName('a'.repeat(400) + '.tar.gz');
  assert.ok(long.length <= 180 && long.endsWith('.gz'), long);
});

test('freePath: null when the folder is not a full path, or when no number is free', () => {
  assert.equal(freePath('Downloads', 'a.txt', new Set(), () => false), null);
  assert.equal(freePath('', 'a.txt', new Set(), () => false), null);
  assert.equal(freePath(FOLDER, 'a.txt', new Set(), () => true), null, 'every name is taken');
  assert.equal(freePath(FOLDER, 'a.txt', new Set(), () => false), path.join(FOLDER, 'a.txt'));
});

test('a PC with no Downloads folder: Electron asks where to save, the saved file is still shown, and closing the question says nothing', () => {
  for (const folder of [new Error('no such folder'), '', null, 'Downloads']) {
    const w = downloads();
    w.folder = folder;
    const { item, prevented } = w.ask(LINK, 'report.pdf');
    assert.equal(prevented, false);
    assert.equal(item.savePath, '', 'no save path: Electron asks the person');
    item.savePath = path.resolve('/home/sam/Desktop/report.pdf'); // the person chose
    w.end(item);
    assert.deepEqual(w.shown, [path.resolve('/home/sam/Desktop/report.pdf')]);
    const closed = w.ask(LINK, 'report.pdf').item;
    w.end(closed, 'cancelled');
    assert.deepEqual(w.said, [], 'the person closed the question: nothing to say');
  }
});

test('a download that breaks off is said in plain words, once, and nothing is shown', () => {
  const w = downloads();
  const { item } = w.ask(LINK, 'recording.mp4', 1000);
  w.end(item, 'interrupted');
  assert.deepEqual(w.said, [NOT_FINISHED]);
  assert.deepEqual(w.shown, []);
  assert.match(NOT_FINISHED.title, /did not finish/);
  // the name is free again for the next try
  const again = w.ask(LINK, 'recording.mp4').item;
  assert.equal(again.savePath, path.join(FOLDER, 'recording.mp4'));
  // a download the app itself ended (it is closing) is not a fault to report
  w.end(again, 'cancelled');
  assert.equal(w.said.length, 1);
});

test('a download that broke off and waits to be taken up again is ended and said: the app has no button to take it up', () => {
  const w = downloads();
  const { item } = w.ask(LINK, 'everything.zip');
  item.emit('updated', {}, 'progressing');
  assert.equal(item.cancelled, 0);
  item.emit('updated', {}, 'interrupted'); // Electron: "interrupted but can be resumed"
  assert.equal(item.cancelled, 0, 'not ended from inside the event that tells about it');
  item.emit('updated', {}, 'interrupted');
  assert.equal(w.later.length, 1, 'asked once');
  w.later.shift()();
  assert.equal(item.cancelled, 1, 'ended, so its half file is removed');
  assert.deepEqual(w.said, [NOT_FINISHED]);
  assert.deepEqual(w.shown, []);
  assert.equal(w.bar.at(-1), -1, 'the taskbar is clear again');
  assert.ok(w.log.includes('app: a download did not finish (it broke off)'));
});

test('the folder is shown at most once a second: twenty files at once open one folder window', () => {
  const w = downloads();
  const items = [];
  for (let n = 0; n < 20; n++) items.push(w.ask(LINK, `file-${n}.txt`).item);
  for (const item of items) { w.end(item); w.now += 10; }
  assert.equal(w.shown.length, 1);
  w.now += 1000;
  const later = w.ask(LINK, 'later.txt').item;
  w.end(later);
  assert.equal(w.shown.length, 2);
});

test('a folder that cannot be shown does not break the app', () => {
  const w = downloads({ show: () => { throw new Error('no file manager'); } });
  const { item } = w.ask(LINK, 'report.pdf');
  assert.doesNotThrow(() => w.end(item));
  assert.ok(w.log.includes('app: a download was saved in the Downloads folder'));
});

test('the taskbar shows how far the downloads are: a share when every size is known, busy when one is not, nothing when none runs', () => {
  const w = downloads();
  const a = w.ask(LINK, 'a.bin', 100).item;
  assert.equal(w.bar.at(-1), 0);
  a.received = 50;
  a.emit('updated', {}, 'progressing');
  assert.equal(w.bar.at(-1), 0.5);
  const zip = w.ask(LINK, 'everything.zip', 0).item; // a zip is made as it is sent: no size
  assert.equal(w.bar.at(-1), 2);
  w.end(zip);
  assert.equal(w.bar.at(-1), 0.5);
  w.end(a);
  assert.equal(w.bar.at(-1), -1);
});

test('the log never has the link, its signature or the file name', () => {
  const w = downloads();
  w.end(w.ask(LINK, 'secret-plan.pdf').item);
  w.end(w.ask(LINK, 'secret-plan.pdf').item, 'interrupted');
  w.ask('https://example.com/secret-plan.pdf?sig=abcdef', 'secret-plan.pdf');
  w.folder = new Error('none');
  w.end(w.ask(LINK, 'secret-plan.pdf').item);
  assert.ok(w.log.length >= 4);
  for (const line of w.log) assert.doesNotMatch(line, /sig|abcdef|secret-plan|teams\/7|example\.com/, line);
});

test('main.js puts the download rule on the session of the app\'s pages, and the pages still get no preload', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.match(main, /guardDownloads\(session\.fromPartition\(APP_PARTITION\)/);
  assert.match(main, /shell\.showItemInFolder\(/);
  assert.doesNotMatch(main, /shell\.openPath\(/, 'a file is shown in its folder, never opened with its program');
  // the view of ScrutifAI's pages: exactly the settings of D4, and no preload
  const view = /new WebContentsView\(\{\s*webPreferences: \{([^}]*)\}/.exec(main);
  assert.ok(view);
  assert.doesNotMatch(view[1], /preload/);
});
