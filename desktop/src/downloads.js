// What the app does with a file a page of ScrutifAI downloads. No Electron is loaded here: src/main.js hands in
// Electron's objects, and test/downloads.test.js hands in stand-ins.
//
// Without this, Electron asks where to save every file in a window of its own, and says nothing when the file is
// there or when the download broke off. With it:
//  - only a file from the install's own origin is taken. Anything else is stopped.
//  - it is saved in the PC's Downloads folder under its own name, with no question. A name that is taken gets a
//    number: a file is never written over. The name is cleaned first, so it can only be a file in that folder.
//  - when it is there, the folder is shown with the file marked, at most once a second. The file is never opened.
//  - a download that broke off is said in plain words.
// The page tells the app nothing: the app reads the address and the name from the download itself.
'use strict';

const path = require('node:path');
const { oncePer, sameOrigin } = require('./navigation.js');

const SHOW_GAP_MS = 1000;
const MAX_NAME = 180;
const MAX_ENDING = 20;
const MAX_COPIES = 999;
const NO_NAME = 'download';
/** What the person reads when a download broke off (src/main.js shows it by the clock). */
const NOT_FINISHED = { title: 'The download did not finish', content: 'Press Download again.' };

// Signs no file name may have on Windows, the signs that are not printed, and the ones that turn the reading
// direction of a name around (a name could then show another ending than it has).
const NOT_IN_A_NAME = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*]/g;
// Names Windows keeps for devices, with any ending.
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/** The name a downloaded file is kept under: the last part of `name`, with every sign a PC cannot keep in a file
 *  name replaced, no dot or space at its end, not a device's name, and not too long. Never empty, never a path. */
function safeName(name) {
  let n = typeof name === 'string' ? name : '';
  n = n.split(/[\\/]/).pop().replace(NOT_IN_A_NAME, '_').trim().replace(/[. ]+$/, '');
  if (!n) return NO_NAME;
  if (DEVICE.test(n)) n = `_${n}`;
  if (n.length > MAX_NAME) {
    const dot = n.lastIndexOf('.');
    const ending = dot > 0 && n.length - dot <= MAX_ENDING ? n.slice(dot) : '';
    n = n.slice(0, MAX_NAME - ending.length).replace(/[. ]+$/, '') + ending;
  }
  return n;
}

const keyOf = (file) => file.toLowerCase(); // Windows takes Report.pdf and report.pdf for one file

/** Where a file named `name` can be saved in `folder` without writing over anything: the name itself, or the name
 *  with a number. `taken`: the places of downloads that still run (by `keyOf`). `exists(path)`: something is there.
 *  Null when `folder` is not a full path, when the place would not be a file of that folder, or when no number is
 *  free. */
function freePath(folder, name, taken, exists) {
  if (typeof folder !== 'string' || !folder || !path.isAbsolute(folder)) return null;
  const home = path.resolve(folder);
  const dot = name.lastIndexOf('.');
  const [stem, ending] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 1; n <= MAX_COPIES; n++) {
    const file = path.resolve(home, n === 1 ? name : `${stem} (${n})${ending}`);
    if (path.dirname(file) !== home) return null;
    if (!taken.has(keyOf(file)) && !exists(file)) return file;
  }
  return null;
}

/** The rule for the downloads of ScrutifAI's pages. `ses`: the session of the app's pages.
 *  `d.origin()`: the install's origin, or null before the link came. `d.folder()`: the PC's Downloads folder (it may
 *  throw). `d.exists(path)`. `d.show(path)`: show a saved file in its folder. `d.say(note)`: tell the person, with
 *  `{ title, content }`. `d.progress(value)`: 0 to 1 how far the downloads are, 2 busy with no size known, -1 none
 *  runs. `d.log(line)`. `d.now`, `d.later`: tests. */
function guardDownloads(ses, d) {
  const mayShow = oncePer(SHOW_GAP_MS, d.now);
  const later = d.later || setImmediate;
  const taken = new Set();
  const running = new Set();

  function tell() {
    if (!d.progress) return;
    if (running.size === 0) { d.progress(-1); return; }
    let got = 0;
    let all = 0;
    for (const item of running) {
      const total = item.getTotalBytes();
      if (!(total > 0)) { d.progress(2); return; } // a zip is made as it is sent: no size
      all += total;
      got += Math.min(item.getReceivedBytes(), total);
    }
    d.progress(got / all);
  }

  ses.on('will-download', (event, item) => {
    if (!sameOrigin(item.getURL(), d.origin())) {
      event.preventDefault();
      d.log('app: a download that is not from ScrutifAI on this PC was stopped');
      return;
    }
    let file = null;
    try { file = freePath(d.folder(), safeName(item.getFilename()), taken, d.exists); } catch { /* no folder: below */ }
    if (file) {
      taken.add(keyOf(file));
      item.setSavePath(file); // with a save path Electron asks nothing
    } else {
      d.log('app: this PC gave no Downloads folder, so the person is asked where to save the file');
    }
    running.add(item);
    tell();
    let brokeOff = false;
    item.on('updated', (_event, state) => {
      // 'interrupted' here: it broke off and could be taken up again. Electron then waits for someone to ask for
      // that, and the app has no button for it. So the download is ended, and its 'done' below says so. Not from
      // inside this event: Chromium does not let a download be ended while it is telling about that download.
      if (state === 'interrupted' && !brokeOff) {
        brokeOff = true;
        later(() => { try { item.cancel(); } catch { /* already over */ } });
        return;
      }
      tell();
    });
    item.once('done', (_event, state) => {
      running.delete(item);
      if (file) taken.delete(keyOf(file));
      tell();
      if (state === 'completed') {
        const saved = file || item.getSavePath();
        d.log(file ? 'app: a download was saved in the Downloads folder' : 'app: a download was saved where the person chose');
        if (saved && mayShow()) { try { d.show(saved); } catch { /* no file manager: the file is saved all the same */ } }
        return;
      }
      const fault = brokeOff || state === 'interrupted';
      d.log(`app: a download did not finish (${fault ? 'it broke off' : 'it was ended'})`);
      // 'cancelled' with no break: the person closed Electron's question, or the app is closing. Not a fault to report.
      if (fault) { try { d.say(NOT_FINISHED); } catch { /* no note: the log has it */ } }
    });
  });
}

module.exports = { NOT_FINISHED, SHOW_GAP_MS, guardDownloads, safeName, freePath };
