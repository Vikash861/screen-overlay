// Meeting speech to text: records your microphone ("you") and the computer's audio output
// ("others": everyone else in the call). Each time someone finishes a sentence (a short
// pause), that bit of audio is transcribed and its text is added to the message box,
// ready to send or edit. The lines are also saved as the chat's meeting transcript, so
// the AI knows what was said and "Summarize" works.
//
// Uses globals from renderer.js: api, currentChat, addMessage, send, ensureChat, els, autosize.

const SAMPLE_RATE = 16000;     // 16 kHz mono is plenty for speech and keeps uploads small
const SPEECH_RMS = 0.012;      // louder than this counts as speech
const PAUSE_MS = 700;          // this much quiet after speech ends a sentence: send it
const LONG_PAUSE_MS = 1500;    // ...or this much, for very short bits of speech
const MIN_CLIP_MS = 2500;
const MAX_CLIP_MS = 15000;     // long monologues are cut here anyway
const PREROLL_CHUNKS = 2;      // keep ~0.5 s before speech starts, so the first word isn't cut
const CHUNK_MS = (4096 / SAMPLE_RATE) * 1000;

const meeting = {
  active: false,
  chatId: null,
  ctx: null,
  streams: [],
  tracks: [],
  timer: null,
  clock: null,
  startedAt: 0,
  pending: 0,
};

/** Collects PCM samples from one audio stream. */
class SpeakerTrack {
  constructor(speaker, stream, ctx) {
    this.speaker = speaker;
    this.reset();
    this.source = ctx.createMediaStreamSource(stream);
    this.proc = ctx.createScriptProcessor(4096, 1, 1);
    this.proc.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      if (rms >= SPEECH_RMS) {
        if (!this.speaking) this.startedAt = new Date();
        this.speaking = true;
        this.lastVoice = Date.now();
      }
      this.chunks.push(new Float32Array(data));
      // Nobody talking: keep only a short lead-in instead of piling up silence.
      if (!this.speaking && this.chunks.length > PREROLL_CHUNKS) this.chunks.shift();
      this.peak = Math.max(this.peak, rms);
    };
    this.source.connect(this.proc);
    this.proc.connect(ctx.destination); // needed for processing to run; outputs silence
  }

  reset() {
    this.chunks = [];
    this.peak = 0;
    this.speaking = false;
    this.lastVoice = 0;
    this.startedAt = new Date();
  }

  /** A sentence is finished (pause after speech) or the clip got too long. */
  ready() {
    if (!this.speaking) return false;
    const quiet = Date.now() - this.lastVoice;
    const length = this.chunks.length * CHUNK_MS;
    if (length >= MAX_CLIP_MS) return true;
    // Short bits ("yeah", "ok") wait for more words or a longer pause: fewer requests.
    return length >= MIN_CLIP_MS ? quiet >= PAUSE_MS : quiet >= LONG_PAUSE_MS;
  }

  /** Take what was recorded so far. */
  take() {
    const out = { chunks: this.chunks, peak: this.peak, startedAt: this.startedAt };
    this.reset();
    return out;
  }

  disconnect() {
    this.proc.onaudioprocess = null;
    this.source.disconnect();
    this.proc.disconnect();
  }
}

function encodeWav(chunks, sampleRate) {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const buf = new ArrayBuffer(44 + length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, length * 2, true);
  let o = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++, o += 2) {
      const s = Math.max(-1, Math.min(1, c[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
  }
  return new Uint8Array(buf);
}

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Clips are transcribed in parallel but their text goes into the message box in the
// order they were spoken.
let nextSeq = 0;
let nextToShow = 0;
const done = new Map(); // seq -> text ('' for nothing)

function showInOrder(seq, text) {
  done.set(seq, text);
  while (done.has(nextToShow)) {
    const t = done.get(nextToShow);
    done.delete(nextToShow);
    nextToShow++;
    if (t) appendToInput(t);
  }
}

/** Add spoken text at the end of the message box, without moving your caret. */
function appendToInput(text) {
  const input = els.input;
  const end = input.value.length;
  const sep = end && !/\s$/.test(input.value) ? ' ' : '';
  input.setRangeText(sep + text.trim(), end, end, 'preserve');
  autosize();
  input.scrollTop = input.scrollHeight;
}

async function uploadClip(speaker, clip) {
  if (!clip.chunks.length || clip.peak < SPEECH_RMS) return; // silence: skip
  const seq = nextSeq++;
  const audio = toBase64(encodeWav(clip.chunks, SAMPLE_RATE));
  const chatId = meeting.chatId;
  meeting.pending++;
  updateMeetBar();
  let text = '';
  try {
    const res = await api(`/chats/${chatId}/transcribe`, {
      method: 'POST',
      body: { speaker, audio, started_at: clip.startedAt.toISOString() },
    });
    if (res.transcript && currentChat && currentChat.id === chatId) text = res.transcript.text;
  } catch (err) {
    setMeetStatus(`⚠ ${err.message}`);
  } finally {
    showInOrder(seq, text);
    meeting.pending--;
    updateMeetBar();
  }
}

/** Send each finished sentence; with all = true, whatever is left (on stop). */
function flushTracks(all = false) {
  for (const t of meeting.tracks) {
    if (all ? t.speaking : t.ready()) uploadClip(t.speaker, t.take());
  }
}

// ---------- start / stop ----------

async function startMeeting() {
  if (meeting.active) return;
  setMeetStatus('Starting…');
  els.meetbar.classList.remove('hidden');

  const streams = [];
  const sources = [];

  // Everyone else: the computer's audio output (Windows loopback).
  try {
    const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    display.getVideoTracks().forEach((t) => t.stop()); // only the audio is needed
    if (display.getAudioTracks().length) {
      streams.push(display);
      sources.push(['others', new MediaStream(display.getAudioTracks())]);
    }
  } catch (err) {
    console.warn('System audio unavailable:', err);
  }

  // You: the microphone.
  try {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
    streams.push(mic);
    sources.push(['you', mic]);
  } catch (err) {
    console.warn('Microphone unavailable:', err);
  }

  if (!sources.length) {
    setMeetStatus('⚠ No audio source: allow microphone access and try again');
    setTimeout(() => !meeting.active && els.meetbar.classList.add('hidden'), 4000);
    return;
  }

  let chat;
  try {
    chat = await ensureChat();
  } catch (err) {
    streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    setMeetStatus(`⚠ ${err.message}`);
    return;
  }

  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  Object.assign(meeting, {
    active: true,
    chatId: chat.id,
    ctx,
    streams,
    tracks: sources.map(([speaker, stream]) => new SpeakerTrack(speaker, stream, ctx)),
    startedAt: Date.now(),
  });
  meeting.timer = setInterval(flushTracks, 200);
  meeting.clock = setInterval(updateMeetBar, 1000);

  const names = sources.map(([s]) => (s === 'you' ? 'you' : 'others')).join(' + ');
  setMeetStatus(`Listening to ${names}`);
  els.btnMeet.classList.add('recording');
  showListening(true);
  updateMeetBar();
}

function stopMeeting() {
  if (!meeting.active) return;
  clearInterval(meeting.timer);
  clearInterval(meeting.clock);
  flushTracks(true); // send the last sentence
  meeting.tracks.forEach((t) => t.disconnect());
  meeting.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  meeting.ctx.close();
  Object.assign(meeting, { active: false, tracks: [], streams: [], ctx: null });
  els.btnMeet.classList.remove('recording');
  showListening(false);
  setMeetStatus('Stopped');
  updateMeetBar();
}

function toggleMeeting() {
  meeting.active ? stopMeeting() : startMeeting();
}

// ---------- UI ----------

function setMeetStatus(text) {
  els.meetStatus.textContent = text;
}

function updateMeetBar() {
  const secs = meeting.active ? Math.floor((Date.now() - meeting.startedAt) / 1000) : 0;
  els.meetTime.textContent = meeting.active
    ? `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
    : '';
  els.meetRec.classList.toggle('on', meeting.active);
  els.meetPending.textContent = meeting.pending ? `transcribing ${meeting.pending}…` : '';
  els.meetStop.textContent = meeting.active ? 'Stop' : 'Close';
}

function addTranscript(t) {
  if (els.messages.querySelector('.empty')) els.messages.innerHTML = '';
  const node = document.createElement('div');
  node.className = `transcript ${t.speaker}`;
  const time = new Date(t.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = `${t.speaker === 'you' ? 'You' : 'Others'} · ${time}`;
  const text = document.createElement('div');
  text.textContent = t.text;
  node.append(who, text);
  els.messages.appendChild(node);
  els.messages.scrollTop = els.messages.scrollHeight;
}

els.btnMeet.onclick = toggleMeeting;
document.getElementById('btn-mic').onclick = toggleMeeting;

/** Mic button next to the message box and its placeholder follow the listening state. */
function showListening(on) {
  document.getElementById('btn-mic').classList.toggle('recording', on);
  if (!pendingShots.length) {
    els.input.placeholder = on
      ? 'Listening… what anyone says appears here (Enter to send)'
      : 'Message…  (Enter to send, Shift+Enter newline)';
  }
}
els.meetStop.onclick = () => {
  if (meeting.active) stopMeeting();
  else els.meetbar.classList.add('hidden');
};
els.meetSum.onclick = () =>
  send('Summarize the meeting so far: key points, decisions, action items (with owners if mentioned), and open questions.');
window.overlay.on('toggle-meeting', toggleMeeting);
