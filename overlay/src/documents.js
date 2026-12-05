// Documents attached to the open chat as context (agenda, proposal, brief, ...).
// Uses globals from renderer.js: API, api, currentChat, ensureChat, escapeHTML, els.

const docbar = document.getElementById('docbar');
const fileInput = document.getElementById('file-input');
const MAX_FILE_MB = 50;

let docs = [];          // documents of the open chat (without text)
let uploading = [];     // names of files being uploaded

function fmtTokens(n) {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function renderDocs(list) {
  if (list) docs = list;
  docbar.innerHTML = '';
  docbar.classList.toggle('hidden', !docs.length && !uploading.length);

  for (const d of docs) {
    const chip = document.createElement('span');
    chip.className = 'doc-chip';
    chip.title = `${d.name}\n~${d.tokens.toLocaleString()} tokens · ${(d.size / 1024).toFixed(0)} KB`;
    chip.innerHTML = `📄 <span class="doc-name"></span> <span class="doc-tokens">${fmtTokens(d.tokens)}</span>`;
    chip.querySelector('.doc-name').textContent = d.name;
    const x = document.createElement('button');
    x.textContent = '✕';
    x.title = 'Remove from this chat';
    x.onclick = () => removeDoc(d);
    chip.appendChild(x);
    docbar.appendChild(chip);
  }
  for (const name of uploading) {
    const chip = document.createElement('span');
    chip.className = 'doc-chip uploading';
    chip.innerHTML = '⏳ <span class="doc-name"></span> <span class="doc-tokens">reading…</span>';
    chip.querySelector('.doc-name').textContent = name;
    docbar.appendChild(chip);
  }
  if (docs.length) {
    const total = docs.reduce((n, d) => n + d.tokens, 0);
    const sum = document.createElement('span');
    sum.className = 'doc-total';
    sum.textContent = `${fmtTokens(total)} / 300k`;
    sum.title = 'Tokens of document context in this chat (limit 300k)';
    docbar.appendChild(sum);
  }
}

async function uploadFile(file) {
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    addMessage({ role: 'error', content: `${file.name}: larger than ${MAX_FILE_MB} MB` });
    return;
  }
  const chat = await ensureChat();
  uploading.push(file.name);
  renderDocs();
  try {
    const res = await fetch(`${API}/chats/${chat.id}/documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `${res.status} ${res.statusText}`);
    if (currentChat && currentChat.id === chat.id) {
      docs.push(data.document);
      if (data.chat) {
        currentChat = { ...currentChat, ...data.chat };
        els.title.textContent = data.chat.name;
      }
    }
  } catch (err) {
    addMessage({ role: 'error', content: err.message });
  } finally {
    uploading = uploading.filter((n, i) => i !== uploading.indexOf(file.name));
    renderDocs();
  }
}

async function uploadFiles(files) {
  try {
    await ensureChat(); // create the chat once, before parallel uploads
  } catch (err) {
    addMessage({ role: 'error', content: err.message });
    return;
  }
  await Promise.all([...files].map(uploadFile));
}

async function removeDoc(d) {
  try {
    await api(`/chats/${d.chat_id}/documents/${d.id}`, { method: 'DELETE' });
    docs = docs.filter((x) => x.id !== d.id);
    renderDocs();
  } catch (err) {
    addMessage({ role: 'error', content: err.message });
  }
}

// 📎 button
document.getElementById('btn-attach').onclick = () => fileInput.click();
fileInput.onchange = () => {
  if (fileInput.files.length) uploadFiles(fileInput.files);
  fileInput.value = '';
};

// Drag and drop anywhere on the overlay
let dragDepth = 0;
els.app.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  els.app.classList.add('dragging');
});
els.app.addEventListener('dragover', (e) => e.preventDefault());
els.app.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; els.app.classList.remove('dragging'); }
});
els.app.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  els.app.classList.remove('dragging');
  if (e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
});
