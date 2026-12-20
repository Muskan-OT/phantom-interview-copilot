# Phantom

A real-time AI assistant that provides contextual help during interviews, sales calls, presentations, and meetings, using live audio transcription and on-demand screen analysis. Runs as an always-on-top, click-through overlay.

## Features

- **Live audio Q&A**: transcribes what's being said in real time (OpenAI Realtime API) and streams back a spoken-style answer
- **On-demand screen analysis**: during a session, press **`+`** from anywhere — even with another app focused — to capture the screen and get an answer, no clicking required
- **Two interchangeable AI backends**: bring your own OpenAI key, your own Claude (Anthropic) key, or both — screen analysis can use either, live listening uses OpenAI
- **Local AI mode**: run entirely offline via [Ollama](https://ollama.com) + local Whisper, no API key needed
- **Answer length control**: Quick / Full / Verbose, switchable per session
- **Session profiles**: Interview, Sales Call, Business Meeting, Presentation, Negotiation, Exam
- **Session history & debrief**: past sessions are saved locally; generate an AI debrief (summary, strengths, areas to improve) after a session
- **Coding overlay**: a separate floating window for coding questions with syntax highlighting
- **Fully customizable keyboard shortcuts**, background transparency, and color theme
- **Transparent, always-on-top overlay** with an optional click-through mode

## Install on Windows (no coding needed)

1. Get `Phantom-<version> Setup.exe` from whoever shares it with you.
2. Double-click it. The installer is not signed yet, so Windows may say "Windows protected your PC": click **More info**, then **Run anyway**.
3. Phantom installs and opens by itself, and adds a Desktop and a Start-menu shortcut.
4. Enter your own **OpenAI API key** ([get one](https://platform.openai.com/api-keys)). Each person needs their own key; what Phantom uses is billed to that key.
5. Optional: upload your CV under **AI Customization**, so answers about your background use it.

To uninstall: Windows Settings → Apps → Phantom. Your settings and history stay in `%APPDATA%\phantom-config` until you delete them, or use Emergency Erase before uninstalling.

To build the installer yourself: `npm install`, then `npm run make`. It is written to `out/make/squirrel.windows/x64/`. A local `.env` and test files are left out of it ([forge.config.js](forge.config.js)).

## Setup (from source)

1. **Install dependencies**: `npm install`
2. **Run the app**: `npm start`
3. In the app, enter an **OpenAI API key** ([get one](https://platform.openai.com/api-keys)) and/or a **Claude API key** ([get one](https://console.anthropic.com/settings/keys)) — or switch to Local AI mode to skip API keys entirely
4. Pick a session profile and click **Start Session**

API keys and all other local settings (preferences, keybinds, session history) are stored in your OS user-data directory, never in this repository — see [src/storage.js](src/storage.js).

## Usage

1. Choose your profile and provider (OpenAI / Claude / Local AI) on the start screen
2. Click **Start Session** (or press `Ctrl/Cmd+Enter` from the start screen)
3. The app listens in the background and answers questions it detects are addressed to you
4. Press **`+`** any time to capture and answer whatever's on screen — works even while another window has focus
5. Reposition the window with the movement shortcuts below, or drag it

## Keyboard Shortcuts

All shortcuts are global (they work even when Phantom isn't the focused window) and fully rebindable in **Settings**.

| Action                        | Default (Windows/Linux)  | Default (macOS)          |
| ----------------------------- | ------------------------ | ------------------------ |
| Analyze screen                | `+` (main row or numpad) | `+` (main row or numpad) |
| Move window                   | `Ctrl + Arrow keys`      | `Alt + Arrow keys`       |
| Toggle window visibility      | `Ctrl + \`               | `Cmd + \`                |
| Toggle click-through          | `Ctrl + M`               | `Cmd + M`                |
| Start session / next step     | `Ctrl + Enter`           | `Cmd + Enter`            |
| Previous / next response      | `Ctrl + [` / `Ctrl + ]`  | `Cmd + [` / `Cmd + ]`    |
| Scroll response up/down       | `Ctrl + Shift + Up/Down` | `Cmd + Shift + Up/Down`  |
| Emergency erase (wipe & quit) | `Ctrl + Shift + E`       | `Cmd + Shift + E`        |

> A shortcut with no modifier key (like the default `+`) is held only while a session is running. During a session, pressing it in any other app triggers Phantom instead of typing that character. Outside a session the key types normally, so start a session with `Ctrl + Enter` (`Cmd + Enter`) first.

## Audio Capture

- **macOS**: [SystemAudioDump](https://github.com/Mohammed-Yasin-Mulla/Sound) for system audio
- **Windows**: WASAPI loopback audio capture
- **Linux**: system audio via `getDisplayMedia` where supported, falling back to microphone input

## Requirements

- Electron-compatible OS (macOS, Windows, Linux)
- An OpenAI API key and/or a Claude (Anthropic) API key — or a local [Ollama](https://ollama.com) install for offline mode
- Screen recording and microphone/audio permissions
