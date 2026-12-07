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

// ---------- provider switch (Gemini | Groq) on the home screen ----------

const NAMES = { gemini: 'Gemini', groq: 'Groq' };

function renderModelBar(h) {
  const other = h.provider === 'groq' ? 'gemini' : 'groq';
  const keySet = (p) => (p === 'groq' ? h.groq_key_set : h.gemini_key_set);
  document.querySelectorAll('#modelbar [data-provider]').forEach((b) => {
    b.classList.toggle('active', b.dataset.provider === h.provider);
    b.classList.toggle('nokey', !keySet(b.dataset.provider));
  });
  const hint = $('model-hint');
  if (!keySet(h.provider)) {
    hint.textContent = `${NAMES[h.provider]} key missing: click to add`;
    hint.className = 'warn';
  } else if (keySet(other)) {
    hint.textContent = `${h.model.split(' · ')[1] || ''} · ${NAMES[other]} as backup`;
    hint.className = '';
  } else {
    hint.textContent = `${h.model.split(' · ')[1] || ''} · add a ${NAMES[other]} key for backup`;
    hint.className = 'muted-link';
  }
  hint.dataset.missing = !keySet(h.provider) ? h.provider : keySet(other) ? '' : other;
}

document.querySelectorAll('#modelbar [data-provider]').forEach((b) => {
  b.onclick = async () => {
    await window.overlay.saveSettings({ provider: b.dataset.provider });
    const h = await checkHealth();
    if (h && !(b.dataset.provider === 'groq' ? h.groq_key_set : h.gemini_key_set)) openSettings(b.dataset.provider);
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
  if (busy || !text.trim()) return;
  busy = true;
  els.send.disabled = true;

  addMessage({ role: 'user', content: text });
  const thinking = addMessage({ role: 'ai', content: '' });
  thinking.innerHTML = '<span class="thinking">Thinking…</span>';

  try {
    await ensureChat();
    const res = await api(`/chats/${currentChat.id}/messages`, { method: 'POST', body: { content: text } });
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
  els.input.value = '';
  autosize();
  send(text);
});

$('btn-new').onclick = newChat;
$('btn-hide').onclick = () => window.overlay.hide();
$('btn-quit').onclick = () => window.overlay.quit();
$('btn-chats').onclick = () => {
  els.sidebar.classList.toggle('hidden');
  if (!els.sidebar.classList.contains('hidden')) loadChatList();
};

window.overlay.on('focus-input', () => els.input.focus());
window.overlay.on('new-chat', newChat);
window.overlay.on('click-through', (on) => els.app.classList.toggle('click-through', on));
window.overlay.on('opacity', (delta) => {
  opacity = Math.max(0.2, Math.min(1, opacity + delta));
  els.app.style.opacity = opacity;
});

// ---------- settings ----------

const settingsEl = $('settings');

/** @param {'gemini'|'groq'} [focusProvider] which key field to focus */
async function openSettings(focusProvider) {
  const s = await window.overlay.getSettings();
  $('set-key').value = s.googleApiKey;
  $('set-model').value = s.geminiModel;
  $('set-groq-key').value = s.groqApiKey;
  $('set-groq-model').value = s.groqModel;
  $('set-tavily').value = s.tavilyApiKey;
  els.sidebar.classList.add('hidden');
  settingsEl.classList.remove('hidden');
  (focusProvider === 'groq' ? $('set-groq-key') : $('set-key')).focus();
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
