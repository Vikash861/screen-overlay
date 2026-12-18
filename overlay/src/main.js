const { app, BrowserWindow, globalShortcut, ipcMain, screen, shell, Tray, Menu, nativeImage, session, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const keyhook = require('./keyhook');

const MOVE_STEP = 40;
const isMac = process.platform === 'darwin';

// Shortcut keys per platform. On macOS, Cmd+Shift+Q is "Log Out" and Cmd+Shift+Arrows
// select text everywhere, so the Mac set uses Ctrl+Option instead.
const KEYS = isMac
  ? {
      toggle: 'Command+\\', quit: 'Control+Option+Q', focus: 'Control+Option+Space', meeting: 'Control+Option+M',
      screenshot: 'Control+Option+S',
      newChat: 'Control+Option+N', clickThrough: 'Control+Option+T',
      opacityUp: 'Control+Option+=', opacityDown: 'Control+Option+-',
      up: 'Control+Option+Up', down: 'Control+Option+Down', left: 'Control+Option+Left', right: 'Control+Option+Right',
      scrollUp: 'Control+Option+PageUp', scrollDown: 'Control+Option+PageDown',
    }
  : {
      toggle: 'Control+\\', quit: 'Control+Shift+Q', focus: 'Control+Shift+Space', meeting: 'Control+Shift+M',
      screenshot: 'Control+Shift+X', // not Ctrl+Shift+S: that's "Save as" in many apps
      newChat: 'Control+Shift+N', clickThrough: 'Control+Shift+T',
      opacityUp: 'Control+Shift+=', opacityDown: 'Control+Shift+-',
      up: 'Control+Shift+Up', down: 'Control+Shift+Down', left: 'Control+Shift+Left', right: 'Control+Shift+Right',
      scrollUp: 'Control+Shift+PageUp', scrollDown: 'Control+Shift+PageDown',
    };

// Human-readable labels for the UI and tray menu.
const label = (accel) =>
  isMac
    ? accel.replace('Command', '⌘').replace('Control', '⌃').replace('Option', '⌥').replace(/\+/g, '')
    : accel.replace('Control', 'Ctrl');
const KEY_LABELS = {
  toggle: label(KEYS.toggle),
  quit: label(KEYS.quit),
  focus: label(KEYS.focus),
  newChat: label(KEYS.newChat),
  clickThrough: label(KEYS.clickThrough),
  meeting: label(KEYS.meeting),
  screenshot: label(KEYS.screenshot),
  opacity: `${label(KEYS.opacityUp)} / ${isMac ? '−' : '-'}`,
  move: label(KEYS.up).replace(/Up$/, isMac ? '←↑→↓' : 'Arrows'),
  scroll: `${label(KEYS.scrollUp)} / PageDown`,
};

let win;
let tray;
let clickThrough = false;
let apiUrl = process.env.OVERLAY_API_URL || '';

// Only one copy of the app at a time; a second launch shows the first.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.on('second-instance', () => showWindow(true));

// ---------- settings (stored in %APPDATA%/Screen Overlay/settings.json) ----------

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch {
    return {};
  }
}

// Setting name -> environment variable the backend reads (on every request).
const SETTINGS_ENV = {
  googleApiKey: 'GOOGLE_API_KEY',
  geminiModel: 'GEMINI_MODEL',
  groqApiKey: 'GROQ_API_KEY',
  groqModel: 'GROQ_MODEL',
  claudeApiKey: 'CLAUDE_API_KEY',
  claudeModel: 'CLAUDE_MODEL',
  provider: 'LLM_PROVIDER',
  tavilyApiKey: 'TAVILY_API_KEY',
};

const PROVIDERS = ['gemini', 'groq', 'claude'];

function applySettings(s) {
  for (const [k, env] of Object.entries(SETTINGS_ENV)) {
    if (s[k]) process.env[env] = s[k];
    else if (k in s) delete process.env[env];
  }
}

/** Save only the fields given; keep the others. */
function saveSettings(changes) {
  const merged = { ...loadSettings() };
  for (const k of Object.keys(SETTINGS_ENV)) {
    if (k in changes) merged[k] = String(changes[k] ?? '').trim();
  }
  merged.provider = PROVIDERS.includes(merged.provider) ? merged.provider : 'gemini';
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(merged, null, 2));
  applySettings(merged);
  return publicSettings(merged);
}

function publicSettings(s = loadSettings()) {
  return Object.fromEntries(
    Object.keys(SETTINGS_ENV).map((k) => [k, k === 'provider' ? (PROVIDERS.includes(s.provider) ? s.provider : 'gemini') : s[k] || ''])
  );
}

// ---------- embedded backend ----------

async function startBackend() {
  if (apiUrl) return; // using an external backend
  process.env.DB_PATH = path.join(app.getPath('userData'), 'overlay.db');
  const serverPath = path.join(__dirname, '..', '..', 'backend', 'src', 'server.js');
  const { startServer } = await import(pathToFileURL(serverPath).href);
  const port = await startServer(0); // any free port
  apiUrl = `http://127.0.0.1:${port}`;
}

// ---------- window ----------

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  // The size you last chose with ⤡, else the default; never bigger than the screen.
  const saved = loadSettings().windowSize || {};
  const width = Math.min(Math.max(Number(saved.width) || 480, 320), workArea.width - 48);
  const height = Math.min(Math.max(Number(saved.height) || 680, 360), workArea.height - 48);

  win = new BrowserWindow({
    width,
    height,
    x: workArea.x + workArea.width - width - 24,
    y: workArea.y + 24,
    frame: false,
    transparent: true,
    // No resize borders (no ↔ cursors at the edges), no maximize/minimize.
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    // Clicking the overlay doesn't take focus from the window beneath it (Windows:
    // WS_EX_NOACTIVATE). The overlay becomes focusable only while you type in it.
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,        // not in the taskbar; use the tray icon or shortcuts
    hasShadow: false,
    show: false,
    icon: appIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Excluded from screen capture / screen sharing (WDA_EXCLUDEFROMCAPTURE on Windows).
  win.setContentProtection(true);

  // Stay above full-screen apps too.
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  // Links in answers open in the default browser, not inside the overlay.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // When you click back into another app, go back to non-activating.
  win.on('blur', () => { stopDrag(); win.setFocusable(false); });

  win.on('hide', () => keyhook.stop());
  keyhook.attach(win, (on) => {
    if (win && !win.isDestroyed()) win.webContents.send('typing-mode', on);
  });

  win.once('ready-to-show', () => win.showInactive());
  win.loadFile(path.join(__dirname, 'index.html'));
}

// You want to type in the overlay. On Windows: typing mode, which takes your keys
// without activating the overlay, so the app beneath (the meeting) stays active.
// Elsewhere (or if that's unavailable): give the overlay keyboard focus.
async function takeFocus() {
  if (!win) return;
  if (await keyhook.start()) return;
  win.setFocusable(true);
  win.focus();
}

// ---------- dragging by the title bar ----------
// Done by hand instead of -webkit-app-region: drag, which makes Windows treat the
// title bar as a caption (double-click maximizes, right-click opens the system menu).
let dragOrigin = null; // window position when the drag started

function startDrag() {
  if (win) dragOrigin = win.getPosition();
}

function dragTo(dx, dy) {
  if (!win || !dragOrigin || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  win.setPosition(Math.round(dragOrigin[0] + dx), Math.round(dragOrigin[1] + dy));
}

function stopDrag() {
  dragOrigin = null;
}

// ---------- resizing (only with the ⤡ button: the window has no resize edges) ----------
const MIN_SIZE = { width: 320, height: 360 };
let resizeOrigin = null; // bounds when the resize started

function startResize() {
  if (win) resizeOrigin = win.getBounds();
}

function resizeTo(dx, dy) {
  if (!win || !resizeOrigin || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  const { workArea } = screen.getDisplayMatching(resizeOrigin);
  const maxW = workArea.x + workArea.width - resizeOrigin.x;   // keep it on screen
  const maxH = workArea.y + workArea.height - resizeOrigin.y;
  win.setBounds({
    x: resizeOrigin.x,
    y: resizeOrigin.y,
    width: Math.round(Math.max(MIN_SIZE.width, Math.min(maxW, resizeOrigin.width + dx))),
    height: Math.round(Math.max(MIN_SIZE.height, Math.min(maxH, resizeOrigin.height + dy))),
  });
}

function stopResize() {
  if (!resizeOrigin || !win) return;
  resizeOrigin = null;
  // Remember the size for next time.
  const { width, height } = win.getBounds();
  const s = loadSettings();
  s.windowSize = { width, height };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}

function appIcon() {
  const p = path.join(__dirname, '..', '..', 'build', 'icon.png');
  return fs.existsSync(p) ? nativeImage.createFromPath(p) : nativeImage.createEmpty();
}

function showWindow(focus = false) {
  if (!win) return;
  if (!win.isVisible()) {
    // After hide() + show(), Windows keeps the exclude-from-capture flag, but screen
    // captures then draw the window as a black box. Re-applying the flag after the
    // window is shown fixes it. Do that while the window is fully transparent, so no
    // captured frame can ever contain it.
    win.setOpacity(0);
    win.showInactive();
    win.setContentProtection(false);
    win.setContentProtection(true);
    win.setOpacity(1);
  }
  win.setAlwaysOnTop(true, 'screen-saver');
  if (focus) {
    if (clickThrough) setClickThrough(false);
    takeFocus();
    win.webContents.send('focus-input');
  }
}

function toggleVisible() {
  if (!win) return;
  if (win.isVisible()) win.hide();
  else showWindow();
}

function move(dx, dy) {
  if (!win) return;
  const [x, y] = win.getPosition();
  win.setPosition(x + dx, y + dy);
}

function setClickThrough(on) {
  clickThrough = on;
  win.setIgnoreMouseEvents(on, { forward: true });
  win.webContents.send('click-through', on);
  updateTrayMenu();
}

// ---------- tray ----------

function createTray() {
  tray = new Tray(appIcon().resize({ width: isMac ? 18 : 16, height: isMac ? 18 : 16 }));
  tray.setToolTip('Screen Overlay');
  tray.on('click', toggleVisible);
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Show / Hide  (${KEY_LABELS.toggle})`, click: toggleVisible },
      { label: `Start / stop meeting transcript  (${KEY_LABELS.meeting})`, click: () => { showWindow(); win.webContents.send('toggle-meeting'); } },
      { label: `Screenshot to chat  (${KEY_LABELS.screenshot})`, click: takeScreenshot },
      { label: `New chat  (${KEY_LABELS.newChat})`, click: () => { showWindow(true); win.webContents.send('new-chat'); } },
      { label: `Click-through  (${KEY_LABELS.clickThrough})`, type: 'checkbox', checked: clickThrough, click: () => setClickThrough(!clickThrough) },
      { label: 'Settings…', click: () => { showWindow(true); win.webContents.send('open-settings'); } },
      { type: 'separator' },
      {
        label: isMac ? 'Open at Login' : 'Start with Windows',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
      },
      { type: 'separator' },
      { label: `Quit  (${KEY_LABELS.quit})`, click: () => app.quit() },
    ])
  );
}

// ---------- shortcuts ----------

function registerShortcuts() {
  const shortcuts = {
    [KEYS.toggle]: toggleVisible,                                  // hide / show
    [KEYS.quit]: () => app.quit(),                                 // quit
    [KEYS.up]: () => move(0, -MOVE_STEP),                          // move up
    [KEYS.down]: () => move(0, MOVE_STEP),                         // move down
    [KEYS.left]: () => move(-MOVE_STEP, 0),                        // move left
    [KEYS.right]: () => move(MOVE_STEP, 0),                        // move right
    [KEYS.focus]: () => showWindow(true),                          // focus the input
    [KEYS.newChat]: () => win.webContents.send('new-chat'),
    [KEYS.meeting]: () => win.webContents.send('toggle-meeting'),   // start / stop meeting transcript
    [KEYS.screenshot]: takeScreenshot,                              // screenshot into the chat
    [KEYS.clickThrough]: () => setClickThrough(!clickThrough),
    [KEYS.opacityUp]: () => win.webContents.send('opacity', +0.1),
    [KEYS.opacityDown]: () => win.webContents.send('opacity', -0.1),
    // Scroll the conversation without clicking into the overlay.
    [KEYS.scrollUp]: () => { showWindow(); win.webContents.send('scroll', -1); },
    [KEYS.scrollDown]: () => { showWindow(); win.webContents.send('scroll', 1); },
  };

  for (const [accel, fn] of Object.entries(shortcuts)) {
    if (!globalShortcut.register(accel, fn)) {
      console.warn(`Shortcut ${accel} is taken by another app`);
    }
  }
}

// ---------- IPC ----------

ipcMain.handle('get-config', () => ({ apiUrl, keys: KEY_LABELS, isMac }));
ipcMain.handle('get-settings', () => publicSettings());
ipcMain.handle('save-settings', (_e, s) => saveSettings(s));
ipcMain.on('hide', () => win && win.hide());
ipcMain.on('quit', () => app.quit());
ipcMain.on('want-focus', () => takeFocus());
ipcMain.on('drag-start', () => startDrag());
ipcMain.on('drag-move', (_e, dx, dy) => dragTo(dx, dy));
ipcMain.on('drag-end', () => stopDrag());
ipcMain.on('resize-start', () => startResize());
ipcMain.on('resize-move', (_e, dx, dy) => resizeTo(dx, dy));
ipcMain.on('resize-end', () => stopResize());

// ---------- screenshot ----------

const SHOT_MAX_WIDTH = 1920; // enough to read text; keeps the request small

// Capture the screen the mouse is on and attach it to the message box. The overlay is
// excluded from screen capture, so it never appears in its own screenshots.
let shooting = false;
async function takeScreenshot() {
  if (!win || shooting) return;
  shooting = true;
  try {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const sf = display.scaleFactor || 1;
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(display.size.width * sf), height: Math.round(display.size.height * sf) },
    });
    const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];
    let image = source && source.thumbnail;
    if (!image || image.isEmpty()) {
      throw new Error(isMac
        ? 'The screenshot came back empty. Allow Screen Recording for Screen Overlay in System Settings → Privacy & Security.'
        : 'The screenshot came back empty.');
    }
    if (image.getSize().width > SHOT_MAX_WIDTH) image = image.resize({ width: SHOT_MAX_WIDTH, quality: 'best' });
    const dataUrl = 'data:image/jpeg;base64,' + image.toJPEG(85).toString('base64');
    showWindow(true);
    win.webContents.send('screenshot', { dataUrl });
  } catch (err) {
    console.error('Screenshot failed:', err);
    showWindow();
    win.webContents.send('screenshot', { error: err.message });
  } finally {
    shooting = false;
  }
}

// ---------- meeting audio ----------

// The renderer asks for getDisplayMedia() to record the meeting. Answer it without a
// picker: the primary screen, plus "loopback" = all audio the computer plays (the
// other participants). Loopback audio is supported on Windows only; elsewhere only
// the microphone is recorded.
function setupMeetingAudio() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const [source] = await desktopCapturer.getSources({ types: ['screen'] });
      callback(process.platform === 'win32' ? { video: source, audio: 'loopback' } : { video: source });
    } catch (err) {
      console.error('Display media request failed:', err);
      callback({});
    }
  });
}

// ---------- lifecycle ----------

app.whenReady().then(async () => {
  if (isMac) app.dock.hide(); // no Dock icon; use the menu-bar icon and shortcuts
  else app.setAppUserModelId('com.screenoverlay.app');
  applySettings(loadSettings());
  try {
    await startBackend();
  } catch (err) {
    console.error('Backend failed to start:', err);
  }
  setupMeetingAudio();
  createWindow();
  createTray();
  registerShortcuts();
});

app.on('will-quit', () => { keyhook.stop(); globalShortcut.unregisterAll(); });
app.on('window-all-closed', () => app.quit());
