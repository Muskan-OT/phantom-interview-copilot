// "Mini" OpenAI models, as requested.
// Realtime is used ONLY for live speech-to-text. The actual answers are written
// by a capable mini chat model so they are complete, correct, and competitive.
const REALTIME_MODEL = 'gpt-realtime-mini'; // GA realtime mini model (transcription only)
const TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
// Answers, screen questions and the debrief. gpt-4.1-mini shuts down on 2027-01-14; this one gave the first word in
// 0.7-0.9 s against 1.0-2.2 s, on the app's own prompt (measured 2026-12-20).
const ANSWER_MODEL = 'gpt-6-luna';
// No reasoning: the fastest first word, and the only setting at which the model accepts a temperature.
const ANSWER_REASONING = 'none';

module.exports = { REALTIME_MODEL, TRANSCRIBE_MODEL, ANSWER_MODEL, ANSWER_REASONING };
