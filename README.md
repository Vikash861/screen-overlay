# Screen Overlay

A Windows desktop app: an AI chat window that stays on top of everything and is
**excluded from screen capture**. When you share your entire screen in Google Meet, Zoom
or Teams, viewers see what is behind the window, not the window itself.

Everything runs in one app. The chat backend (Express + LangChain + Gemini + SQLite) runs
inside the Electron process, so there is no separate server to start.

## Install

From `dist/`:

- `Screen Overlay-Setup-1.0.0.exe`: installer with Start menu and desktop shortcuts
- `Screen Overlay-Portable-1.0.0.exe`: a single exe that runs without installing

On first launch the Settings panel opens. Paste a Gemini API key (get one at
https://aistudio.google.com/apikey) and click Save. The key is stored only on this
computer, in `%APPDATA%\Screen Overlay\settings.json`. Chats are stored in
`%APPDATA%\Screen Overlay\overlay.db`.

The exe is not code-signed, so Windows SmartScreen may warn on first run:
click **More info → Run anyway**.

## Use

The app has no taskbar button. Use the shortcuts, or the tray icon near the clock
(click it to show or hide; right-click for a menu with Settings, Start with Windows and Quit).

| Keys                     | Action                                    |
|--------------------------|-------------------------------------------|
| `Ctrl+\`                 | Hide / show                               |
| `Ctrl+Shift+Space`       | Show and focus the input                  |
| `Ctrl+Shift+X`           | Screenshot the screen into the chat (`⌃⌥S` on macOS) |
| `Ctrl+Shift+Arrow keys`  | Move up / down / left / right             |
| `Ctrl+Shift+PageUp` / `PageDown` | Scroll the chat without clicking the overlay (`⌃⌥PageUp/PageDown` on macOS) |
| `Ctrl+Shift+N`           | New chat                                  |
| `Ctrl+Shift+T`           | Click-through on/off (clicks pass to the app below) |
| `Ctrl+Shift+=` / `-`     | More / less opaque                        |
| `Ctrl+Shift+Q`           | Quit                                      |
| `Esc` (in the input)     | Windows: stop typing in the overlay. macOS: hide |

Drag the window by its title bar. ☰ lists past chats and ⚙ opens Settings. To resize,
click ⤡ in the title bar, drag the corner handle ◢, then click **Done** (or ⤡ again); the
size is remembered. The window has no resize edges otherwise.

**The app you're sharing stays active.** Clicking the overlay never activates it, so
the meeting window doesn't flicker to "inactive". On Windows this holds while you type
too: click into the message box and the overlay's border turns blue ("typing mode").
Your keys go to the overlay while the meeting stays the active window. Press `Esc`,
click anywhere outside the overlay, or use an Alt/Win combo (e.g. `Alt+Tab`) to give
the keyboard back. On macOS the overlay takes focus while you type.

**Screenshots.** `Ctrl+Shift+X` captures the screen your mouse is on and attaches it
above the message box; type a question (or just press Enter) and Gemini reads it.
The overlay itself never appears in the screenshot. You can also paste a copied image
(e.g. from Snipping Tool) with `Ctrl+V`. Up to 4 per message; ✕ removes one.
Screenshots need a Gemini or Claude key (Groq's models read text only); they're saved next to
the database and deleted with their chat. On macOS, allow Screen Recording for the app.

The mouse pointer is visible in a screen share, so it never changes shape over the
overlay (no text cursor, no hand), and the window has no resize edges.

## AI provider: Gemini, Groq or Claude

The **Gemini | Groq | Claude** switch above the message box picks which AI answers. The
others with a key are the automatic backup: if the chosen provider is busy,
rate-limited, too slow (30 s; 60 s for Claude) or its key is refused, the app tries its
other models, then the other providers (free tiers first, Claude last). A grey note
under the answer says when that happened.

| Provider | Default model | Good for |
|---|---|---|
| Gemini (key: aistudio.google.com/apikey) | `gemini-flash-latest` | Large documents (1M-token context), scanned PDFs, images, meeting audio |
| Groq (free key: console.groq.com/keys) | `openai/gpt-oss-120b` | Very fast everyday answers (~131k-token context) |
| Claude (paid key: platform.claude.com/settings/keys) | `claude-opus-5-5` | Strongest answers and reasoning; reads screenshots; 1M-token context |

Requests too large for Groq (big documents) go to Gemini or Claude, and so do
screenshots. Meeting transcription, reading scanned PDFs and Google Search use Gemini.
Add more than one key in ⚙ Settings to get the backup.

Claude is called through the official Anthropic SDK (`backend/src/claude.js`) at low
effort, for quick answers. If Claude's safety checks decline a request, the API retries
it on a suitable fallback model in the same call (server-side fallbacks). Claude is
billed per token by Anthropic ($4 / $20 per million input / output tokens for
Claude Opus 5.5); you can put another Claude model in Settings. The key is read from
`CLAUDE_API_KEY` (not `ANTHROPIC_API_KEY`), so a key set on this computer for other
tools is never used without you adding it here.

## Documents as context

Click 📎 (next to the message box) or drag files onto the overlay to attach them to the
open chat: an agenda, proposal, contract, client brief. They appear as chips under the
title bar, with their size in tokens. Every question in that chat is answered with the
full text of its documents, the meeting transcript (if recording) and the chat history.
The AI names the document and page or section its answer comes from.

| File type                                | How it is read                         |
|------------------------------------------|----------------------------------------|
| PDF with text                            | Locally (free, instant, any length)    |
| Scanned PDF, PNG, JPG, WEBP, HEIC        | Gemini reads it (handles tables and charts) |
| DOCX                                     | Locally                                |
| TXT, MD, CSV, JSON, HTML, code and similar | As plain text                        |

Text is extracted once, at upload. Limits: 50 MB per file and 300k tokens (roughly 450
pages) of documents per chat. Documents belong to one chat; start a new chat for a new
meeting. Remove a document with ✕ on its chip. Old `.doc` files: save as DOCX or PDF.

## Meeting speech to text

Click 🎙 (or press `Ctrl+Shift+M`) to start listening, and again to stop.
Nothing is recorded until you do.

- **You:** your microphone.
- **Others:** everything your computer plays, which includes everyone else in the
  Meet, Zoom or Teams call.

Whoever speaks, their words go into the **message box** about a second after they
finish a sentence (a short pause), added after whatever is already there. Edit it if you
like and press Enter to send it to the AI. Silence is never sent, very short bits
("yeah", "ok") wait for a longer pause, and a long monologue is cut every 15 seconds.
Speech is transcribed by Gemini (Gemini key needed).

Everything said is also saved with the chat as the meeting transcript, so the AI knows
the context ("what did they say about the deadline?") and **Summarize** gives key
points, decisions and action items.

Tips:
- **Use headphones.** Through speakers, your microphone also picks up the other people,
  so their words can appear twice (once as You, once as Others).
- System audio includes every sound the computer plays, so mute music and videos.
- Recording the other people is only automatic on Windows. On a Mac, only your
  microphone is recorded.
- **Tell the other participants** you are transcribing. Many places require their
  consent, and many companies have policies on recording meetings.

## macOS

A Mac build has to be made on a Mac:

```bash
# needs Node.js 22.13+ (https://nodejs.org) on the Mac
npm install
npm run build:mac     # dist/Screen Overlay-1.0.0-arm64.dmg and -x64.dmg
```

Use `arm64` for Apple Silicon (M1 and later) and `x64` for Intel Macs. The build isn't
signed, so on first open: right-click the app → **Open** → **Open**. If macOS says it is
"damaged", run `xattr -cr "/Applications/Screen Overlay.app"`.

On a Mac the app has no Dock icon (use the menu-bar icon) and uses these shortcuts:

| Keys        | Action          |
|-------------|-----------------|
| `⌘\`        | Hide / show     |
| `⌃⌥Space`   | Focus the input |
| `⌃⌥` + arrows | Move          |
| `⌃⌥N`       | New chat        |
| `⌃⌥T`       | Click-through   |
| `⌃⌥=` / `⌃⌥-` | Opacity       |
| `⌃⌥Q`       | Quit            |

Hiding from screen capture is less reliable on macOS than on Windows. macOS 15 and later
let many screen-sharing apps capture windows that ask to be hidden, so test it with your
meeting app before you rely on it.

## Develop

Requires Node.js 22.13 or newer.

```bash
npm install
npm start            # run the app
npm run build        # build dist/ installer + portable exe
npm run build:portable
```

To run the backend on its own: copy `.env.example` to `.env`, add your key, then run
`npm run backend`. It serves on http://127.0.0.1:8000.

```
overlay/src/   Electron: window, shortcuts, tray, settings, chat UI
backend/src/   Express API, LangChain agent, web_search tool, SQLite (node:sqlite)
build/         app icon
```

## How it works

1. The UI sends `POST /chats/:id/messages` to the embedded API.
2. The API loads the chat history from SQLite and calls Gemini through LangChain, with
   the `web_search` tool bound.
3. If Gemini calls `web_search`, the API runs it, gives the result back to Gemini, and
   repeats this up to `MAX_TOOL_ROUNDS` times until Gemini answers.
4. The user message, each tool response and the AI response are saved, then returned.

`web_search` tries, in order: Tavily (if a Tavily key is set), Google Search through Gemini
grounding (uses the same Gemini key), then DuckDuckGo.

### API

| Method | Path                    | Body                 |
|--------|-------------------------|----------------------|
| GET    | `/health`               |                      |
| GET    | `/chats`                |                      |
| POST   | `/chats`                | `{ "name"? }`        |
| GET    | `/chats/:id`            | (includes messages)  |
| PATCH  | `/chats/:id`            | `{ "name" }`         |
| DELETE | `/chats/:id`            |                      |
| POST   | `/chats/:id/messages`   | `{ "content" }`      |

### Database

- `chats`: `id`, `name`, `created_at`, `updated_at`
- `messages`: `id`, `chat_id`, `role` (`user` / `tool` / `ai`), `content`, `tool_name`, `tool_args`, `created_at`

## Notes

- Capture exclusion uses Electron's `setContentProtection(true)`, which on Windows 10
  version 2004 or newer calls `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`. Check it
  before you depend on it: start a screen share, open the meeting's preview on another
  device, and make sure the overlay doesn't show.
- The API listens only on 127.0.0.1, on a random free port.
