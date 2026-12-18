# Changelog

What changed in each release of Phantom. Versions follow `package.json`; each release gets a git tag of the same name (`v0.7.0`).

## Unreleased

Everything on `dev` since 0.7.0.

### Added

- The live view shows the question as it is heard, and the status steps through what is happening.
- The live view shows the session's estimated cost.
- API keys are checked as soon as they are entered, and the start screen says whether they work.
- History: answers and debriefs are shown as formatted text. Sessions can be deleted, exported as Markdown, or deleted automatically after a number of days.
- The session debrief is kept and shown in History. It can be written by either OpenAI or Claude, and a failed debrief can be retried.
- Phantom captures the screen it is on, or the one picked in settings.

### Changed

- Answers start sooner. Each part of a question is answered at once, and a follow-up replaces the answer still being written instead of being dropped.
- The live view opens at once. Typed and screen questions are answered while live listening connects, and audio from those first seconds is held and sent once it is connected.
- Live listening no longer pauses at OpenAI's 60-minute session limit: a new session takes over a few minutes before, at a pause in speech.
- Audio is captured on its own thread, so a busy screen no longer delays or drops it. Microphone and speaker audio are mixed into one stream.
- If live listening's transcript of one stretch of speech fails, Whisper transcribes just that stretch, once the speech has stopped.
- Errors from OpenAI and Claude are shown in plain words, with what to do.
- The bare `+` shortcut is held only while a session runs.
- Every control can be reached and is named for keyboard and screen-reader users. All nine themes meet WCAG AA contrast.

### Fixed

- Microphone: it is now released when a session ends; before, it stayed open.
- macOS system audio: it now stops while listening is paused.
- Coding overlay: its editor works, and answers no longer go to the overlay while it is open.
- Claude-only sessions use the interview profile and CV.

### Security

- API keys are stored encrypted by the operating system (Electron `safeStorage`). Keys saved in plain text before are moved over at the next start. Where the system offers no encryption (Linux without a keyring), they stay in plain text.
- The main window is isolated from Node.js and talks to the main process through an allowlisted bridge. Session ids, links and settings writes are checked in the main process.
- All rendered Markdown is sanitised, and the coding overlay allows no inline script.
- The emergency erase works even when the window is frozen.
- Logs no longer contain interview content.

### Removed

- Dead code from earlier backends: Gemini, cloud mode, Groq and usage limits.

### Development

- CI runs the unit tests, ESLint, a Prettier check, and Playwright tests that drive the real app against stand-in AI services.

## 0.7.0

First version in this repository.
