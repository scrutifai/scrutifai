// The ScrutifAI desktop app (Electron's main process).
//
// It starts `scrutifai up --host-app` as a child with no window (src/child.js, src/setup.js), shows its lines on a
// start screen, and when the sign-in link comes, shows ScrutifAI itself in the same window. A tray icon opens the
// window again and quits. Closing the window keeps ScrutifAI running.
//
// Two web pages live in the window, and they are kept apart:
//  - the start screen: a file of this app (src/start/), with a small preload (src/preload.js) for its content and
//    its three buttons. It never navigates anywhere.
//  - ScrutifAI's own pages: a view on top of it with no preload at all, a persistent session of its own, and the
//    navigation rule of src/navigation.js: only the install's own origin loads here.
// What happens when (starting, running, stopping, failed) is decided in src/state.js, the rules of the pages,
// sessions and messages are in src/wiring.js, and what becomes of a file a page downloads is in src/downloads.js.
// This file only does what they say.
'use strict';

const { app, BrowserWindow, WebContentsView, Tray, Menu, Notification, shell, session, ipcMain } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startTool, freshLink } = require('./child.js');
const { guardDownloads } = require('./downloads.js');
const { openLog } = require('./log.js');
const { keyAction, sameOrigin } = require('./navigation.js');
const { setup } = require('./setup.js');
const { initialState, screenOf, step } = require('./state.js');
const { makeMayGo, guardAppPages, guardStartPage, guardAppSession, guardStartSession, onStartScreen, whatOpenDoes } = require('./wiring.js');

const APP_ID = 'com.scrutifai.desktop';
const DOCKER_URL = 'https://docs.docker.com/get-docker/'; // the page `scrutifai up` names
const APP_PARTITION = 'persist:scrutifai'; // the sign-in of the app's pages, kept between starts
const START_PARTITION = 'scrutifai-start'; // the start screen: nothing is kept
const BACKGROUND = '#fafaf7';
const STOP_SLOW_MS = 2 * 60 * 1000; // a stop that takes longer offers Close anyway

let cfg;
try {
  // `key`: the shared value of this start. The tool gives it back in the line with the sign-in link, and a line
  // without it is not the tool's (src/lines.js). It lives in memory and in the tool's environment only.
  cfg = setup({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appDir: path.join(__dirname, '..'), home: os.homedir(), env: process.env,
    key: crypto.randomBytes(32).toString('hex') });
} catch (e) {
  // only a developer's setting can be wrong here (src/setup.js)
  process.stderr.write(`ScrutifAI: ${e.message}\n`);
  app.exit(1);
}

if (cfg) {
  // A developer's second install keeps the app's own data apart too. Before the one-instance lock: it is per folder.
  if (cfg.userData) {
    for (const dir of cfg.devFolders) fs.mkdirSync(dir, { recursive: true });
    app.setPath('userData', cfg.userData);
  }
  // Proof pictures (development only): a window that Windows counts as covered, or a screen that is off, is not
  // drawn, and then there is nothing to take a picture of.
  if (cfg.shot || cfg.shots) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  if (app.requestSingleInstanceLock()) run();
  else app.quit(); // the first one shows its window (its 'second-instance' below)
}

function run() {
  const log = openLog(cfg.logFile);
  let state = { ...initialState(), logPath: cfg.logFile };
  let win = null;
  let view = null; // ScrutifAI's own pages
  let tray = null;
  let tool = null; // `scrutifai up`
  let installer = null; // `scrutifai install-docker`, while the button's install runs
  let slowStop = null; // the wait before a stop offers Close anyway
  let leaving = false; // the app is closing: windows may close
  let linkWanted = false; // the page did not load: the next Open asks for a fresh link
  let asking = false;
  let shotTaken = false;
  const pictures = []; // proof pictures still being written

  app.setAppUserModelId(APP_ID);
  Menu.setApplicationMenu(null);

  // -- the state, and doing what it says ------------------------------------------------------------------------

  const waiting = [];
  let applying = false;
  /** Tell the state what happened. One at a time, in order, also when an effect reports something itself. */
  function dispatch(event) {
    waiting.push(event);
    if (applying) return;
    applying = true;
    try {
      while (waiting.length) {
        const before = state.phase;
        const next = step(state, waiting.shift());
        state = next.state;
        for (const effect of next.effects) perform(effect);
        showScreen();
        if (state.phase !== before) {
          log.write(`app: ${before} -> ${state.phase}`);
          trayWords();
          startPicture(state.phase);
          // a stop that hangs (Docker is frozen) must not hold the app for ever: after the wait, Close anyway shows
          if (state.phase === 'stopping') slowStop = setTimeout(() => dispatch({ type: 'stop-slow' }), STOP_SLOW_MS);
          else if (slowStop) { clearTimeout(slowStop); slowStop = null; }
        }
      }
    } finally { applying = false; }
  }

  function perform(effect) {
    switch (effect.type) {
      case 'load': showApp(effect.url); break;
      case 'start-screen': dropView(); showWindow(); break;
      case 'stop-child': if (tool) tool.stop(); break;
      case 'spawn': startUp(); break;
      case 'install-docker': installDocker(); break;
      case 'exit-app': leave(); break;
      default: break;
    }
  }

  function startUp() {
    if (!fs.existsSync(cfg.node) || !fs.existsSync(cfg.entry)) {
      log.write('app: a part of the app is missing (the carried Node or the command-line tool)');
      dispatch({ type: 'line', text: 'A part of the ScrutifAI app is missing. Install ScrutifAI again.' });
      dispatch({ type: 'exit', code: -1 });
      return;
    }
    log.write('app: starting ScrutifAI');
    // `started` has its value only after startTool returns, and a start that fails at once ends before that
    let started = null;
    let ended = false;
    started = startTool(cfg.node, cfg.upArgs, { env: cfg.childEnv, cwd: cfg.cwd, input: true, outliveApp: true, key: cfg.key }, {
      text: (line) => { log.write(line); dispatch({ type: 'line', text: line }); },
      errText: (line) => { log.write(`! ${line}`); },
      // the link itself goes to the window only: never to the log, never to the start screen
      event: (event) => { log.write('app: the sign-in link came'); dispatch({ type: 'open', url: event.url, attached: event.attached }); },
      exit: (code) => { ended = true; if (tool === started) tool = null; log.write(`app: the start command ended with code ${code}`); dispatch({ type: 'exit', code }); },
    });
    if (!ended) tool = started;
  }

  /** The button Install Docker Desktop: the tool's own `install-docker --host-app`, the same install as
   *  `scrutifai start` offers at a terminal. Its lines show on the start screen. It accepts nothing of Docker's for
   *  the person. */
  function installDocker() {
    if (!fs.existsSync(cfg.node) || !fs.existsSync(cfg.entry)) {
      dispatch({ type: 'line', text: 'A part of the ScrutifAI app is missing. Install ScrutifAI again.' });
      dispatch({ type: 'install-exit', code: -1 });
      return;
    }
    log.write('app: installing Docker Desktop');
    let started = null;
    let ended = false;
    started = startTool(cfg.node, cfg.installDockerArgs, { env: cfg.childEnv, cwd: cfg.cwd, input: true }, {
      text: (line) => { log.write(line); dispatch({ type: 'line', text: line }); },
      errText: (line) => { log.write(`! ${line}`); },
      event: () => {},
      exit: (code) => { ended = true; if (installer === started) installer = null; log.write(`app: the install of Docker Desktop ended with code ${code}`); dispatch({ type: 'install-exit', code }); },
    });
    if (!ended) installer = started;
  }

  function leave() {
    if (leaving) return;
    leaving = true;
    // An install that still downloads is asked to stop, as `up` is: by its input. Docker's own installer, once it
    // is open, stays.
    if (installer) { installer.stop(); installer = null; }
    // a proof picture that is still being saved is finished first
    Promise.allSettled(pictures).then(() => {
      log.write('app: closing');
      dropView();
      if (tray) { tray.destroy(); tray = null; }
      app.quit();
    });
  }

  // -- the window -------------------------------------------------------------------------------------------------

  function makeWindow() {
    win = new BrowserWindow({
      width: 1280, height: 860, minWidth: 640, minHeight: 480, show: false, title: 'ScrutifAI', icon: cfg.icon,
      backgroundColor: BACKGROUND,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'), partition: START_PARTITION,
        contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, spellcheck: false,
      },
    });
    const wc = win.webContents;
    guardStartPage(wc); // the start screen stays the start screen
    win.on('page-title-updated', (event) => event.preventDefault());
    win.once('ready-to-show', () => win.show());
    win.on('resize', fitView);
    win.on('close', (event) => {
      if (leaving) return;
      event.preventDefault();
      // Nothing runs after a start that failed: closing the window is Quit. Not from inside this event: the app
      // would ask to quit while Electron still handles the close it was just told to leave, and Electron then
      // drops the quit. The window would stay, with a state that says "stopped".
      if (state.phase === 'failed') { setImmediate(() => dispatch({ type: 'quit' })); return; }
      win.hide();
      if (state.phase === 'starting' || state.phase === 'running') sayStillRunning();
    });
    win.loadFile(path.join(__dirname, 'start', 'start.html'));
  }

  function showWindow() {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function showScreen() {
    if (win && !win.isDestroyed()) win.webContents.send('screen', screenOf(state));
  }

  function fitView() {
    if (!view || !win || win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  }

  /** Closing the window keeps ScrutifAI running. Said once, the first time it happens on this PC. */
  function sayStillRunning() {
    const mark = path.join(app.getPath('userData'), 'still-running-said');
    if (!tray || fs.existsSync(mark)) return;
    try {
      tray.displayBalloon({
        iconType: 'info', title: 'ScrutifAI is still running',
        content: 'Find it by the clock. To stop it, right-click its icon there and choose Quit ScrutifAI.',
      });
      fs.writeFileSync(mark, '');
    } catch { /* no note: the tray icon is still there */ }
  }

  /** A short note for the person, with no window and no button: `{ title, content }`. On Windows by the clock, as
   *  the note above. Elsewhere the desktop's own note. */
  function sayByTheClock(note) {
    try {
      if (process.platform === 'win32' && tray) tray.displayBalloon({ iconType: 'warning', title: note.title, content: note.content });
      else if (Notification.isSupported()) new Notification({ title: note.title, body: note.content }).show();
    } catch { /* no note: the log has it */ }
  }

  // -- ScrutifAI's own pages ----------------------------------------------------------------------------------------

  /** True when the page may go to an address itself. A link to another site is handed to the user's browser, at
   *  most one a second (src/wiring.js). */
  const mayGo = makeMayGo({ origin: () => state.origin, log: (line) => log.write(line), openExternal: (address) => shell.openExternal(address) });

  function makeView() {
    // D4: exactly these, and no preload. ScrutifAI's pages get nothing of Electron or Node.
    const v = new WebContentsView({
      webPreferences: { partition: APP_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
    });
    v.setBackgroundColor(BACKGROUND);
    const wc = v.webContents;
    // only pages of the install load here, in the window and in a frame. No new window, no view inside a page.
    guardAppPages(wc, { mayGo });
    wc.on('before-input-event', (event, input) => {
      const action = keyAction(input);
      if (!action) return;
      event.preventDefault();
      if (action === 'reload') wc.reload();
      else if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    });
    const failed = (why) => {
      if (view !== v) return;
      log.write(`app: the page did not load (${why})`);
      linkWanted = true;
      dispatch({ type: 'page-failed' });
    };
    wc.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) failed(String(description || code)); // -3: a load that another load replaced
    });
    wc.on('render-process-gone', (_event, details) => failed(`the page's process ended: ${details.reason}`));
    wc.on('did-finish-load', () => appPicture(v));
    return v;
  }

  function showApp(url) {
    if (!win || win.isDestroyed()) return;
    linkWanted = false;
    if (!view) {
      view = makeView();
      win.contentView.addChildView(view);
      fitView();
    }
    view.webContents.loadURL(url).catch(() => { /* 'did-fail-load' says so */ });
    showWindow();
  }

  /** Take ScrutifAI's pages away: the start screen under them shows again. */
  function dropView() {
    if (!view) return;
    const v = view;
    view = null;
    try { if (win && !win.isDestroyed()) win.contentView.removeChildView(v); } catch { /* already gone */ }
    try { v.webContents.close(); } catch { /* already gone */ }
  }

  function guardSessions() {
    // ScrutifAI's pages: the clipboard and full screen, for pages of the install. Nothing else.
    guardAppSession(session.fromPartition(APP_PARTITION), { origin: () => state.origin });
    // a file a page downloads: saved in the Downloads folder with no question, then shown there (src/downloads.js)
    guardDownloads(session.fromPartition(APP_PARTITION), {
      origin: () => state.origin, log: (line) => log.write(line),
      folder: () => app.getPath('downloads'),
      // lstat: a link that leads nowhere is a name that is taken too
      exists: (file) => { try { fs.lstatSync(file); return true; } catch { return false; } },
      show: (file) => shell.showItemInFolder(file),
      say: sayByTheClock,
      progress: (value) => { if (win && !win.isDestroyed()) win.setProgressBar(value); },
    });
    // the start screen asks for nothing
    guardStartSession(session.fromPartition(START_PARTITION));
  }

  /** What ScrutifAI answers the page that is open: 'in' (signed in), 'out' (nobody is signed in: the session ended,
   *  or Sign out was pressed) or 'silent' (no answer, or the answer of a server that is not well). */
  async function pageAnswer() {
    try {
      const res = await session.fromPartition(APP_PARTITION).fetch(`${state.origin}/me`, { signal: AbortSignal.timeout(5000) });
      if (res.status === 401) return 'out';
      return res.status >= 500 ? 'silent' : 'in';
    } catch { return 'silent'; }
  }

  /** "Open ScrutifAI": show the window. When the page is signed out, did not load or gets no answer, ask the tool
   *  for a fresh sign-in link. When none comes, ScrutifAI is gone: the state says what the screen shows then. */
  async function openAgain() {
    showWindow();
    if (state.phase !== 'running' || asking) return;
    asking = true;
    try {
      const what = await whatOpenDoes({
        wanted: linkWanted,
        answer: pageAnswer,
        link: () => {
          log.write('app: asking for a fresh sign-in link');
          const how = { env: cfg.childEnv, cwd: cfg.cwd, key: cfg.key };
          return freshLink(cfg.node, cfg.openArgs, how, { text: (line) => log.write(line) });
        },
      });
      if (what && what.type === 'gone') {
        log.write('app: no fresh sign-in link came, ScrutifAI does not answer');
        linkWanted = true; // the page is dropped now: the next Open must ask for a link again, whatever the page said
      }
      if (what) dispatch(what);
    } finally { asking = false; }
  }

  // -- the tray ---------------------------------------------------------------------------------------------------

  function makeTray() {
    tray = new Tray(cfg.icon);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open ScrutifAI', click: () => { void openAgain(); } },
      { type: 'separator' },
      { label: 'Quit ScrutifAI', click: () => dispatch({ type: 'quit' }) },
    ]));
    tray.on('click', () => { void openAgain(); });
    trayWords();
  }

  function trayWords() {
    if (!tray) return;
    const words = { starting: 'ScrutifAI is starting', running: 'ScrutifAI is running', stopping: 'ScrutifAI is stopping', failed: 'ScrutifAI is not running' };
    tray.setToolTip(words[state.phase] || 'ScrutifAI');
  }

  // -- proof pictures (development only: src/setup.js never sets these in a packaged app) ---------------------------

  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** After a proof picture (or the try at one): quit as Quit does, when the developer asked for that. */
  function quitAfterPicture() {
    if (cfg.quitAfterShot) setTimeout(() => dispatch({ type: 'quit' }), cfg.quitAfterShot * 1000);
  }

  /** A picture of a page. A page that was not drawn yet gives none: three tries. */
  async function capture(contents) {
    for (let n = 0; ; n++) {
      try {
        const image = await contents.capturePage();
        if (!image.isEmpty()) return image;
        throw new Error('the picture is empty');
      } catch (e) {
        if (n >= 2) throw e;
        await later(1500);
      }
    }
  }

  function save(file, image) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, image.toPNG());
    log.write(`app: saved a picture, ${path.basename(file)}`);
  }

  /** A picture of the start screen in this phase. */
  function startPicture(phase) {
    if (!cfg.shots || !['starting', 'failed', 'stopping'].includes(phase)) return;
    pictures.push((async () => {
      await later(phase === 'starting' ? 2500 : 900);
      if (!win || win.isDestroyed() || view) return;
      save(path.join(cfg.shots, `${phase}.png`), await capture(win.webContents));
    })().catch((e) => log.write(`app: no picture: ${e.message}`)).then(() => { if (phase === 'failed') quitAfterPicture(); }));
  }

  /** A picture of the app's page, once, after it has loaded and drawn. */
  function appPicture(v) {
    if (!cfg.shot || shotTaken) return;
    const url = v.webContents.getURL();
    if (!sameOrigin(url, state.origin) || new URL(url).pathname.startsWith('/auth/')) return;
    shotTaken = true;
    pictures.push((async () => {
      await later(5000);
      if (view !== v) return;
      save(cfg.shot, await capture(v.webContents));
    })().catch((e) => log.write(`app: no picture: ${e.message}`)).then(quitAfterPicture));
  }

  // -- the app ----------------------------------------------------------------------------------------------------

  // only the start screen's own messages, and only the words of its buttons (src/wiring.js)
  onStartScreen(ipcMain, {
    sender: () => (win && !win.isDestroyed() ? win.webContents : null),
    ready: showScreen,
    press: (action) => {
      if (action === 'get-docker') shell.openExternal(DOCKER_URL).catch(() => {});
      else dispatch({ type: action }); // retry, quit, install-docker, close-anyway
    },
  });

  // started a second time (the icon was clicked again): show the one that runs
  app.on('second-instance', () => { log.write('app: started a second time, showing the window that is open'); void openAgain(); });
  // the window is hidden, not closed, while ScrutifAI runs: the app stays in the tray
  app.on('window-all-closed', () => {});
  // any other way of quitting takes the same path as Quit: ScrutifAI is stopped first
  app.on('before-quit', (event) => {
    if (leaving) return;
    event.preventDefault();
    // after this event, for the same reason as in the window's 'close'
    setImmediate(() => dispatch({ type: 'quit' }));
  });
  // no page of this app may open a window or a view of its own
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });

  app.whenReady().then(() => {
    log.write(`app: started (version ${app.getVersion()})`);
    guardSessions();
    makeWindow();
    makeTray();
    startPicture('starting');
    startUp();
  });
}
