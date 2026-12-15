// Typing into the overlay without activating it (Windows only).
//
// The overlay window never becomes the active window, so the app beneath it (e.g. the
// meeting) stays active and looks untouched. While "typing mode" is on, a low-level
// keyboard hook takes your keystrokes before they reach the active app and hands them
// to the overlay's page instead. Typing mode ends with Esc, a click outside the
// overlay, Alt/Win key combos (Alt+Tab etc.), or hiding the overlay.
//
// Nothing is recorded or stored: keys are only forwarded to the overlay's text box,
// and only while typing mode is on. Outside typing mode there is no keyboard hook.

const { screen } = require('electron');

let koffi, api; // loaded lazily, Windows only

const WH_KEYBOARD_LL = 13;
const WH_MOUSE_LL = 14;
const WM_KEYDOWN = 0x100, WM_SYSKEYDOWN = 0x104;
const MOUSE_DOWNS = new Set([0x201, 0x204, 0x207, 0x20B]); // L, R, M, X button down

// Keys Chromium handles on key-down (editing, moving the caret).
const NAMED = {
  0x08: 'Backspace', 0x09: 'Tab', 0x0D: 'Enter', 0x21: 'PageUp', 0x22: 'PageDown',
  0x23: 'End', 0x24: 'Home', 0x25: 'Left', 0x26: 'Up', 0x27: 'Right', 0x28: 'Down',
  0x2E: 'Delete',
};
const SHIFT = new Set([0x10, 0xA0, 0xA1]);
const CTRL = new Set([0x11, 0xA2, 0xA3]);
const RALT = 0xA5;                      // AltGr on many layouts
const LALT = new Set([0x12, 0xA4]);
const WIN = new Set([0x5B, 0x5C]);
const CAPS = 0x14;

function loadApi() {
  if (api) return api;
  koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const KBD = koffi.struct('KBDLLHOOKSTRUCT', {
    vkCode: 'uint32', scanCode: 'uint32', flags: 'uint32', time: 'uint32', extra: 'uintptr',
  });
  const MOUSE = koffi.struct('MSLLHOOKSTRUCT', {
    x: 'int32', y: 'int32', mouseData: 'uint32', flags: 'uint32', time: 'uint32', extra: 'uintptr',
  });
  const HookProc = koffi.proto('intptr __stdcall HookProc(int nCode, uintptr wParam, void *lParam)');
  api = {
    KBD, MOUSE, HookProc,
    SetWindowsHookExW: user32.func('void * __stdcall SetWindowsHookExW(int id, HookProc *fn, void *mod, uint32 thread)'),
    UnhookWindowsHookEx: user32.func('bool __stdcall UnhookWindowsHookEx(void *hook)'),
    CallNextHookEx: user32.func('intptr __stdcall CallNextHookEx(void *hook, int nCode, uintptr wParam, void *lParam)'),
    GetModuleHandleW: kernel32.func('void * __stdcall GetModuleHandleW(void *name)'),
    GetKeyState: user32.func('int16 __stdcall GetKeyState(int vk)'),
    ToUnicodeEx: user32.func('int __stdcall ToUnicodeEx(uint32 vk, uint32 scan, void *state, void *buf, int cch, uint32 flags, void *hkl)'),
    GetKeyboardLayout: user32.func('void * __stdcall GetKeyboardLayout(uint32 thread)'),
    GetForegroundWindow: user32.func('void * __stdcall GetForegroundWindow()'),
    GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(void *hwnd, void *pid)'),
  };
  return api;
}

/** True when typing without activation can work here. */
function supported() {
  if (process.platform !== 'win32') return false;
  try { loadApi(); return true; } catch (err) {
    console.error('Keyboard hook unavailable:', err.message);
    return false;
  }
}

let win = null;
let onChange = () => {};
let active = false;
let kbHook = null, mouseHook = null, kbCb = null, mouseCb = null;
const mods = { shift: false, ctrl: false, altgr: false };

function attach(browserWindow, changed) {
  win = browserWindow;
  onChange = changed || onChange;
}

function isActive() { return active; }

async function start() {
  if (active || !win || !supported()) return active;
  const a = api;
  // Make the page behave as focused (caret, focus events) while the window isn't.
  try {
    const dbg = win.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  } catch (err) {
    console.error('Focus emulation failed:', err.message);
  }
  const mod = a.GetModuleHandleW(null);
  kbCb = koffi.register(onKey, koffi.pointer(a.HookProc));
  mouseCb = koffi.register(onMouse, koffi.pointer(a.HookProc));
  kbHook = a.SetWindowsHookExW(WH_KEYBOARD_LL, kbCb, mod, 0);
  mouseHook = a.SetWindowsHookExW(WH_MOUSE_LL, mouseCb, mod, 0);
  if (!kbHook) { stop(); return false; }
  mods.shift = (a.GetKeyState(0x10) & 0x8000) !== 0;
  mods.ctrl = (a.GetKeyState(0x11) & 0x8000) !== 0;
  mods.altgr = false;
  active = true;
  onChange(true);
  return true;
}

function stop() {
  const wasActive = active;
  active = false;
  if (api) {
    if (kbHook) api.UnhookWindowsHookEx(kbHook);
    if (mouseHook) api.UnhookWindowsHookEx(mouseHook);
    if (kbCb) koffi.unregister(kbCb);
    if (mouseCb) koffi.unregister(mouseCb);
  }
  kbHook = mouseHook = kbCb = mouseCb = null;
  if (win && !win.isDestroyed()) {
    const dbg = win.webContents.debugger;
    if (dbg.isAttached()) {
      dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }
  }
  if (wasActive) onChange(false);
}

// ---------- hooks (keep these fast: Windows drops slow hooks) ----------

function onKey(nCode, wParam, lParam) {
  const pass = () => api.CallNextHookEx(null, nCode, wParam, lParam);
  if (nCode < 0 || !active) return pass();
  const { vkCode: vk, scanCode: scan } = koffi.decode(lParam, api.KBD);
  const msg = Number(wParam);
  const down = msg === WM_KEYDOWN || msg === WM_SYSKEYDOWN;

  // Modifiers always reach the system (so its key state stays right).
  if (SHIFT.has(vk)) { mods.shift = down; return pass(); }
  if (CTRL.has(vk)) { mods.ctrl = down; return pass(); }
  if (vk === RALT) { mods.altgr = down; return pass(); }
  if (vk === CAPS) return pass();

  // Alt / Win combos (Alt+Tab, Win+D, …) belong to Windows: leave typing mode.
  if (LALT.has(vk) || WIN.has(vk)) { setImmediate(stop); return pass(); }

  // The overlay's own global shortcuts (Ctrl+Shift+…, Ctrl+\) must still work.
  const ctrl = mods.ctrl && !mods.altgr;
  if (ctrl && (mods.shift || vk === 0xDC)) return pass();

  if (vk === 0x1B) { if (down) setImmediate(stop); return 1; } // Esc: done typing

  if (down) {
    const ch = ctrl ? '' : toChar(vk, scan);
    setImmediate(() => deliver(vk, ch, ctrl, mods.shift));
  }
  return 1; // swallow: the app beneath never sees it
}

function onMouse(nCode, wParam, lParam) {
  if (nCode >= 0 && active && MOUSE_DOWNS.has(Number(wParam))) {
    const { x, y } = koffi.decode(lParam, api.MOUSE);
    setImmediate(() => {
      if (!win || win.isDestroyed()) return stop();
      const p = screen.screenToDipPoint({ x, y });
      const b = win.getBounds();
      const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
      if (!inside || !win.isVisible()) stop();
    });
  }
  return api.CallNextHookEx(null, nCode, wParam, lParam);
}

const keyState = Buffer.alloc(256);
const charBuf = Buffer.alloc(32);

// The character this key types with the user's current keyboard layout.
function toChar(vk, scan) {
  keyState.fill(0);
  if (mods.shift) keyState[0x10] = 0x80;
  if (mods.altgr) { keyState[0x11] = 0x80; keyState[0x12] = 0x80; }
  if (api.GetKeyState(CAPS) & 1) keyState[CAPS] = 0x01;
  const thread = api.GetWindowThreadProcessId(api.GetForegroundWindow(), null);
  const layout = api.GetKeyboardLayout(thread);
  // flag 0x4: don't disturb the keyboard state (dead keys) of the app beneath
  const n = api.ToUnicodeEx(vk, scan, keyState, charBuf, 16, 0x4, layout);
  if (n <= 0) return '';
  const s = charBuf.toString('utf16le', 0, n * 2);
  return /[\x00-\x1f\x7f]/.test(s) ? '' : s;
}

function deliver(vk, ch, ctrl, shift) {
  if (!active || !win || win.isDestroyed()) return;
  const wc = win.webContents;
  const modifiers = [];
  if (shift) modifiers.push('shift');
  if (ctrl) modifiers.push('control');
  const press = (keyCode) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };

  if (NAMED[vk]) {
    if (vk === 0x0D && shift) {          // Shift+Enter: new line
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers });
      wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers });
    } else {
      press(NAMED[vk]);
    }
    return;
  }
  if (ctrl) {                            // Ctrl+A / C / V / X / Z / Y …
    if ((vk >= 0x41 && vk <= 0x5A) || (vk >= 0x30 && vk <= 0x39)) {
      press(String.fromCharCode(vk).toLowerCase());
    }
    return;
  }
  if (ch) {
    for (const c of ch) wc.sendInputEvent({ type: 'char', keyCode: c });
  }
}

module.exports = { supported, attach, start, stop, isActive };
