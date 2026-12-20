# Phantom — Improvement Plan

Snapshot: v0.7.0, commit `adfa5e9`, reviewed 2026-12-17. This plan comes from reading the full source and running the app on Windows 11 with an OpenAI key. Nothing was run on macOS or Linux, and no latency has been measured yet. Measuring is item L1.

**Priorities**

1. **Latency and optimisation come first.** That is the product direction for this plan.
2. **Security items S1–S2 are still release blockers.** S1 rewrites the same rendering code as L5, so do them together.

**Item IDs**: **L** latency, **S** security and legal, **B** bugs, **C** cleanup, **T** tests, **R** release, **U** UX.

**Effort**: **S** is half a day or less, **M** is 1–3 days, **L** is 1–2 weeks.

Each item says why it matters, with file references, and what "done" means.

---

## 0. Debrief fixes (committed on `dev`)

- [x] The debrief screen stops loading when no debrief is produced ([PhantomApp.js:648](src/components/app/PhantomApp.js#L648)).
- [x] The debrief is saved with the session ([storage.js:419](src/storage.js#L419)).
- [x] History has a Debrief tab ([HistoryView.js:412](src/components/views/HistoryView.js#L412)).
- [x] The `saveSession` self-check is now the first unit test ([storage.test.js](src/storage.test.js)). It fails on the old code.
- [x] Commit these three changes (`06d11c6` on `dev`).

---

## 1. Latency and optimisation (top priority)

### Where the time goes today

**Voice path**, counted from the moment the interviewer stops talking:

| Step                                                         | Cost                              | Where                                                              |
| ------------------------------------------------------------ | --------------------------------- | ------------------------------------------------------------------ |
| Server turn detection waits for silence                      | 800 ms, fixed                     | [liveSession.js:321](src/utils/liveSession.js#L321)                |
| Transcribe the turn (`gpt-4o-mini-transcribe`)               | not measured                      | realtime session                                                   |
| ~~App waits for more fragments (debounce)~~                  | ~~1,100 ms, fixed~~ removed by L3 | [openai.js:41](src/utils/openai.js#L41)                            |
| Open the HTTPS request (often a fresh TLS handshake, see L4) | ~100–300 ms, estimated            | [openaiAnswer.js](src/utils/openaiAnswer.js)                       |
| Model time to first token, on a ~5k-token prompt             | not measured                      | `gpt-4.1-mini`                                                     |
| Re-render the whole answer on every token                    | grows with answer length          | [AssistantView.js:953](src/components/views/AssistantView.js#L953) |

About **1.9 s of fixed waiting** happened before the request was even sent. L3 removed the 1.1 s debounce, which leaves the 0.8 s silence wait (L2).

**Screen path:**

1. The `+` key is pressed.
2. A video frame is drawn to a canvas, encoded as JPEG, converted to base64, and sent over IPC.
3. The request goes out with a `detail: 'high'` image.
4. Claude Opus 5 thinks before answering, and the thinking is hidden, so the user sees nothing during it.

From the main screen, the first `+` press also waits for the live-audio connection to open before the screenshot is taken (L9).

### Proposed targets (confirm after the L1 baseline)

- **Voice:** first answer word on screen within **1.5 s p50 / 2.5 s p90** after the interviewer stops talking.
- **Screen:** first answer word within **2.5 s p50** after the key press.
- **Rendering:** no frame longer than **50 ms** while an answer streams.
- **Long sessions:** memory and CPU stay flat over 60 minutes.

### Items

- [ ] **L1. Measure before changing anything**: S, do first
  - **Why:** Nothing on the path above has timing data today, so every other L item would be guesswork.
  - **Done when:**
    - Each voice answer logs one line with timestamps for: speech stopped, transcript ready, request sent, first byte, first token rendered, last token. (It also logged "debounce fired" until L3 removed the debounce.)
    - Each screen answer logs one line with timestamps for: key press, frame captured, image encoded, request sent, first token, rendered.
    - A dev-only readout shows rolling p50 and p90.
    - Baseline numbers for 20 voice and 20 screen questions are recorded in this file.
  - **Status:** the timing code is in ([latency.js](src/utils/latency.js)). `npm start` prints the timing lines and the p50/p90 summary in the terminal, along with input and cached token counts. The baseline still needs a real session. L4 and L6 are already in, so to get "before" numbers, run commit `1102266` (`git switch --detach 1102266`, then `npm start`), and return with `git switch dev`.
  - **Fixed on `dev`:** the first answer of every session had no `firstRender` time. The answer view skipped its first redraw so as not to time answers it was only showing again, but in a new session that redraw is the first answer. It now counts the answers already there when it opens. Found by the L13 soak run.
  - **Check on the first run:** if the gap between `speechStopped` and `vadEvent` is only about 100–200 ms, OpenAI's `audio_end_ms` already includes the 800 ms silence, and `speechStopped` needs moving 800 ms earlier.

- [ ] **L2. Cut the fixed waits**: S
  - **Why:** 800 ms of silence detection plus the 1,100 ms debounce added up to 1.9 s per question. The debounce existed because questions arrive in fragments.
  - **Status:** L3 removed the debounce: every fragment is answered at once. What is left is the 800 ms silence wait.
  - **What to try:**
    - ~~Lower the debounce to about 300 ms.~~ Done differently, by L3.
    - Try the realtime API's semantic turn detection, which ends a turn when the sentence sounds finished and so produces fewer fragments. Compare split questions and `speechStopped→transcript` in L1 before and after.
  - **Done when:** L1 shows less dead time between the end of speech and the request, with no rise in split questions. Count split questions in the L1 logs.

- [x] **L3. Start answering speculatively**: M · needs B3 · done
  - **Why:** Most questions are a single fragment, yet all of them paid the debounce.
  - **What to do:** Send the request as soon as a transcript completes. If another fragment arrives within the merge window, abort the request with an `AbortController` and restart with the merged question.
  - **Done when:** Single-fragment questions have no debounce delay, and aborted requests are counted in the L1 logs.
  - **What was done** ([openai.js](src/utils/openai.js), `queueTranscription`):
    - Each fragment is answered at once. A fragment within 1.1 s of the previous one (the old debounce, so the same fragments merge as before) extends the question, and B3 replaces the answer under way.
    - The merged question replaces the fragment in the chat history. If the cut-off answer had already shown text, the new answer overwrites that card instead of adding a second one.
    - The L1 line marks a cut-off request `REPLACED` and shows how many fragments the question had. The `debounce` step is gone from the voice line.
    - Checked in an Electron script with a fake stream: a single question was sent 18 ms after its transcript (previously 1,100 ms). Two fragments 300 ms apart gave one merged question and one card. A fragment 1.6 s later started a new question.
    - Each merge sends one extra request that is cut off. Its ~5k input tokens cost at most about $0.002 on `gpt-4.1-mini`, and less when the prompt is cached.
    - Known gap: when a merge overwrites a card, L1 records no `firstRender` for it, because the renderer only marks new cards.

- [ ] **L4. Keep connections warm**: S
  - **Why:**
    - Node's built-in `fetch` closes idle keep-alive connections after a few seconds by default. A question asked after a pause probably pays DNS, TCP and TLS again.
    - The Claude path builds a new SDK client on every call ([claude.js:14](src/utils/claude.js#L14)), so it never reuses a connection.
  - **Measured** (Windows, 2026-12-17, time to response headers, no key sent):
    - OpenAI after an 8 s pause: 685–745 ms with Node `fetch`, 327–345 ms with `net.fetch`. A cold first request: ~900 ms.
    - OpenAI drops even a `net.fetch` connection after roughly 30 s idle: still open after 15 s and 25 s, closed after 35 s.
    - Anthropic connections were already reused under both (~250–320 ms), even after a 75 s pause.
  - **Done when:**
    - [x] One shared Anthropic client is created per app run ([claude.js](src/utils/claude.js)).
    - [x] OpenAI answer calls use `net.fetch`, and a free `GET /v1/models/gpt-4.1-mini` every 20 s keeps the connection open while a session runs ([openai.js](src/utils/openai.js), `warmUpAnswers`).
    - [x] A warm-up request runs at session start: the real system prompt with `max_tokens: 1`, which also fills OpenAI's prompt cache. Claude is not pre-warmed: its connection is already reused, and a `max_tokens: 0` request has not been tested alongside `fallbacks`.
    - [ ] L1 shows no handshake cost on later questions. Needs a real session.

- [ ] **L5. Render streamed answers incrementally**: M · do together with S1
  - **Why:**
    - On every token, the main process sends the whole answer so far ([openai.js:462](src/utils/openai.js#L462)).
    - The renderer then parses all of it with `marked`, parses it again with `DOMParser` to wrap every word in its own `<span>`, and replaces the container's `innerHTML` ([AssistantView.js:597–641](src/components/views/AssistantView.js#L597-L641), [:953](src/components/views/AssistantView.js#L953)).
    - Work per token grows with answer length, and it runs on the same thread as audio capture (L7).
  - **Status:** 3 of 4 done on `dev`. The renderer change is in [AssistantView.js](src/components/views/AssistantView.js) and [safeMarkdown.js](src/utils/safeMarkdown.js). It shares the DOMPurify step with S1.
  - **Measured:** A 1,264-token answer (5,054 characters) was streamed into `AssistantView` at one token per 10 ms, in an offscreen Electron 30 window at 60 fps, old code (`HEAD`) against new. Windows timers limit the stream itself to about 20 s.

    |                                        | Old                         | New            |
    | -------------------------------------- | --------------------------- | -------------- |
    | Tasks over 50 ms (PerformanceObserver) | 1–5 per run, worst 54–80 ms | 0 in every run |
    | Time to stream the answer              | 42–49 s                     | 22–31 s        |
    | Total render time                      | 12.9–14.4 s                 | 8.3–11.6 s     |
    | Median render                          | 10–11 ms                    | 7–10 ms        |
    - Old renders got slower toward the end of the answer; all of its 40 ms+ renders came after token 680.
    - The new code still re-parses the whole answer once per frame, so its cost also grows with length. The batching saves more in real use, where IPC delivers tokens in bursts, than in this even stream.

  - **Done when:**
    - [x] Updates are batched to one render per animation frame.
    - [ ] IPC carries only the new text. Not done on purpose for now: L3 overwrites a card by resending its full text, and IPC cost has not been measured. Revisit if L1 shows a gap between main and renderer.
    - [x] Word spans are dropped. Nothing used them except an `inline-block` style, which was removed too.
    - [x] No task over 50 ms while a long answer streams (table above).

- [ ] **L6. Make Claude screen answers fast**: S
  - **Why:** `claude-opus-5` thinks before it writes, and the thinking is hidden. The ~5k-token system prompt is resent uncached on every call ([claude.js:27](src/utils/claude.js#L27)).
  - **Done when:**
    - [x] `output_config.effort` is set explicitly. It starts at `medium`, not `low`, because screen questions are often coding problems. Compare with `low` once L1 and T1 exist.
    - [x] `cache_control` is set on the system prompt. Checked against a local fake API: the request carries both settings, and cached tokens are counted in the L1 line.
    - [ ] `claude-opus-5-5` has been evaluated: it is cheaper ($4/$20 per million tokens against $5/$25), and it supports fast mode (`speed: "fast"`), with up to 2.5× faster output at $8/$40. Needs billed test runs, so it waits for your OK.
    - [x] The refusal fallback stays either way.
    - [ ] Time to first token is compared before and after, using L1. Needs a real session.

- [x] **L7. Move audio work off the UI thread**: M · done
  - **Why:**
    - `ScriptProcessorNode` ran on the renderer's main thread, the same thread as markdown rendering.
    - Each 100 ms chunk was base64-encoded in JavaScript and sent with an awaited IPC call.
    - A slow render could delay or drop audio, which delays the transcript.
  - **Done when:**
    - [x] An `AudioWorklet` captures the audio: [pcmChunker.worklet.js](src/utils/pcmChunker.worklet.js) cuts it into 100 ms chunks of 16-bit PCM on the audio thread.
    - [x] Raw `ArrayBuffer`s go to the main process through a `MessagePort`. The preload opens one port per source (`openAudioPort('speaker' | 'mic')`, nothing else accepted). The worklet posts each chunk on it directly, so the page's thread never touches audio. Main checks the source and each chunk's size (even length, at most 1 s) before sending it on. The old `send-audio-content` and `send-mic-audio-content` calls are gone.
      - Chunks are posted as copies: the main process receives nothing when a buffer is transferred instead.
    - [x] No audio gaps while the page is busy. [audio.spec.js](e2e/audio.spec.js) runs a session on Chromium's fake microphone and blocks the page's thread for 2 s. At least 7 of the 10 expected chunks must arrive during 1 s of that block (all of them did locally). The old code sent none during the block.
  - **Also fixed:** the microphone stayed open after a session ended, because its stream was never stopped. Ending a session now stops every captured track; the same test checks this and fails without the fix.
  - **Not checked:** a real interview with real audio. The tests use the fake microphone and a stand-in for OpenAI, no paid calls.

- [ ] **L8. Send fewer input tokens per question**: M · needs T1
  - **Why:**
    - Every question sends a ~13k-character system prompt, a résumé of up to 8k characters, and up to 30 turns of history ([answers.js:394](src/utils/answers.js#L394)). More input means a slower first token and higher cost.
    - OpenAI caches identical prompt prefixes automatically. But the answer-length rule sits near the top of the prompt ([answers.js:178](src/utils/answers.js#L178)), so changing the length mode invalidates almost the whole cached prefix.
  - **Done when:**
    - The prompt is cut down, with each cut scored against T1.
    - The length rule moves to the end.
    - History is trimmed by token budget.
    - The `cached_tokens` usage field confirms cache hits from the second question on.

- [ ] **L9. Speed up the screen path**: S/M
  - **Why:**
    - Pressed from the main screen, `+` first waits for the whole session start, including the live-audio WebSocket, before the screenshot is taken ([renderer.js:833](src/utils/renderer.js#L833)).
    - The image goes through canvas, Blob, FileReader and base64 before it reaches IPC.
    - It is sent at `detail: 'high'` ([answers.js:369](src/utils/answers.js#L369)).
  - **Done when:**
    - [x] Screen analysis starts at once, and the live session connects in parallel. Done with L10's first point: starting a session no longer waits for the connection. Since B8, `+` is held only during a session, so this path runs when Analyze Screen is rebound to a key with a modifier and pressed from the start screen. [start.spec.js](e2e/start.spec.js) checks that the screen answer is requested while the live-audio socket is still connecting; against the old code it was requested only after the socket opened.
    - [ ] Image size, quality and detail level are tuned on T1 screenshots for legibility against time.
    - [ ] L1 shows each step's cost.

- [x] **L10. Make the live session start fast and never pause**: M · done
  - **Why:**
    - Starting a session waits for the WebSocket before capture starts.
    - Realtime sessions have a maximum length. When it is reached, the socket closes, reconnecting waits 2 s ([openai.js:64](src/utils/openai.js#L64)), and audio sent meanwhile is dropped ([openai.js:731](src/utils/openai.js#L731)).
  - **Done when:**
    - [x] Connecting and capture setup run in parallel. Done on `dev`: Start sends the live-session request and moves on, so capture starts and the live view opens at once. The bar says "Connecting..." until the socket is open, then "Live". Typed and screen questions are answered while it connects: they do not use the socket.
      - Main still sets up the session (profile, CV, history, cost) before it handles any later message, so a question asked at once lands in the new session.
      - Audio captured before the socket opens is held and sent once it opens (see the next point), so a question asked in the first seconds is heard.
      - New case: the session can now be ended while it connects. The socket that opens afterwards is closed at once instead of staying open.
      - Checked by [start.spec.js](e2e/start.spec.js), with a stand-in for OpenAI's socket and API ([fakeOpenAI.js](e2e/fakeOpenAI.js)) that opens after 4 s. The test checks that the live view shows, and a typed question is answered, while the socket is connecting, and that a session ended meanwhile leaves no socket open. All three checks failed on the old code, and the last one fails without the new close.
      - How much time this saves depends on how long the socket takes to open in real use, which is not measured yet (L1).
      - Found, not changed: when the first connection fails, main shows the reason (for example a rejected key) and the page then replaces it with "error". The reconnect attempts that follow replace both, so it shows only briefly.
    - [x] The session is replaced before it reaches its limit, with overlap, so there is no gap in transcription. Done on `dev`:
      - A realtime session lasts at most 60 minutes, and `session.created` reports when it ends (`expires_at`, per OpenAI's API reference). If it is missing, the app counts 60 minutes from the connection.
      - 3 minutes before the end, a second socket opens. The old one keeps receiving audio until the next pause in speech (its `speech_stopped`); then all audio goes to the new one. The old socket stays open 10 s more for transcripts still on their way, then the app closes it without reconnecting.
      - If the speech never pauses, the switch happens 30 s before the end anyway. The old session is first asked to transcribe what it heard (`input_audio_buffer.commit`), and the new one hears the rest.
      - If the replacement fails to connect, nothing is shown and the old socket runs to its end; the usual reconnect then takes over. If the old socket closes while its replacement connects or waits, the replacement takes over at once. Ending the session closes both.
      - [handover.spec.js](e2e/handover.spec.js) checks three cases: the switch at a pause (overlap, each tagged chunk on the right socket, the old socket's last transcript answered, no reconnect afterwards); the switch cut mid-speech (commit on the old socket, the rest on the new); and ending the session during a replacement (both sockets closed). Removing any one of the wait for a pause, the commit, the `expires_at` timing, the guard against reconnecting a replaced socket, or the close on end fails a test.
      - Side effect, found by reading the code and not tested on its own: before, a reconnect socket that failed to connect started another reconnect from its close handler, alongside the retry loop. That close handler now returns, because another socket is still the current one, so only the loop retries.
      - Not checked against OpenAI itself (no paid calls). The stand-in follows the API reference's `session.created` shape.
      - Earlier on `dev`: audio is no longer lost in a gap. While live listening connects or reconnects, main holds the audio (up to the last 15 s) and sends it, in order, right after the new socket's settings ([openai.js](src/utils/openai.js), `holdAudio`). Before, everything sent during the 2 s reconnect wait and the new handshake was dropped. Audio from an ended session is not held.
      - [start.spec.js](e2e/start.spec.js) sends tagged audio while the first socket connects, then drops the socket from the server side and sends more while the app reconnects. Each tagged chunk arrives on the socket that opens next. It fails if audio is dropped while the socket is down, or while it first connects.
      - After an unplanned drop (network), the transcript of the held audio still comes a few seconds late, after the reconnect, and speech cut by the drop is transcribed in two parts, the first by Whisper (B4). The planned end at the time limit no longer drops the socket.

- [ ] **L11. Choose models on measured speed and quality**: M · needs T1
  - **Why:** The model is the largest single part of time to first token. Different question types need different amounts of model: a multiple-choice question needs only a letter.
  - **Done when:**
    - Each path (voice, screen, MCQ) uses a model picked on L1 time-to-first-token plus its T1 score.
    - OpenAI's priority processing tier has been tried and either adopted or ruled out with numbers.
  - **Answer model switched to `gpt-6-luna`** ([openaiModels.js](src/utils/openaiModels.js)), for answers, screen questions and the debrief. `gpt-4.1-mini` shuts down on 2027-01-14 (OpenAI's deprecations page names `gpt-6-luna` as its replacement).
    - Measured 2026-12-20 with the app's real prompt and a sample CV, streamed, against `gpt-4.1-mini`:
      - First word: 0.7–0.9 s (one slow 3.5 s), against 1.0–2.2 s. Whole answer: 1.3–1.9 s, against 1.3–5.0 s.
      - Reasoning `none` was the fastest setting; `low` and `medium` added 30–48 reasoning tokens and were no faster.
      - Cost per answer about 4–7× lower ($0.10 / $0.01 cached / $0.50 per million tokens).
      - CV questions: both models used the CV's real facts on 4 of 4 questions and made nothing up on 2 questions the CV does not cover. `gpt-4.1-mini` gave the target role as the candidate's current title; `gpt-6-luna` did not. Judged by eye; T1 is still the real check.
    - What the model needs: `max_completion_tokens` (it rejects `max_tokens`), and a temperature only with reasoning `none`.
    - Unlike `gpt-4.1-mini`, it fails a non-streamed reply that reaches the limit instead of cutting it short. The warm-up asked for 1 token and got a 400. It now asks for one word with room for 16 tokens; the calls after it still find the prompt cached (3,135 of 3,138 tokens). The debrief, also not streamed, now has 4,000 tokens. Streamed answers are cut short at the limit as before.
    - Still to do: the listening models (`gpt-realtime-mini` shuts down on 2027-01-20, `gpt-4o-mini-transcribe` on 2027-02-26) and the Whisper fallback (`whisper-1`, 2027-02-26).

- [ ] **L12. Show the question as it is heard**: S
  - **Why:** The UI shows nothing until the first answer token arrives. The realtime API streams partial transcripts.
  - **Status:** Built on `dev`. It still needs a look in a real session.
    - Main sends each partial transcript on a new `question-heard` channel ([openai.js](src/utils/openai.js), `showHeard`). The assistant view shows it in a "Heard" line above the answer, as plain text, cut to its last 160 characters.
    - A fragment still in the L3 merge window is shown in front of the new partial text, so the line matches the merged question that gets answered.
    - Filler, empty or failed transcripts put back the previous question and status.
    - Checked with fake realtime events and a fake answer stream in Electron: a normal question, filler while idle, an empty transcript, filler during an answer, and merged fragments. The line was also checked in the real app.
  - **Done when:**
    - [ ] The question appears while the interviewer is still talking. Partly: the API transcribes a turn only after server VAD commits it, after 800 ms of silence. So the question appears as the transcript streams, before the answer, but not mid-sentence. L2's shorter silence or semantic VAD would bring it earlier.
    - [x] The status steps through Hearing... → Thinking... → Answering... → Listening... in the live bar.

- [x] **L13. 60-minute soak test: CPU, memory, disk**: S · done
  - **Why:**
    - Every turn rewrites the whole session file with synchronous file I/O on the main process ([storage.js:402](src/storage.js#L402)). This blocks the same thread that forwards audio and streamed tokens.
    - The list of responses kept in the renderer grows for the whole session.
    - Item C1 removes about 380 MB of unused dependencies that also slow install and first start.
  - **Done when:**
    - [x] Session writes are asynchronous and off the hot path. Done on `dev`:
      - Measured first: each answer's save blocked the main process for 16–21 ms (median), up to 34 ms, on this Windows machine with an 80-turn session. Now about 1.3 ms, at most about 4 ms: only the JSON work and a rename stay on the main thread.
      - The main process saves the session itself ([answers.js](src/utils/answers.js), `saveSessionInBackground`). Before, it sent the whole history to the page, which sent it back to be saved: two copies of the history across IPC on every answer. The `save-*` events and the `storage:save-session` channel are gone.
      - Writes are asynchronous ([storage.js](src/storage.js), `saveSession`). Writes to one session run in order, so each still merges with the one before. Each goes to a temp file that is then renamed, so History never reads half a file, and a crash never leaves one.
      - The emergency erase stays complete. A write still on its way is dropped, and its temp file deleted. Under Electron 30 on Windows, a session file still open for writing keeps its folder from being removed. The old erase then stopped with an error and left the files after it, including the preferences; the erase now deletes every entry it can. Deleting one session waits for its write.
      - Tests: unit tests for the order of writes and for an erase before and during a write, and for deleting during a write. Each fails with its safeguard removed. Run them under Electron's own Node as well (`ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron --test src/storage.test.js`): the plain `npm test` Node does not hit the Windows folder case. [app.spec.js](e2e/app.spec.js) checks that the question and answer are saved before the session ends, and the debrief after; it fails when answers are not saved, or when the debrief overwrites them.
    - [x] A 60-minute recorded session shows flat memory, low idle CPU, and no slowdown in L1 numbers from start to finish. [soak.js](e2e/soak.js) runs one with stand-ins: Chromium's fake microphone for the whole hour, and the OpenAI stand-in asking a question every 20 s. It samples memory and CPU every minute. Run: `node e2e/soak.js [minutes] [results.json]`. Done: one hour on this Windows machine, on `dev` at `7d4cbec` (the later `openai.js` split moved this code without changing it):
      - 174 questions asked, 174 answered, none failed.
      - Memory is flat. JavaScript heaps: main 7–8 MB, page 10 MB, from the first minute to the last. The process working set rises to about 700 MB while the session starts, then falls to about 550 MB by minute 17 and 446 MB at the end.
      - CPU is 7% in the first minute (the session starting), then 1.5–2.9%. The last minute had no questions, with audio still flowing: 2.3%.
      - No slowdown. Median time from answer to first render is 30 ms over the first ten answers and over the last ten. Median from the last token to its render is 4 ms, at both ends.
      - The session file grows by about 2.7 KB a minute, to 160 KB. One socket for the whole hour until the planned handover at minute 57 (L10): both open for a moment, then the old one closed, with no missed question.
      - These numbers cover the app's own work. With the stand-in, the model and the network take no time, so this run says nothing about OpenAI's latency over an hour. A real hour, with real audio and the real API, has not been run (no API credit).

- [ ] **L14. Pre-write answers to likely CV questions**: M/L · needs L1 and T1
  - **Why:**
    - Questions about the candidate's own background are predictable from the CV: "tell me about yourself", "walk me through project X", "why are you leaving your current role".
    - Today each one still waits for the model to write the answer. An answer written before the interview can appear as soon as the question is recognised, with no model time.
    - It removes model time only. The waits for the end of speech and the transcript still apply (L2 and L3 cut those).
  - **What to do:**
    - When the CV is uploaded, generate answers to a short list of likely questions from the CV and session profile.
    - Store them locally with the CV, and let the user read and edit them before the interview.
    - When a transcript arrives, match it against the prepared questions. On a confident match, show the prepared answer at once. Otherwise, answer through the normal path.
  - **Open questions:**
    - **How to match:**
      - Keywords are instant but brittle.
      - An embeddings call adds one short network request.
      - A model call to classify gives back much of the time saved.
      - Local embeddings would need the ML packages C1 removes.
      - Measure each option with L1 and score it with T1.
    - **Wrong matches:** a wrong match shows a confident, wrong answer. Prefer falling through to the normal path when unsure.
    - **Follow-ups:** questions such as "tell me more about that" depend on what was just said, so they need the normal path.
  - **Tried on 2026-12-20, not built.** With a sample CV and the app's real prompt (scripts kept out of the repo):
    - Preparing works: one `gpt-6-luna` call wrote 12 answers, each with 6 other wordings of its question, in 14 s, for about $0.0013.
    - Matching does not, in either form. The test used 19 CV questions worded differently from the prepared ones and 15 that must not match, including near-misses such as "What did you not like about Careem?" and "How would you design a ride pricing system from scratch?".
      - Keyword overlap: at the setting with no wrong answer for a CV question, 12 of 19 matched, and "What did you not like about Careem?" got the "What did you work on at Careem" answer. Stricter: 5 of 19.
      - Embeddings (`text-embedding-3-small`): 19 of 19 CV questions matched, but the near-misses scored 0.69–0.81, as high as real matches (0.62–0.94), so no threshold keeps them out. One lookup took about 0.5 s.
    - What it would save: after the model switch (L11), a CV answer's first word comes about 0.75 s after the request, with the CV already in OpenAI's prompt cache from the session warm-up (L4). A 0.5 s lookup saves little, and a wrong match shows a confident, wrong answer.
    - Decision for now: CV questions go through the normal path. The CV is part of the cached prompt, so it is "pre-loaded" before the first question. Revisit if T1 shows CV answers are slow, or if a matcher can be found that rejects near-misses.
  - **Done when:**
    - Prepared answers are generated from the CV, editable, stored only on the device, and deleted along with the CV (see U1).
    - T1 includes CV questions and paraphrases of them. The wrong-match rate is measured and stays under an agreed limit.
    - For matched questions, L1 shows the answer on screen within 100 ms of the transcript.

---

## 2. Security and legal (release blockers)

- [x] **S1. Close the renderer-to-Node gap**: L · do together with L5
  - **Why:** The main window runs with `nodeIntegration: true` and `contextIsolation: false` ([window.js:64](src/utils/window.js#L64)). AI output goes into `innerHTML` after `marked` with `sanitize: false` ([AssistantView.js:603](src/components/views/AssistantView.js#L603), [:958](src/components/views/AssistantView.js#L958); [DebriefView.js:186](src/components/views/DebriefView.js#L186)). Text on screen or spoken in the call can steer the model into returning HTML with an event handler. That handler runs with full Node access, so it can run any command on the user's machine.
  - **Status:** Done on `dev`. Monaco is still loaded from a CDN; bundling it would remove that remote code, and the CSP pins it to one version path meanwhile.
  - **Done when:**
    - [x] `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true` are set ([window.js](src/utils/window.js)).
    - [x] The renderer reaches the main process only through a `contextBridge` preload, [preload.js](src/preload.js).
      - The page gets `window.electron.ipcRenderer` with `invoke`, `send`, `on` and `removeAllListeners`, each limited to a fixed list of channels, plus `window.electron.platform`.
      - Nothing the bridge returns is the real `ipcRenderer`. Listeners get `null` in place of the IPC event, and `on()` returns an unsubscribe function, because `removeListener(channel, fn)` cannot match a function after it crosses the bridge.
      - [preload.test.js](src/preload.test.js) follows the scripts `index.html` loads and their imports. It fails if a channel they use is missing from the list, or if any of them uses `require` or `process`.
        - The first version of the scan missed `generate-debrief`, because PhantomApp splits that call across two lines. Ending a session would have produced no debrief. The channel is now listed, the scan reads split calls, and a further test fails on any bridge method that does not exist or any channel that is not a literal.
      - The real app was started with its config in a temp folder:
        - The page has no `require`, `process` or `module`.
        - Storage works through the bridge, and an unknown channel is refused.
        - Every view opens without errors.
        - After opening the assistant view twice, one shortcut press reaches one listener.
        - An answer containing `<img onerror>` renders without it.
      - Not tested: a live session with real keys, audio and screen capture.
    - [x] All markdown passes through DOMPurify.
      - Answers and the debrief both render through [safeMarkdown.js](src/utils/safeMarkdown.js). DOMPurify 3.5.1 is vendored as [purify-3.5.1.min.js](src/assets/purify-3.5.1.min.js), licence MPL-2.0 or Apache-2.0, to list under S6.
      - In a test page, `<img onerror>`, `<script>` and `javascript:` links were all removed, and code blocks kept their `language-*` class.
      - The coding overlay has its own small renderer. It escaped only fenced code before; it now escapes everything first ([coding-overlay.js](src/coding-overlay.js), `renderSolutionText`).
    - [x] A CSP blocks inline script.
      - [x] Main window: `script-src 'self'; object-src 'none'; base-uri 'none'` ([index.html](src/index.html)). An inline script injected into the page was refused.
      - [x] Coding overlay ([coding-overlay.html](src/coding-overlay.html)):
        - Its code moved to [coding-overlay.js](src/coding-overlay.js), and its CSP no longer allows inline script.
        - Scripts and styles may come only from Monaco's pinned path, `cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.45.0/`, not the whole CDN. Workers may come from `blob:`, which is how Monaco starts its worker.
        - This also fixes a bug. The old CSP blocked Monaco's stylesheet, so the code editor never loaded, and the overlay showed only the question and the solution text.
        - Checked in an Electron script: the editor loads styled, gets the solution code in Python mode, the toggle button works, an answer containing `<img onerror>` shows as text, an injected inline script is refused, and the console shows no other errors.

- [x] **S2. Validate every IPC input in the main process**: M
  - **Why:** Session ids go straight into file paths ([storage.js:398](src/storage.js#L398)). An id such as `../../x` can read, write or delete `.json` files anywhere the user can. `open-external` passes any URL to `shell.openExternal` ([index.js:297](src/index.js#L297)). `set-config` and `set-preferences` store any object they receive.
  - **Status:** Done on `dev`. Tested in [storage.test.js](src/storage.test.js) and [externalLinks.test.js](src/utils/externalLinks.test.js); both tests fail if their check is removed. Also checked in the real app with a temp config.
  - **Done when:**
    - [x] Session ids must match `/^\d{13}$/`.
      - `getSessionPath` in [storage.js](src/storage.js) builds every session path, so it is the one place that checks.
      - The History list shows only files with such names, so every listed session can be opened and deleted. All existing local sessions already match.
    - [x] `open-external` accepts only `https:` URLs on an allowlist: OpenAI and Anthropic key pages, GitHub, Google Forms and Ollama ([externalLinks.js](src/utils/externalLinks.js)). Look-alike hosts and `user@host` tricks are refused.
    - [x] Config and preference writes accept only known keys, each with the type of its default.
      - `configVersion` is not writable. Changing it would make the next start wipe the config folder.
      - A refused batch writes nothing.
      - `theme` and `screenProvider` were written but missing from the defaults; they are now listed, with the defaults their readers already used.
      - `fontSize` defaulted to `'medium'`, but the setting is a pixel number, so a fresh install showed "mediumpx". The default is now 20, as the UI assumed.
  - **Not covered:** Credentials and keybind writes still store what they receive. S3 rewrites credential storage; keybinds go to `globalShortcut`, which refuses invalid accelerators.

- [x] **S3. Encrypt stored API keys**: S
  - **Why:** Keys are plain JSON in `%APPDATA%\phantom-config\credentials.json` ([storage.js:65](src/storage.js#L65)).
  - **Done when:** Keys are encrypted with Electron `safeStorage`, and any plaintext file is migrated, then deleted.
  - **Status:** Done on `dev` ([storage.js](src/storage.js), `keyEncryption`).
    - Keys live in `credentials.enc`, encrypted with `safeStorage`: DPAPI on Windows, Keychain on macOS, the secret service on Linux.
    - At startup, and on any later read, a plaintext `credentials.json` is moved in. It is deleted only after the encrypted copy reads back the same; otherwise it stays for the next try.
      - A plaintext file written later, for example by an older build, fills in only its non-empty keys.
    - A config reset no longer writes an empty plaintext file.
    - Where `safeStorage` is unavailable (Linux without a keyring, or plain Node tests), keys stay in plaintext as before.
    - [storage.encryption.test.js](src/storage.encryption.test.js) uses a fake `safeStorage`. The read-back test fails if the check is removed.
    - Checked in the real app with real DPAPI:
      - fake plaintext keys moved in at startup, and the plaintext file was deleted;
      - neither key is readable in the file;
      - the page still reads and saves keys;
      - the emergency erase removes the encrypted file.
    - On the first start of this build, the keys in your own `credentials.json` move the same way.

- [x] **S4. Stop logging user content and secrets**: S · done: transcripts, questions and answers are logged as lengths; `DEBUG_CONTENT=1` logs the text. The token-in-URL log is in `cloud.js`, which is never loaded and is deleted by C1.
  - **Why:** Every transcript and full answer goes to the console ([openai.js:110](src/utils/openai.js#L110), [:877](src/utils/openai.js#L877)). [cloud.js:40](src/utils/cloud.js#L40) logs a URL that contains the auth token.
  - **Done when:** Logs carry event names, lengths, ids and the L1 timings, not text. A local `DEBUG` flag turns content logging on.

- [ ] **S5. Upgrade Electron and clear the audit**: M
  - **Why:** Electron 30 is long out of security support. `npm audit` reports 68 vulnerabilities (4 critical, 45 high), including `ws`, a direct dependency. A newer Chromium and V8 may also help rendering speed (measure with L1).
  - **Done when:**
    - Electron is on a supported major.
    - `npm audit --omit=dev` shows no critical or high findings.
    - Capture still works on all three operating systems.

- [ ] **S6. Resolve the licence**: S to decide, L if code must be replaced
  - **Why:**
    - The first commit was GPL-3.0, and the next one replaced it with a proprietary licence (`f988308`, `adfa5e9`).
    - The code layout (`gemini.js`, `SystemAudioDump`, the Forge config comments) suggests it comes from the open-source _Cheating Daddy_ project. This still needs confirming.
    - GPL-derived code cannot be relicensed as closed source.
    - The bundled `src/assets/SystemAudioDump` is a third-party binary that ships without its licence.
  - **Done when:**
    - Where the code came from is confirmed.
    - Either the GPL is restored and complied with, or the derived code is replaced, or permission is obtained.
    - A `NOTICE` file lists third-party licences.

- [ ] **S7. Get legal review of recording and positioning**: S to start
  - **Why:**
    - The app transcribes the other party's voice and sends it to OpenAI without their knowledge.
    - Many jurisdictions require every party's consent before recording, and GDPR applies to EU users.
    - The product is built for covert use in interviews and exams: a "silent ghostwriter" prompt, an Exam profile, a window hidden from screen share, and an emergency erase. That breaks most employers' and schools' rules.
    - These points will matter to app stores, payment processors and the "official website" sales model the licence describes.
  - **Done when:** A lawyer has reviewed the product, terms of use and a privacy notice exist, and the product's positioning is decided.
  - **Timing:** Start S6 and S7 on day one. Their outcome can change what ships.

---

## 3. Bugs

- [ ] **B1. Local AI mode: wire it up or remove it**: M to wire up, S to remove
  - **Why:** The UI and README offer an Ollama mode, but the backend always refuses to start it ([sessionIpc.js:26](src/utils/sessionIpc.js#L26)), and `localai.js` is never loaded.
  - **Done when:** Either the mode works end to end, or the mode, its settings, its README section and its dependencies are removed.
  - **Recommendation:** Remove it now (C1). Bring it back later behind the provider interface in C2.

- [x] **B2. Claude-only sessions ignore the résumé and profile**: S · done
  - **Why:** Context is loaded only when the OpenAI live session starts ([openai.js:772](src/utils/openai.js#L772)). The Claude-only path skips that step ([PhantomApp.js:733](src/components/app/PhantomApp.js#L733)).
  - **Done when:**
    - [x] Claude-only sessions set the profile and custom prompt too: the Claude-only start path now sends them through `start-new-session`, which checks they are strings. Checked in an Electron script against a fake Anthropic API: before the change Claude's system prompt had no CV and no interview profile; now it has both.
    - [x] A permanent test covers it ([openai.test.js](src/utils/openai.test.js)), with a stand-in for Electron's IPC instead of waiting for T3: a session started through `start-new-session` with a profile and CV answers on Claude with both in its system prompt, and values that are not strings are dropped. With the handler changed to ignore its arguments, the test fails.

- [x] **B3. Questions asked during an answer are dropped**: M · done
  - **Why:** `generateAnswer` returned "Already answering" while an answer was still streaming. A follow-up question, or pressing `+` mid-answer, was lost. L3 needs this fixed first.
  - **Done when:** New requests either queue, or cancel the current answer through an `AbortController`. The user never sees "Already answering".
  - **What was done** ([openai.js](src/utils/openai.js), `generateAnswer`):
    - A newer question cancels the answer being written, on both providers, and is answered at once. A voice question that arrives during a screen answer waits for it to finish instead, because the user asked for the screen answer with the key press.
    - A replaced answer keeps its partial text on screen, is not saved to history, shows no error, and triggers no provider fallback. The L1 line marks it `REPLACED`.
    - Checked in an Electron script with a slow fake stream: voice replaces voice, screen replaces screen, voice waits for screen, and no error status reaches the window. Aborting stops an OpenAI stream within 7 ms and a Claude stream within 5 ms.
    - The permanent version is [e2e/answers.spec.js](e2e/answers.spec.js), on the Claude path, with a typed question standing in for a spoken one (both take the same path into `generateAnswer`). It checks that the cut-off request is aborted, that the cut-off answer keeps its first words in its own card, that a typed question is not sent until the screen answer finishes, and that no error status appears. It fails if the abort is removed, and if the wait for screen answers is removed.

- [x] **B4. The Whisper fallback answers half-finished questions, sometimes twice**: M
  - **Why:** A 7-second timer starts when speech begins ([openai.js:890](src/utils/openai.js#L890)). A question longer than 7 seconds is transcribed from partial audio and answered, then answered again when the real transcript arrives.
  - **Done when:** The fallback runs only after speech stops with no transcript, and a late transcript is de-duplicated.
  - **Status:** Done on `dev` (`holdUtterance` and `fallBackToWhisper` in [openai.js](src/utils/openai.js)).
    - Audio is kept per utterance, by realtime item id. Nothing is transcribed while someone is still speaking.
    - After speech stops, Whisper runs for that utterance only if its transcript fails or is empty (at once), or if none arrives within 5 s.
    - Whichever of the transcript and the Whisper result comes second is dropped, so each utterance is answered once.
    - Speech cut off by a dropped connection goes to Whisper straight away, since its transcript will never come.
    - Pausing listening or ending the session drops anything still waiting.
    - [whisperFallback.test.js](src/utils/whisperFallback.test.js) covers it: a 12-second question, a failed transcript, and no transcript, each followed by a late transcript. Run against the old code, it fails at "no Whisper call mid-question".
    - The L12 realtime-event check in Electron gives the same results as before.

- [x] **B5. "Mic + speaker" audio mode corrupts the audio**: M
  - **Why:** Microphone and system audio are appended chunk by chunk to the same realtime buffer ([openai.js:1109–1129](src/utils/openai.js#L1109-L1129)), interleaving two streams on one timeline. The candidate's own speech also gets answered.
  - **Done when:** Either the streams are mixed into one before sending, or they go to separate sessions so that only the other party's speech triggers answers.
  - **Status:** Done on `dev` by mixing (`sendSpeakerAudio` and `sendMicAudio` in [openai.js](src/utils/openai.js)).
    - While speaker audio is flowing, mic audio is added into it sample by sample, clipped to 16-bit range, so the model hears one timeline at real-time speed.
    - With no speaker audio for 300 ms, the mic is sent on its own.
    - This sits in the main process, so it also covers macOS, where speaker audio comes from SystemAudioDump. That part is untested here.
    - "Mic only" no longer starts the speaker capture on Windows, Linux or macOS. It used to send both streams too.
    - Your own speech can trigger answers in "both" mode. The question filter skips most statements; separate sessions per speaker would be a larger change.
    - [openai.test.js](src/utils/openai.test.js) covers mixing, clipping and mic only. It fails if the mic is sent on its own again.
    - Checked in the real app on Windows, with real loopback and microphone counted by a fake session over 3 s:
      - speaker only: 31 chunks;
      - mic only: 29 (61 before, with the speaker mixed in);
      - both: 30 (59 before, two streams taking turns).

- [ ] **B6. macOS: right audio channel dropped, Intel Macs unsupported**: S/M
  - **Why:** `convertStereoToMono` keeps only the left channel ([openai.js:1071](src/utils/openai.js#L1071)). `SystemAudioDump` is built for arm64 only.
  - **Done when:** Both channels are averaged, and the binary is built from source as a signed universal binary.
  - **Status:** Half done on `dev`.
    - [x] Both channels are averaged ([macAudio.js](src/utils/macAudio.js), `convertStereoToMono`). [macAudio.test.js](src/utils/macAudio.test.js) checks that sound on only the left or only the right is kept, and that full-scale samples do not overflow; it fails on the old code. Not run on a Mac.
    - [ ] A universal `SystemAudioDump` built from source and signed. Needs a Mac, and the source (S6 asks where the binary comes from).

- [x] **B7. Remaining debrief gaps**: S
  - **Why:** Only OpenAI can write a debrief ([openai.js:551](src/utils/openai.js#L551)). Sessions with only screen questions never get one ([openai.js:547](src/utils/openai.js#L547)). An API error looks the same as "nothing to analyse".
  - **Done when:**
    - Whichever provider is configured writes the debrief.
    - Screen-only sessions get one.
    - Errors show a message with a retry button.
  - **Status:** Done on `dev` (`generateSessionDebrief` in [openai.js](src/utils/openai.js), `_generateDebrief` in [PhantomApp.js](src/components/app/PhantomApp.js), [DebriefView.js](src/components/views/DebriefView.js)).
    - The debrief uses OpenAI when that key is set, otherwise Claude, through the existing Claude client with its refusal fallback.
    - A session with only screen answers gets a debrief. A session with nothing asked still shows the empty state.
    - API errors are no longer returned as "no debrief". The page shows the error with a **Try Again** button, which retries the same session.
    - [openai.test.js](src/utils/openai.test.js) covers each case with a fake Claude client and fetch. It fails if screen-only sessions are skipped again.
    - Checked in the real app with a fake Claude client and no network: a Claude-only, screen-only session showed the error with Try Again, and the retry showed the debrief. Before the fix this session showed "No debrief available yet".

- [x] **B8. The `+` key is taken system-wide**: S
  - **Why:** The analyze-screen shortcut is a bare `Plus`, plus the numpad `+` ([window.js:151](src/utils/window.js#L151), [:303](src/utils/window.js#L303)). Both are registered for the app's whole lifetime.
  - **Done when:** The default uses a modifier key, or shortcuts without a modifier are registered only while a session is active.
  - **Status:** Done on `dev` with the second option, so `+` stays the key ([window.js](src/utils/window.js), `setSessionShortcuts`).
    - Any shortcut without Ctrl, Alt, Shift or Cmd, including `+` and the numpad `+`, is held only from session start until the session is closed. The rest of the time the key types normally in other apps.
    - Shortcuts with a modifier, including a rebound Analyze Screen, still work at all times.
    - The session starts in the `start-live-listening` and `start-new-session` handlers, even if live listening fails to connect, and ends in `close-session`.
    - Trade-off: `+` no longer starts a session from the start screen. Start with `Ctrl + Enter`, or rebind Analyze Screen to a key with a modifier.
    - The README and the settings description now say this.
    - [window.test.js](src/utils/window.test.js) covers it. The test fails if the session check is removed.
    - The real-app controls run (26/26) checks that `+` is free before a session, held from a real session start and after a keybind change, and freed when the session closes.

- [x] **B9. Screen capture picks the wrong monitor**: S
  - **Why:** The capture handler always takes `sources[0]` ([window.js:82](src/utils/window.js#L82)), and the still-frame fallback always uses the primary display ([window.js:386](src/utils/window.js#L386)).
  - **Done when:** By default it captures the display Phantom is on, and the user can pick another.
  - **Status:** Done on `dev` ([window.js](src/utils/window.js), `captureDisplay`).
    - The live stream and the still frame both capture the display Phantom is on.
    - Customize → Audio Input → **Screen to Capture** lists each display by name and size and saves the pick in the `screenDisplay` setting. A picked display that is no longer connected falls back to the one Phantom is on.
    - The live stream picks its display when a session starts, so a change applies from the next session. The still frame picks each time.
    - [window.test.js](src/utils/window.test.js) covers the choice. It fails if the picked display is ignored.
    - Checked in the real app on a two-monitor setup (laptop screen plus a DELL P2214H in portrait):
      - auto with Phantom on either monitor captures that monitor;
      - each picked monitor is captured;
      - an unplugged pick falls back;
      - the picker lists both monitors and saves the choice.
      - Before the fix, every case captured Screen 1.

- [ ] **B10. Small bugs**: S in total
  - [x] `index.html` loads a `script.js` that doesn't exist. Done: the tag is removed.
  - [x] `update-keybinds` is handled twice ([index.js:307](src/index.js#L307) and `window.js`). Done: the `window.js` copy is removed. The `index.js` handler also saves the keybinds.
  - [x] ~~The update check runs twice.~~ Not a bug: `AppHeader.js` is never loaded (nothing renders `<app-header>`, and `components/index.js` is never imported), so only [PhantomApp.js:484](src/components/app/PhantomApp.js#L484) checks. `AppHeader.js` and `components/index.js` are dead code for C1. The check still reads `package.json` from `master`, so a version bump pushed to `master` shows "update available" before any release exists (R3).
  - [ ] The Exam profile is missing from the answer prompt's profile map ([answers.js:170](src/utils/answers.js#L170)). Waits for S7, which decides whether exam use stays in the product.
  - [ ] The Feedback page shows the feedback form of the project Phantom comes from ("Cheating daddy feedback", [FeedbackView.js](src/components/views/FeedbackView.js)), so what users send goes to that project's owner. Needs the owner's own form link, or the page removed.
  - [ ] Answers are forced to English ([answers.js:191](src/utils/answers.js#L191)), while the stored `selectedLanguage` setting does nothing. Needs a decision: answer in the interview's language, or remove the setting.
  - [x] ~~The "get API key" links still point to Google AI Studio and Groq.~~ The visible links in [MainView.js:995](src/components/views/MainView.js#L995) already go to OpenAI and Anthropic. Done: the two uncalled Google and Groq handlers in `PhantomApp.js` are removed.
  - [x] Saved API keys are never checked. Done: when a key field on the start screen is left, main makes one free models lookup with it (`check-api-key`) and the field shows "Key works." or the problem in plain words, in red. The lookup cannot see an empty OpenAI balance; that still shows on the first answer. Checked in the real app with both providers stubbed: wrong keys, right keys, editing clears the result, and an empty field sends nothing. It also found that the OpenAI key was saved with any spaces pasted around it, which would fail in a session; it is now trimmed on save, like the Claude key.
  - [x] The emergency erase (`Ctrl+Shift+E`) asked the page to erase and quit 300 ms later, whatever happened. With the page busy for 2 s, the app quit with keys and history still on disk. Done: main now erases first ([window.js](src/utils/window.js), `emergencyErase`), and still tells the page.
  - [x] Every control was checked in the real app after S1, from an Electron script with a temp config. Shortcuts were captured instead of registered; screen capture and the AI call were stubbed, so nothing left the machine.
    - All 13 default shortcuts register: move, hide/show, click-through, next step, previous/next answer, scroll, analyze screen and erase.
    - Each shortcut has its effect.
    - The buttons work: hide, minimize, close, quit, listening, answer length, and the coding overlay.
    - `Ctrl+Shift+L` works, and a changed keybind is re-registered.
    - The erase removes keys and history before the quit, even with the page frozen.
  - [x] `sendToRenderer` sent to `BrowserWindow.getAllWindows()[0]`. Checked: while the coding overlay is open, that is the overlay, so answers and status went to the wrong window. Done: it now picks the window showing `index.html` ([openai.js:75](src/utils/openai.js#L75)).
  - [x] Changing any shortcut in Settings turned the kill switch off. Settings sends only the shortcuts it lists, and Emergency Erase was not one of them. Main registered that list as it came, so `Ctrl+Shift+E` stopped working until the next start. "Reset to defaults" did the same. Done:
    - Main fills in any shortcut a message leaves out from the defaults, and takes only known shortcuts as strings ([index.js](src/index.js), `update-keybinds`).
    - Settings lists Emergency Erase. Help lists it too, with Analyze Screen and Answer Length.
    - [controls.spec.js](e2e/controls.spec.js) changes a shortcut in Settings, resets them all, and sends a partial list; each step fails against the old code. It also checks that the erase removes the saved custom prompt.
  - [x] A screen capture that gave no answer left the live view "analyzing", and from then on Analyze Screen and `+` did nothing for the rest of the session. This happens when the screen stream is not ready yet or a frame fails to encode. Done: the capture is awaited from start to send, and the state clears when it ends ([AssistantView.js](src/components/views/AssistantView.js), `handleScreenAnswer`). [controls.spec.js](e2e/controls.spec.js) presses `+` twice, also on the numeric keypad; the second press failed before.
  - [x] A shortcut another app held at start stayed dead until Phantom restarted. Found on the user's machine: Phantom opened while an older copy was still running, got none of its 13 keys, and kept none after the old copy closed. Done: a key that is taken is asked for again every 3 seconds until it is free ([window.js](src/utils/window.js), `retryWaiting`). [window.test.js](src/utils/window.test.js) fails against the old code; checked in the real app with a second process holding `Ctrl+\`.
  - [x] The Code Assistant (coding overlay) showed on shared screens and in the taskbar: unlike the main window, it had no content protection. The hide key also left it on screen. Done ([codingOverlay.js](src/utils/codingOverlay.js)):
    - It is left out of screen capture, kept off the taskbar, and shown without taking focus.
    - `Ctrl+\` hides and shows it with the main window, and the emergency erase closes it first.
    - It now opens by itself when an answer has code. The answer prompt writes code only when the question asks for it. The old trigger, a keyword list on the question, matched words like "string", "tree" and "search", so it is no longer used here.
    - The toolbar button follows the window's real state, including when the window opens by itself or closes from its own button.
    - [codingOverlay.test.js](src/utils/codingOverlay.test.js) and [app.spec.js](e2e/app.spec.js) cover it.

---

## 4. Cleanup and structure

- [ ] **C1. Delete dead code and dependencies**: S
  - **Why:**
    - `gemini.js` (1,138 lines), `localai.js` (437), `cloud.js` (208), `prompts.js` (225), `components/app/AppHeader.js` and `components/index.js` are never loaded.
    - `renderer.js` keeps an unused `captureScreenshot` ([renderer.js:473](src/utils/renderer.js#L473)).
    - Storage still holds Gemini and Groq daily limits ([storage.js:253–396](src/storage.js#L253-L396)) and a Groq key.
    - The Google Search toggle does nothing ([openai.js:1239](src/utils/openai.js#L1239)).
    - `@huggingface/transformers`, `onnxruntime-node`, `onnxruntime-web`, `sharp`/`@img`, `@google/genai` and `ollama` take about 380 MB of `node_modules`. The ONNX and transformers packages are also unpacked into the installer (`forge.config.js` → `asar.unpack`).
  - **Done when:** All of it is removed (or parked on a branch if Local AI comes back), with installer size and cold-start time recorded before and after.
  - **Status:** Partly done on `dev`: everything not tied to the Local AI decision (B1).
    - Removed: `gemini.js`, `cloud.js`, `AppHeader.js`, `components/index.js`, the unused `captureScreenshot`, the Gemini/Groq daily limits, and the Groq key with its IPC channels.
    - Also removed: the Google Search setting. It had no control in the UI and did nothing.
    - Removed the `@google/genai` package: `npm audit --omit=dev` went from 21 findings (11 high, 4 critical) to 8 (4 high, 2 critical).
    - `localai.js` now takes its three helpers from `openai.js`, so it still loads if B1 keeps it.
    - Waiting on B1: `localai.js`, `prompts.js`, the Local AI settings, and the `ollama` and `@huggingface/transformers` packages. The remaining critical findings come from transformers.
    - Checked: `npm test`, the real-app controls run (26/26), and the S1 smoke run over every view.

- [x] **C2. Split `openai.js` and rename the Gemini leftovers**: M · done
  - **Why:** One 1,337-line file holds transcription, question detection, answers for two providers, the debrief, the Whisper fallback, macOS audio and every IPC handler. Names such as `initialize-gemini`, `setupGeminiIpcHandlers` and `geminiSessionRef` describe a backend that is no longer used.
  - **Done when:**
    - [x] The Gemini names are gone. Done on `dev`: the IPC channel is `start-live-listening` (page: `startLiveListening`), the handler setup is `setupSessionIpcHandlers`, the session holder is `liveSessionRef`, and the start screen's OpenAI key field is `_openaiKey`. That last name was taken by a dead copy (a second OpenAI key loaded from `credentials.openaiKey`, never shown or used), which is removed. The outdated file comments (old model names, "drop-in for gemini.js") are rewritten.
    - [x] Transcription, answer providers, debrief, audio capture and IPC each live in their own module.
      - Part 2 done on `dev`: the parts that hold no session state are moved out, unchanged: [debrief.js](src/utils/debrief.js), [macAudio.js](src/utils/macAudio.js) (macOS system audio), [questionDetection.js](src/utils/questionDetection.js), [openaiErrors.js](src/utils/openaiErrors.js), [wav.js](src/utils/wav.js) (the Whisper upload), [openaiModels.js](src/utils/openaiModels.js) and [redact.js](src/utils/redact.js) (S4 logging). `openai.js` is down from 1,787 to 1,392 lines. The tests import from the new modules.
      - Fixed on the way: macOS system audio went straight to the socket, so pausing listening did not pause it, and audio from the first seconds while live listening connected was dropped. The capture now hands each chunk to the same function as the page's audio, which checks both. A unit test plays the macOS capture and fails on the old path. Not run on a Mac.
      - Part 4 done on `dev`: `openai.js` is gone. Its code moved unchanged into:
        - [liveSession.js](src/utils/liveSession.js): the realtime socket, the listening gate, mixing, held audio, the Whisper fallback, the handover and reconnects.
        - [answers.js](src/utils/answers.js): the session record and its saving, the question merge, the "Heard" line, the system prompt and the answers from both providers.
        - [sessionIpc.js](src/utils/sessionIpc.js): the IPC handlers.
        - [toRenderer.js](src/utils/toRenderer.js): messages to the main window and the cost meter. The key check moved to [openaiAnswer.js](src/utils/openaiAnswer.js), next to the answer stream.
      - Each module keeps its own state. Where another module changed it directly, it now calls a small function instead: the live session reports partial transcripts and speech stops to `answers.js`, and the IPC handlers start and end live listening, pause it, and set the answer length through functions.
      - The tests moved with the code (`openai.test.js` is now [session.test.js](src/utils/session.test.js)). Older entries in this plan still link to `openai.js` for the code as it was then.
    - [x] All answer providers share one streaming interface that supports cancellation (needed for B3 and L3). Done on `dev`: the OpenAI answer stream moved to [openaiAnswer.js](src/utils/openaiAnswer.js) as `streamOpenAIAnswer`, with the same contract as Claude's `streamClaudeScreenAnswer`: an abort `signal`, `onConnect` when the response starts, `onText(textSoFar, isFirst)` per token, and `{ text, model, usage }` back. Only the prompt differs, because the APIs do: OpenAI takes the finished message list, Claude a system prompt, history and the question. `openai.js` is down to 1,331 lines.

- [ ] **C3. Settle the tech direction and fix `AGENTS.md`**: S
  - **Why:** `AGENTS.md` prescribes strict TypeScript, React 19, shadcn and `npm run typecheck`. None of these exist; the app is plain JavaScript and Lit.
  - **Done when:** The decision is written down, and `AGENTS.md` and `README.md` describe the real stack and the features that actually work.
  - **Recommendation:** Keep Lit, and add `// @ts-check` with JSDoc types file by file. A framework rewrite would not help latency.

- [x] **C4. Add linting**: S
  - **Done when:** ESLint runs with a small rule set alongside `prettier --check`, and both run in CI (T4).
  - **Status:** ESLint is in ([eslint.config.js](eslint.config.js)): the recommended rules (undefined names, unused code, unreachable code), with style left to Prettier. `npm run lint` is clean and CI runs it. Its first run found real faults, now fixed: the listening toggle in `AssistantView` used a global that only existed by accident, and dead variables in `openai.js`, `renderer.js` and `codingOverlay.js`. Prettier (pinned at 3.10.3) has formatted the whole repo once, and CI runs `prettier --check`. Markdown keeps 2-space lists through an override in `.prettierrc`, and `.prettierignore` now exists, as `AGENTS.md` already claimed. The formatting changed no screen: every view, scrolled top to bottom, plus the coding overlay, was captured before and after and compared pixel by pixel, and all were identical. The one changing area was the overlay's animated loading dots, which also differ between two runs of the same code.

---

## 5. Tests and CI

- [ ] **T1. An eval set for answers**: M · L8 and L11 need it
  - **Done when:**
    - There are 30–50 real questions (recorded voice clips and screenshots), each with a graded expected answer.
    - A script scores any prompt or model change against them.
    - Prompt and model changes ship only with a score attached.
  - **Why it matters:** The current ~13k-character prompt grew by adding rules without measuring them, including a dedicated rule for one specific question ([openai.js:198](src/utils/openai.js#L198)).

- [x] **T2. Unit tests with `node:test` (no new dependencies)**: M · done
  - **Cover first:**
    - [x] The storage merge in `saveSession` ([storage.test.js](src/storage.test.js)).
    - [x] Session-id validation and settings writes (S2, [storage.test.js](src/storage.test.js)); the link allowlist ([externalLinks.test.js](src/utils/externalLinks.test.js)).
    - [x] `isAddressedToCandidate` and `isMeaningfulTranscript` ([openai.test.js](src/utils/openai.test.js)).
    - [x] The OpenAI streaming parser. It is now its own function, `readChatStream`; the test covers lines and UTF-8 characters split across chunks, and fails if the decoder stops streaming.
    - [x] Version comparison. It moved out of `PhantomApp.js` into `isNewerVersion` ([version.js](src/utils/version.js), [version.test.js](src/utils/version.test.js)). The test covers numbers compared as numbers (`0.10.0` after `0.9.0`) and malformed versions, which never count as an update. Checked in the real app: a newer version on GitHub shows the update notice, the same version does not.
    - [x] The résumé parser: text and Markdown files, unsupported types, and text cleanup ([resumeParser.test.js](src/utils/resumeParser.test.js)). PDF and DOCX need sample files.
    - [x] The main-window preload: channel allowlist, no leak of the real `ipcRenderer`, and no Node use in page code ([preload.test.js](src/preload.test.js), S1).
  - **Done when:** `npm test` runs them, and every B fix lands with a test.
  - **Status:** `npm test` runs 42 tests. Every finished B fix now has a permanent test. B2, B4, B5, B7, B8, B9 and the B10 key check are unit tests. The fixes that need the real app are Playwright tests (T3):
    - B3, answers replacing each other: [answers.spec.js](e2e/answers.spec.js).
    - B8 and the B10 emergency erase: [controls.spec.js](e2e/controls.spec.js).
    - The B10 window fix: [controls.spec.js](e2e/controls.spec.js) pages through answers while the coding overlay is open. With the old code, the shortcut reached the overlay and the test fails.

- [x] **T3. Electron smoke test plus a latency regression check**: M · done
  - **Done when:** A Playwright test using `_electron.launch` checks this flow against mocked AI providers:
    1. The app starts and a session starts.
    2. An answer streams in.
    3. Closing the session shows the debrief.
    4. A recorded 1,500-token stream is replayed, and the test fails if any render frame exceeds 50 ms (guards L5).
  - **Status:** [e2e/app.spec.js](e2e/app.spec.js), run with `npm run test:e2e`; CI runs it on Ubuntu as its own job. It launches the real app with a temporary config and user-data folder, and answers the Claude API from inside the main process, so nothing leaves the machine. The test:
    - enters a Claude key and sees "Key works.";
    - starts a session and asks a question;
    - streams a 1,500-piece answer (6,000 characters of headings, lists and code, arriving in bursts);
    - ends the session from the menu and reads the debrief;
    - checks that Claude received the question for both the answer and the debrief.
  - **The frame check differs from the wording above.** The correct code does not meet "no frame over 50 ms": in most runs the browser's own layout of the growing answer takes 1–2 frames of 50–59 ms. The test fails when half the frames or more go over 50 ms. Measured share of long frames: 0–3% for the real code on a desktop, 22% on GitHub's Linux runner (no GPU), 81% and 86% for the two regressions below. It uses long animation frames, because the long-task API does not see work inside `requestAnimationFrame`, where L5 renders. A first version built on long tasks still passed with a 60 ms render added.
  - **Checked against two regressions, both of which fail the test:**
    - a 60 ms render on every frame: 24 of 28 frames over 50 ms;
    - rendering on every token, as before L5: 62 of 77 frames over 50 ms.
    - The real code passed 5 runs out of 5, with 0–2 long frames each.
  - **Controls check:** [e2e/controls.spec.js](e2e/controls.spec.js) runs in the same suite and drives every control in the real app. Shortcuts are captured in place of the OS ones and pressed from the test. Screen capture and the screen answer are stubbed, and every network call is refused. It checks:
    - all 12 shortcuts register, and `+` and numpad `+` are held only during a session (B8);
    - the window moves, hides and shows;
    - click-through reaches the page;
    - the minimize, `[hide]` and close buttons work;
    - `Ctrl+Enter` starts a session only with a key;
    - answers can be paged and scrolled;
    - `+` sends the screen;
    - listening, answer length (button and `Ctrl+Shift+L`) and the coding overlay work, and shortcuts still reach the main window while the overlay is open (B10);
    - a changed keybind replaces the old one;
    - the page logs no errors.
  - **Kill switch:** the controls test lets the app really quit. It freezes the page for 2 s, presses `Ctrl+Shift+E`, and checks that the window is hidden at once, that the app exits within 3 s, and that `credentials.json`, `credentials.enc` and the history file are gone. Two regressions were tried and both fail the test: skipping the erase in the main process ("credentials.enc left"), and registering `+` outside a session.
  - **Answers replacing each other (B3):** [e2e/answers.spec.js](e2e/answers.spec.js), described under B3.
  - **Session start (L9, L10):** [e2e/start.spec.js](e2e/start.spec.js), described under L10. It is the first test with an OpenAI key: [fakeOpenAI.js](e2e/fakeOpenAI.js) is preloaded into the main process and stands in for OpenAI's live-audio socket and HTTP API.
  - Every e2e test starts the app through [e2e/launch.js](e2e/launch.js). The app's update check still calls GitHub at startup and gets a 404, because the repository is private (R3). The controls test ignores that one error. Answering the request inside the test worked locally, but on CI the app sent it before the test could catch it.
  - Without a window manager (CI's virtual screen) a window cannot be minimized, so on Linux the test checks that the minimize button calls the window's minimize, not the result.
  - **Not yet:** the stream is generated, not recorded from a real session; record one when L1 runs live. The key check and the accessibility audit are still throwaway scripts.

- [ ] **T4. CI on GitHub Actions**: S
  - **Done when:** Every pull request runs:
    - `npm ci`
    - `prettier --check` and lint
    - `npm test`
    - `npm audit --omit=dev --audit-level=high`
    - `electron-forge package` on Windows, macOS and Linux
  - **Status:** the skeleton is in ([ci.yml](.github/workflows/ci.yml)): `npm ci` and `npm test` on Ubuntu, for every pull request and every push to `master` or `dev`. Its first run on GitHub passed (2026-12-17). `prettier --check` and lint run too (C4), and the Playwright test runs as a second job (T3). Packaging is in too: a `package` job runs `electron-forge package` on Windows, macOS and Linux, unsigned (R1). It runs for pull requests and manual runs (`gh workflow run ci.yml --ref dev`), not on every push, because the repository is private and macOS minutes count ten times. Its first run passed on all three (2026-12-18): Windows x64, Linux x64, and macOS arm64 only, since the runner is an Apple-silicon Mac (Intel builds are part of B6). Still to add: `npm audit` (after S5; it fails today).

---

## 6. Packaging and release

- [ ] **R1. Code signing**: M
  - **Why:** Windows builds are unsigned, so SmartScreen warns users. macOS signing and notarisation are commented out in `forge.config.js`.
  - **Done when:** CI produces signed (and, on macOS, notarised) builds, with the signing secrets stored in CI.

- [ ] **R2. Tighten macOS entitlements**: S
  - **Why:** `entitlements.plist` grants `cs.debugger`, `cs.disable-library-validation` and `network.server`. The current code doesn't appear to need them.
  - **Done when:** Each entitlement has a reason, and the signed app still captures audio and the screen.

- [ ] **R3. Real auto-update**: M
  - **Why:** Today there is only a banner linking to GitHub releases, triggered by `package.json` on `master`.
  - **Done when:** The app updates itself from signed, published releases.

- [ ] **R4. Release hygiene**: S · needs the owner for the release itself
  - **Done when:** Every release has a git tag and a `CHANGELOG.md` entry, and the version in `package.json` matches the tag.
  - **Status:** [CHANGELOG.md](CHANGELOG.md) is written: 0.7.0 (the first version here) and an Unreleased section for everything on `dev`, in plain words. The repository has no tags yet. Left for the owner: choose the next version number, set it in `package.json`, rename Unreleased to it, merge to `master`, and tag it (`git tag v0.8.0 && git push origin v0.8.0`, for example). Tagging 0.7.0 needs the owner too: the first commit on `master` is the likely point.

---

## 7. Product and UX

- [x] **U1. Data retention controls**: S/M
  - **Why:** History stores full transcripts of the other party indefinitely.
  - **Done when:**
    - The user can set history to auto-delete after N days.
    - A single session can be deleted.
    - A session can be exported as Markdown.
  - **Status:** Done on `dev`.
    - Settings → Privacy and Data → **Keep Session History**: Forever (the default), 7, 30 or 90 days. Older sessions are deleted at startup and whenever History lists sessions (`pruneOldSessions` in [storage.js](src/storage.js)).
    - A session's detail view in History has **Export**, which saves it as Markdown through the usual Save dialog ([sessionMarkdown.js](src/utils/sessionMarkdown.js)), and **Delete**, which needs a second click within 3 s.
    - Tests: [storage.test.js](src/storage.test.js) for retention, [sessionMarkdown.test.js](src/utils/sessionMarkdown.test.js) for the export.
    - Checked in the real app with sessions 2, 3 and 40 days old:
      - all were kept by default;
      - after choosing 30 days, opening History deleted the 40-day one;
      - Export saved the expected Markdown file;
      - Delete removed only that session, after the second click.

- [x] **U2. Errors users can act on**: S
  - **Done when:** Quota, invalid-key and network errors from either provider show a plain message and the fix. Reconnect progress is visible.
  - **Status:** Done on `dev`.
    - `describeOpenAIError` in [openai.js](src/utils/openai.js) and `describeClaudeError` in [claude.js](src/utils/claude.js) turn each failure into a plain message that says what to do. This covers an invalid key, no credit, a rate limit, a server error and no network.
    - OpenAI uses it for answers, the debrief, realtime error events and the live-audio socket.
    - Reconnect progress already showed as "Reconnecting... (n/3)". The final failure now says to check the connection and start a new session (screen answers still work), not to restart the app.
    - Tests are in [openai.test.js](src/utils/openai.test.js) and [claude.test.js](src/utils/claude.test.js).
    - Checked in the real app with a stubbed network: an invalid key, no credit and a dropped connection each showed the matching message.

- [x] **U3. Session cost meter**: M · done
  - **Done when:** The assistant view shows tokens and estimated cost for the current session, using the usage fields both APIs return.
  - **Status:** Done on `dev`. Once the session has made a billed call, the live view shows, for example, `~$0.04 · 12.3k tokens` at the top left, beside the Listening pill. Hovering it says it is an estimate. It started in the top bar, but at the default 300 px width it covered the profile name and pushed the timer and `[hide]` off the edge.
    - Counted, from the usage each API returns ([sessionCost.js](src/utils/sessionCost.js)):
      - answers on `gpt-4.1-mini`, with cached input at the cached price;
      - Claude answers, with cache writes and cache reads at their own prices;
      - the OpenAI warm-up at session start;
      - each transcript from `gpt-4o-mini-transcribe`;
      - the Whisper fallback, by the minute.
    - Prices are standard tier, from OpenAI's and Anthropic's price pages on 2026-12-18, in one table in `sessionCost.js`. They need updating when prices change. A Claude refusal fallback is priced as Claude Opus 5, which no fallback model exceeds.
    - Not counted:
      - answers cut off by a newer question, because a cut-off stream reports no usage (they still cost their input tokens);
      - the debrief, which runs after the session ends;
      - the realtime model, which only transcribes (`create_response: false`), so it should bill no responses.
    - Tests: [sessionCost.test.js](src/utils/sessionCost.test.js) for the arithmetic, [openai.test.js](src/utils/openai.test.js) for an OpenAI answer's usage reaching the window, and [app.spec.js](e2e/app.spec.js) for the label after a Claude answer in the real app. They fail if cached tokens are ignored or if answers stop being counted.
    - **Still to check in a real session:** that the session's total matches the providers' usage pages, and that OpenAI's transcript events carry a usage block. If they don't, transcription is not counted.

- [x] **U4. Formatted debrief and History**: S · needs S1
  - **Why:** History is plain text for now on purpose (see S1).
  - **Done when:**
    - [x] The debrief renders markdown through the same sanitiser as answers. It already rendered markdown; S1 put it through DOMPurify.
    - [x] History does the same.
  - **Status:** In History ([HistoryView.js](src/components/views/HistoryView.js)), answers, screen answers and the debrief go through `renderSafeMarkdown`, the same as live answers. The interviewer's words stay plain text. Checked in the real app with a saved session: bold text, lists, code blocks and headings render; an `onerror` image handler, a `<script>` and a `javascript:` link were stripped and none of them ran.

- [x] **U5. Accessibility pass**: M · done
  - **Done when:** The Lit views have a sensible keyboard focus order, every icon-only button has an accessible name, and all 9 themes meet WCAG AA contrast.
  - **How it was checked:** axe-core (WCAG 2 A and AA rules) ran in the real app on 10 views (start, AI customization, settings, feedback, help, history list and session, live answers, debrief, onboarding) in each of the 9 themes, with the window background opaque. The first run found 105 elements with low contrast, 22 form controls without a label, one unnamed button and no page language. The last run found none.
  - **What changed:**
    - Contrast: each theme's secondary and muted text colours were raised to at least 4.5:1 on every surface shade the theme derives (the background and its three lighter or darker steps). A visible step between body, secondary and muted text is kept. Solarized's body text and sepia's body text moved too. Message timestamps in History were drawn at half opacity; they now use 0.85, and full opacity on the user's bubble.
    - Four controls drew hard-coded white text on the accent colour, which is white in the default dark theme. The selected session type on the start screen and the active answer-length button showed no label at all. They now use the theme's button text colour.
    - Every select, slider and shortcut field has a label, the History back arrow is named, and both pages declare English.
    - Keyboard: the closed sidebar no longer takes 7 Tab stops (it is `inert` until opened), and the menu button reports whether it is open. The two "Get key" links, the Ollama link, `[hide]` and the custom-instructions accordion were click-only `span`s and `div`s; they are buttons now, so Tab reaches them and Enter works. Checked by pressing Tab and Enter in the real app: the start screen goes title bar, menu, session type, OpenAI key, its link, Claude key, its link, screen analyser, Start.
    - The structural changes render pixel-identical in every view. The colour changes are the only visible difference.
  - **Not covered:** the window is 80% opaque by default, so contrast also depends on what is behind it; this was measured at full opacity. Screen-reader announcements were not tested with a real screen reader.

- [x] **U6. Layout at the default window width**: S · done
  - **Why:** The window opens 300 px wide. Screenshots of every view in the real app, at 300 and 460 px, found:
    - The start screen had no side margin. Its padding sat on `:host`, and the app shell's reset (`* { padding: 0 }`) outranks a `:host` rule.
    - On AI Context and Settings, selects and the Upload Résumé button ran off the right edge, with a sideways scrollbar. Role, Company and Tech stack were squeezed to about 100 px. Help text sat in a narrow column beside its select and left tall empty gaps.
    - In the live view, the profile label was drawn over the status ("Answering…" over "Interview"). The Analyze Screen button was entirely off screen; only `+` reached it.
    - The menu was see-through, so the page's text showed through the menu items.
    - In light themes, code in an answer was dark text on a dark panel.
  - **Done:**
    - Form rows wrap: in a narrow window a control drops under its label, help text takes its own line, and no control is wider than its row ([sharedPageStyles.js](src/components/views/sharedPageStyles.js)). At 460 px the rows look as before.
    - The start screen's padding moved to its wrapper. It is centred only while it fits, so a short window no longer cuts off its top.
    - The live bar's profile label gives way instead of covering the status, and a long status ends in "…". Below 420 px, Analyze Screen shows only its icon, and keeps its name for screen readers.
    - The menu uses a solid version of the theme's surface colour.
    - The code panel sets its own light text, on a darker panel: above 8:1 even with white showing through a transparent window.
    - Checked: screenshots of every view before and after, at 300 and 460 px, in the dark and light themes. The e2e suite passes.
    - Found by Linux CI after the padding change: a click on Start Session right after typing a key could be lost. The click takes focus from the key field, which starts the key check. Its "Checking the key..." line pushed the button 22 px down before the click ended, and the click landed above it. The centred start screen had halved the jump. Done: the check shows on the "Get … key" line, so the button no longer moves. [app.spec.js](e2e/app.spec.js) checks that leaving a key field leaves Start Session in place; it fails against the old layout.

- [x] **U7. Short answers in bullets, and answers that start like speech**: S · done
  - **Why:** The user found two things. Quick mode is meant for "short, in bullets" (its button says "3-4 bullet points"), but answers came back as paragraphs. Its instruction allowed "sentences or bullets", and the rest of the prompt asks for prose, not bullets, with two prose examples. Answers also opened like a definition ("RAG, or retrieval-augmented generation, is a technique that…"), which sounds read from a script.
  - **Done** ([answers.js](src/utils/answers.js), `buildAnswerSystemPrompt`):
    - Quick mode now asks for a short spoken lead-in, then 3 to 4 one-line bullets, each with its key term in bold, and gives an example.
    - A new OPENING rule: start the way a person answers mid-conversation ("Yeah, so…", "Sure, so…", "Honestly, …"), vary it between answers, and never open with a dictionary-style definition. MCQ answers and code still start directly.
    - The two prose examples open the same way.
  - **Checked** with the real answer model (gpt-4.1-mini, the app's prompt and a sample CV): 3 questions in quick and full mode, before and after. Quick went from 0 bullets and 77–156 words to 4 bullets and 63–87 words. Every answer now starts with a spoken lead-in, and full mode stays in paragraphs. Seen by eye on 3 questions only; T1 is the real check.
  - Left as is: the questions were asked one at a time, so all full answers began "Sure, so…". In a session the earlier answers are in the conversation, which is what "vary it" relies on.

- [x] **U8. A way back to the session from other pages**: S · done
  - **Why:** During a session, opening Settings, History or another page from the menu left no way back. The menu showed "End Session" only on the session page and had no Session entry. On those pages the red close dot quit the whole app, where on the session page it ends the session with a debrief.
  - **Done** ([PhantomApp.js](src/components/app/PhantomApp.js)):
    - While a session runs, other pages show "← Back to session" in the top bar, and the menu has "Back to Session" and "End Session".
    - The red dot ends a running session from any page.
    - [app.spec.js](e2e/app.spec.js) goes to Settings mid-session, comes back both ways with the answer still there, and ends the session from Settings.

---

## Suggested order

| When                    | Items                                                                  | Why this order                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Week 1                  | L1, then L2, L4, L6; commit section 0; C1, S3, S4; T2 and T4 skeletons | Measure first, then the cheapest latency wins. Less code and a safety net before the big changes.                        |
| Week 2                  | B3 → L3; L5 + S1 + C2 together; L12                                    | Cancellation unlocks speculative answers. Rendering, security and the module split touch the same code, so do them once. |
| Week 3                  | T1, then L8, L11, L14; L7, L9, L10                                     | Prompt, model and matching changes need the eval set. Then audio and session plumbing.                                   |
| Week 4                  | S2, S5, L13, B1–B10                                                    | Hardening, Electron upgrade, soak test, and the remaining bugs, each with a test.                                        |
| Weeks 5–6               | T3, R1–R4, U1–U5                                                       | Latency regression guard, signed builds and auto-update, then UX.                                                        |
| From day 1, in parallel | S6, S7                                                                 | Legal outcomes can change what ships.                                                                                    |
