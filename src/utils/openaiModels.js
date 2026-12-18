// "Mini" OpenAI models, as requested.
// Realtime is used ONLY for live speech-to-text. The actual answers are written
// by a capable mini chat model so they are complete, correct, and competitive.
const REALTIME_MODEL = 'gpt-realtime-mini'; // GA realtime mini model (transcription only)
const TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
const ANSWER_MODEL = 'gpt-4.1-mini'; // smart mini model for answers + vision

module.exports = { REALTIME_MODEL, TRANSCRIBE_MODEL, ANSWER_MODEL };
