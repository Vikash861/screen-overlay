const $ = (id) => document.getElementById(id);
const els = {
  app: $('app'),
  title: $('chat-title'),
  status: $('status'),
  sidebar: $('sidebar'),
  list: $('chat-list'),
  messages: $('messages'),
  form: $('composer'),
  input: $('input'),
  send: $('send'),
  btnMeet: $('btn-meet'),
  meetbar: $('meetbar'),
  meetRec: $('meet-rec'),
  meetTime: $('meet-time'),
  meetStatus: $('meet-status'),
  meetPending: $('meet-pending'),
  meetSum: $('meet-sum'),
  meetStop: $('meet-stop'),
};
let emptyHTML = els.messages.innerHTML;

// Fill the shortcut hints with this platform's keys.
function fillKeyHints(keys) {
  els.messages.querySelectorAll('[data-key]').forEach((td) => {
    td.textContent = keys[td.dataset.key] || '';
  });
  emptyHTML = els.messages.innerHTML;
}

let API = 'http://127.0.0.1:8000';
let currentChat = null;   // { id, name, ... } or null for an unsaved new chat
let busy = false;
let opacity = 1;

// ---------- API ----------

async function api(path, opts = {}) {
  // Never wait forever: the backend gives up on a model after 45s and tries others,
  // so 3 minutes means something is really stuck.
  const timeoutMs = opts.timeoutMs || 180000;
  let res;
  try {
    res = await fetch(API + path, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new Error(`No answer after ${Math.round(timeoutMs / 1000)}s. Try again.`);
    throw new Error(`Can't reach the backend: ${err.message}`);
  }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch {}
    throw new Error(`${res.status}: ${detail}`);
  }
  return res.status === 204 ? null : res.json();
}

async function checkHealth() {
  try {
    const h = await api('/health');
    els.status.className = 'dot ' + (h.api_key_set ? 'ok' : 'warn');
    els.status.title = h.api_key_set ? `Connected · ${h.model}` : 'API key missing: open Settings';
    renderModelBar(h);
    return h;
  } catch {
    els.status.className = 'dot err';
    els.status.title = `Backend not reachable at ${API}`;
  }
}

// ---------- provider switch (Gemini | Groq | Claude) on the home screen ----------

const NAMES = { gemini: 'Gemini', groq: 'Groq', claude: 'Claude' };
const keySet = (h, p) => Boolean(h && h[`${p}_key_set`]);

function renderModelBar(h) {
  // Backups, in the order the backend tries them (free tiers first).
  const others = ['gemini', 'groq', 'claude'].filter((p) => p !== h.provider);
  const backups = others.filter((p) => keySet(h, p));
  document.querySelectorAll('#modelbar [data-provider]').forEach((b) => {
    b.classList.toggle('active', b.dataset.provider === h.provider);
    b.classList.toggle('nokey', !keySet(h, b.dataset.provider));
  });
  const hint = $('model-hint');
  const model = h.model.split(' · ')[1] || '';
  if (!keySet(h, h.provider)) {
    hint.textContent = `${NAMES[h.provider]} key missing: click to add`;
    hint.className = 'warn';
  } else if (backups.length) {
    hint.textContent = `${model} · ${backups.map((p) => NAMES[p]).join(', ')} as backup`;
    hint.className = '';
  } else {
    hint.textContent = `${model} · add a ${NAMES[others[0]]} key for backup`;
    hint.className = 'muted-link';
  }
  hint.dataset.missing = !keySet(h, h.provider) ? h.provider : backups.length ? '' : others[0];
}

document.querySelectorAll('#modelbar [data-provider]').forEach((b) => {
  b.onclick = async () => {
    await window.overlay.saveSettings({ provider: b.dataset.provider });
    const h = await checkHealth();
    if (h && !keySet(h, b.dataset.provider)) openSettings(b.dataset.provider);
    els.input.focus();
  };
});
$('model-hint').onclick = () => {
  const missing = $('model-hint').dataset.missing;
  if (missing) openSettings(missing);
};

// ---------- minimal, safe Markdown ----------

function escapeHTML(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank">$2</a>');
}

function renderMarkdown(src) {
  const out = [];
  const parts = escapeHTML(src).split(/```/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const code = part.replace(/^[\w+-]*\n/, '');
      out.push(`<pre><button class="copy">copy</button><code>${code.replace(/\n$/, '')}</code></pre>`);
      return;
    }
    let list = null;
    let para = [];
    const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join('<br>'))}</p>`); para = []; } };
    const flushList = () => { if (list) { out.push(`<${list.type}>${list.items.map((x) => `<li>${inline(x)}</li>`).join('')}</${list.type}>`); list = null; } };
    for (const line of part.split('\n')) {
      let m;
      if ((m = line.match(/^\s*[-*]\s+(.*)/)) || (m = line.match(/^\s*\d+[.)]\s+(.*)/))) {
        flushPara();
        const type = /^\s*\d/.test(line) ? 'ol' : 'ul';
        if (!list || list.type !== type) { flushList(); list = { type, items: [] }; }
        list.items.push(m[1]);
      } else if ((m = line.match(/^(#{1,3})\s+(.*)/))) {
        flushPara(); flushList();
        out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
      } else if (!line.trim()) {
        flushPara(); flushList();
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara(); flushList();
  });
  return out.join('');
}

// ---------- rendering ----------

function scrollToBottom() { els.messages.scrollTop = els.messages.scrollHeight; }

function clearMessages() { els.messages.innerHTML = ''; }

function addMessage(m) {
  if (els.messages.querySelector('.empty')) clearMessages();
  let node;
  if (m.role === 'tool') {
    node = document.createElement('details');
    node.className = 'tool';
    let args = '';
    try { args = JSON.parse(m.tool_args || '{}').query || ''; } catch {}
    node.innerHTML = `<summary>🔎 ${escapeHTML(m.tool_name || 'tool')}${args ? ': ' + escapeHTML(args) : ''}</summary><pre>${escapeHTML(m.content)}</pre>`;
  } else {
    node = document.createElement('div');
    node.className = `msg ${m.role}`;
    if (m.role === 'ai') node.innerHTML = renderMarkdown(m.content);
    else node.textContent = m.content;
    // Screenshots: local data URLs while sending, stored files when reopening a chat.
    const srcs = m.imageUrls || (m.images || []).map((f) => `${API}/chats/${m.chat_id}/images/${encodeURIComponent(f)}`);
    if (srcs.length) {
      const box = document.createElement('div');
      box.className = 'msg-shots';
      for (const src of srcs) {
        const img = document.createElement('img');
        img.src = src;
        img.alt = 'screenshot';
        box.appendChild(img);
      }
      node.appendChild(box);
    }
  }
  els.messages.appendChild(node);
  scrollToBottom();
  return node;
}

function showEmpty() {
  els.messages.innerHTML = emptyHTML;
}

// copy buttons on code blocks; open links in the default browser via target=_blank
els.messages.addEventListener('click', (e) => {
  if (e.target.classList.contains('copy')) {
    const code = e.target.parentElement.querySelector('code').innerText;
    navigator.clipboard.writeText(code);
    e.target.textContent = 'copied';
    setTimeout(() => (e.target.textContent = 'copy'), 1200);
  }
});

// ---------- chats ----------

async function loadChatList() {
  try {
    const chats = await api('/chats');
    els.list.innerHTML = '';
    if (!chats.length) els.list.innerHTML = '<li style="color:var(--muted)">No chats yet</li>';
    for (const c of chats) {
      const li = document.createElement('li');
      if (currentChat && currentChat.id === c.id) li.classList.add('active');
      const date = new Date(c.updated_at).toLocaleDateString();
      li.innerHTML = `<span class="name"></span><span class="date">${date}</span><button title="Delete">🗑</button>`;
      li.querySelector('.name').textContent = c.name;
      li.onclick = () => { openChat(c.id); els.sidebar.classList.add('hidden'); };
      li.querySelector('button').onclick = async (e) => {
        e.stopPropagation();
        await api(`/chats/${c.id}`, { method: 'DELETE' });
        if (currentChat && currentChat.id === c.id) newChat();
        loadChatList();
      };
      els.list.appendChild(li);
    }
  } catch (err) {
    els.list.innerHTML = `<li style="color:#fca5a5">${escapeHTML(err.message)}</li>`;
  }
}

/** The open chat, created on the server first if it is still unsaved. */
async function ensureChat() {
  if (!currentChat) {
    currentChat = await api('/chats', { method: 'POST', body: {} });
    els.title.textContent = currentChat.name;
  }
  return currentChat;
}

async function openChat(id) {
  try {
    const chat = await api(`/chats/${id}`);
    currentChat = chat;
    els.title.textContent = chat.name;
    clearMessages();
    // Messages and meeting transcript lines, in time order.
    const items = [
      ...chat.messages.map((m) => ({ at: m.created_at, show: () => addMessage(m) })),
      ...(chat.transcripts || []).map((t) => ({ at: t.created_at, show: () => addTranscript(t) })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    if (!items.length) showEmpty();
    items.forEach((i) => i.show());
    renderDocs(chat.documents || []);
  } catch (err) {
    addMessage({ role: 'error', content: err.message });
  }
}

function newChat() {
  currentChat = null;
  els.title.textContent = 'New chat';
  showEmpty();
  renderDocs([]);
  els.input.focus();
}

async function send(text) {
  const images = pendingShots.slice();
  if (busy || (!text.trim() && !images.length)) return;
  busy = true;
  els.send.disabled = true;
  clearShots();

  addMessage({ role: 'user', content: text, imageUrls: images });
  const thinking = addMessage({ role: 'ai', content: '' });
  thinking.innerHTML = '<span class="thinking">Thinking…</span>';

  try {
    await ensureChat();
    const res = await api(`/chats/${currentChat.id}/messages`, { method: 'POST', body: { content: text, images } });
    thinking.remove();
    currentChat = { ...currentChat, ...res.chat };
    els.title.textContent = res.chat.name;
    res.new_messages.filter((m) => m.role !== 'user').forEach(addMessage);
    if (res.fallback) {
      const note = document.createElement('div');
      note.className = 'model-note';
      note.textContent = `Answered by ${res.model}: your chosen model was unavailable.`;
      els.messages.appendChild(note);
      scrollToBottom();
    }
  } catch (err) {
    thinking.remove();
    addMessage({ role: 'error', content: err.message });
    if (images.length && !pendingShots.length) { pendingShots = images; renderShots(); } // try again
  } finally {
    busy = false;
    els.send.disabled = false;
    els.input.focus();
  }
}

// ---------- input ----------

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = Math.min(els.input.scrollHeight, 140) + 'px';
}

els.input.addEventListener('input', autosize);
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    els.form.requestSubmit();
  } else if (e.key === 'Escape') {
    window.overlay.hide();
  }
});
els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = els.input.value;
  if (busy || (!text.trim() && !pendingShots.length)) return;
  els.input.value = '';
  autosize();
  send(text);
});

// ---------- screenshots ----------
// The screenshot shortcut (or pasting an image) attaches it above the message box;
// it is sent with your next message.

const MAX_SHOTS = 4;
const shotsEl = $('shots');
let pendingShots = []; // data URLs

function renderShots() {
  shotsEl.innerHTML = '';
  shotsEl.classList.toggle('hidden', !pendingShots.length);
  pendingShots.forEach((src, i) => {
    const item = document.createElement('span');
    item.className = 'shot';
    item.innerHTML = '<img alt="screenshot"><button type="button" title="Remove">✕</button>';
    item.querySelector('img').src = src;
    item.querySelector('button').onclick = () => { pendingShots.splice(i, 1); renderShots(); };
    shotsEl.appendChild(item);
  });
  const listening = typeof meeting !== 'undefined' && meeting.active;
  els.input.placeholder = pendingShots.length
    ? 'Ask about the screenshot… (Enter to send)'
    : listening
      ? 'Listening… what anyone says appears here (Enter to send)'
      : 'Message…  (Enter to send, Shift+Enter newline)';
}

function addShot(dataUrl) {
  if (pendingShots.length >= MAX_SHOTS) pendingShots.shift(); // keep the newest
  pendingShots.push(dataUrl);
  renderShots();
}

function clearShots() {
  pendingShots = [];
  renderShots();
}

/** Any image -> JPEG data URL, at most 1920 px wide (keeps requests small). */
function shrinkImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1920 / img.width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => reject(new Error('Could not read that image'));
    img.src = src;
  });
}

window.overlay.on('screenshot', ({ dataUrl, error }) => {
  if (error) return addMessage({ role: 'error', content: `Screenshot failed: ${error}` });
  addShot(dataUrl);
  els.input.focus();
});

// Paste an image (e.g. copied from Snipping Tool) into the message box.
els.input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return; // plain text: normal paste
  e.preventDefault();
  for (const file of files) {
    const reader = new FileReader();
    reader.onload = () => shrinkImage(reader.result).then(addShot)
      .catch((err) => addMessage({ role: 'error', content: err.message }));
    reader.readAsDataURL(file);
  }
});

$('btn-new').onclick = newChat;
$('btn-hide').onclick = () => window.overlay.hide();
$('btn-quit').onclick = () => window.overlay.quit();
$('btn-chats').onclick = () => {
  els.sidebar.classList.toggle('hidden');
  if (!els.sidebar.classList.contains('hidden')) loadChatList();
};

// ---------- focus & dragging ----------
// The window doesn't take focus when clicked (so the app beneath stays active).
// Clicking into a text field starts "typing mode": on Windows your keys go to the
// overlay while the app beneath stays the active window. Esc or a click outside ends it.
let lastField = null;
let typing = false;
const FIELD = 'textarea, input:not([type=file]):not([type=checkbox]):not([type=radio]), select, [contenteditable]';
document.addEventListener('mousedown', (e) => {
  const field = e.target.closest(FIELD);
  if (field) {
    lastField = field;
    window.overlay.wantFocus();
  } else if (typing && e.target.closest('button, summary, a, label, li')) {
    e.preventDefault(); // clicking a button keeps the caret in the text field
  }
}, true);
window.addEventListener('focus', () => {
  if (lastField && document.activeElement !== lastField) lastField.focus();
});
window.overlay.on('typing-mode', (on) => {
  typing = on;
  els.app.classList.toggle('typing', on);
  if (on) {
    const f = lastField && lastField.isConnected && lastField.offsetParent ? lastField : els.input;
    f.focus();
  } else if (document.activeElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }
});

// Drag the window by its title bar (not by its buttons).
const titlebar = $('titlebar');
let drag = null;
titlebar.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('button')) return;
  drag = { x: e.screenX, y: e.screenY, id: e.pointerId };
  titlebar.setPointerCapture(e.pointerId);
  window.overlay.dragStart();
});
titlebar.addEventListener('pointermove', (e) => {
  if (drag && e.pointerId === drag.id) window.overlay.dragMove(e.screenX - drag.x, e.screenY - drag.y);
});
const endDrag = () => { if (drag) { drag = null; window.overlay.dragEnd(); } };
titlebar.addEventListener('pointerup', endDrag);
titlebar.addEventListener('lostpointercapture', endDrag);
titlebar.addEventListener('dblclick', (e) => e.preventDefault());

// ---------- resize (⤡ button, then drag the corner handle) ----------
const grip = $('resize-grip');
let resizing = null;
function setResizeMode(on) {
  els.app.classList.toggle('resizing', on);
  $('btn-resize').classList.toggle('active', on);
}
$('btn-resize').onclick = () => setResizeMode(!els.app.classList.contains('resizing'));
$('resize-done').onclick = () => setResizeMode(false);
grip.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  resizing = { x: e.screenX, y: e.screenY, id: e.pointerId };
  grip.setPointerCapture(e.pointerId);
  window.overlay.resizeStart();
});
grip.addEventListener('pointermove', (e) => {
  if (resizing && e.pointerId === resizing.id) window.overlay.resizeMove(e.screenX - resizing.x, e.screenY - resizing.y);
});
const endResize = () => { if (resizing) { resizing = null; window.overlay.resizeEnd(); } };
grip.addEventListener('pointerup', endResize);
grip.addEventListener('lostpointercapture', endResize);

// ---------- scrolling without focus (Ctrl+Shift+PageUp / PageDown) ----------
// Scrolls whatever is open: settings, the chat list, or the conversation.
function scrollPanel(dir) {
  const panel = !settingsEl.classList.contains('hidden') ? settingsEl
    : !els.sidebar.classList.contains('hidden') ? els.sidebar
    : els.messages;
  panel.scrollBy({ top: dir * Math.max(80, panel.clientHeight * 0.8), behavior: 'smooth' });
}
window.overlay.on('scroll', scrollPanel);
// While typing in the message box, PageUp / PageDown scroll the conversation too.
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'PageUp' || e.key === 'PageDown') {
    e.preventDefault();
    scrollPanel(e.key === 'PageUp' ? -1 : 1);
  }
});

window.overlay.on('focus-input', () => { lastField = els.input; els.input.focus(); });
window.overlay.on('new-chat', newChat);
window.overlay.on('click-through', (on) => els.app.classList.toggle('click-through', on));
window.overlay.on('opacity', (delta) => {
  opacity = Math.max(0.2, Math.min(1, opacity + delta));
  els.app.style.opacity = opacity;
});

// ---------- settings ----------

const settingsEl = $('settings');

/** @param {'gemini'|'groq'|'claude'} [focusProvider] which key field to focus */
async function openSettings(focusProvider) {
  const s = await window.overlay.getSettings();
  $('set-key').value = s.googleApiKey;
  $('set-model').value = s.geminiModel;
  $('set-groq-key').value = s.groqApiKey;
  $('set-groq-model').value = s.groqModel;
  $('set-claude-key').value = s.claudeApiKey;
  $('set-claude-model').value = s.claudeModel;
  $('set-tavily').value = s.tavilyApiKey;
  els.sidebar.classList.add('hidden');
  settingsEl.classList.remove('hidden');
  const field = { groq: 'set-groq-key', claude: 'set-claude-key' }[focusProvider] || 'set-key';
  $(field).focus();
  $(field).scrollIntoView({ block: 'center' });
}

function closeSettings() {
  settingsEl.classList.add('hidden');
  els.input.focus();
}

$('btn-settings').onclick = () =>
  settingsEl.classList.contains('hidden') ? openSettings() : closeSettings();
$('set-cancel').onclick = closeSettings;
$('set-save').onclick = async () => {
  await window.overlay.saveSettings({
    googleApiKey: $('set-key').value,
    geminiModel: $('set-model').value,
    groqApiKey: $('set-groq-key').value,
    groqModel: $('set-groq-model').value,
    claudeApiKey: $('set-claude-key').value,
    claudeModel: $('set-claude-model').value,
    tavilyApiKey: $('set-tavily').value,
  });
  closeSettings();
  checkHealth();
};
settingsEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('set-save').click();
  if (e.key === 'Escape') closeSettings();
});
window.overlay.on('open-settings', openSettings);

// ---------- start ----------

(async () => {
  const cfg = await window.overlay.getConfig();
  API = cfg.apiUrl;
  if (cfg.keys) fillKeyHints(cfg.keys);
  const health = await checkHealth();
  if (health && !health.api_key_set) openSettings(); // first run: ask for the key
  setInterval(checkHealth, 15000);
  els.input.focus();
})();
