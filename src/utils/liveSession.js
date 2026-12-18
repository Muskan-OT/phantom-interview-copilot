// Live listening: an OpenAI Realtime socket that only transcribes (REALTIME_MODEL, TRANSCRIBE_MODEL). It gates and
// mixes the captured audio, holds audio while a socket connects (L10), falls back to Whisper for an utterance with no
// transcript (B4), replaces the socket before its time limit (L10), and reconnects when it drops.
const WebSocket = require('ws');
const { getApiKey } = require('../storage');
const redact = require('./redact');
const { addTokens, addWhisperSeconds } = require('./sessionCost');
const { REALTIME_MODEL, TRANSCRIBE_MODEL } = require('./openaiModels');
const { describeOpenAIError } = require('./openaiErrors');
const { addWavHeader, buildMultipartBody } = require('./wav');
const { sendToRenderer, showCost } = require('./toRenderer');
const {
    initializeNewSession,
    warmUpAnswers,
    queueTranscription,
    restoreHeard,
    showPartialTranscript,
    dropPartialTranscript,
    clearPendingQuestion,
    noteSpeechStop,
} = require('./answers');

let isInitializingSession = false;

// Audio gate: always on by default so the session starts listening immediately.
let listeningEnabled = true;

// Feature 4: Whisper fallback audio buffering
let speechAudioBuffer = []; // audio of the utterance being spoken
let speechActive = false;
// B4: each finished utterance, by realtime item id, waits here for its transcript. If none comes, or it is
// empty or failed, Whisper transcribes that utterance; whichever of the two comes second is dropped.
const utterances = new Map(); // item id -> { audio, timer, settled }
const WHISPER_FALLBACK_MS = 5000;

// B5: with mic and speaker both on, each mic sample is added to the speaker sample of the same moment,
// so the realtime model hears one timeline instead of the two streams' chunks taking turns.
const MIC_QUEUE_MAX = 24000; // bytes: 0.5 s of 24 kHz PCM16 mono
const SPEAKER_IDLE_MS = 300; // no speaker audio for this long: the mic is sent on its own
let micQueue = Buffer.alloc(0);
let lastSpeakerAt = 0;

// Reconnection variables
let isUserClosing = false;
let sessionParams = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 3;
// Set when the realtime session reports an error that no amount of reconnecting will fix
// (e.g. no billing credits), so we stop wasting reconnect attempts on it.
let realtimeNonRetryable = null;
const RECONNECT_DELAY = 2000;

// ============ Feature 4: Whisper fallback ============

function clearPendingAudio() {
    for (const u of utterances.values()) clearTimeout(u.timer);
    utterances.clear();
    speechAudioBuffer = [];
    speechActive = false;
    micQueue = Buffer.alloc(0);
    heldAudio = [];
    heldAudioBytes = 0;
}

// L10: audio that arrives while live listening connects or reconnects is held, up to the last 15 s, and sent once
// a socket is open, so a question asked in that gap is still heard.
const HELD_AUDIO_MAX_BYTES = 48 * 15000; // PCM16 mono at 24 kHz is 48 bytes per ms
let heldAudio = [];
let heldAudioBytes = 0;
const heldAudioSink = { sendAudio: holdAudio };

function holdAudio(base64) {
    if (!sessionParams) return; // no live session wanted: the session was ended
    heldAudio.push(base64);
    heldAudioBytes += Buffer.byteLength(base64, 'base64');
    while (heldAudioBytes > HELD_AUDIO_MAX_BYTES) heldAudioBytes -= Buffer.byteLength(heldAudio.shift(), 'base64');
}

function sendHeldAudio(session) {
    const held = heldAudio;
    heldAudio = [];
    heldAudioBytes = 0;
    for (const base64 of held) session.sendAudio(base64);
}

function sendSpeakerAudio(session, base64) {
    lastSpeakerAt = Date.now();
    if (!micQueue.length) return session.sendAudio(base64);
    const mixed = Buffer.from(base64, 'base64');
    const n = Math.min(mixed.length, micQueue.length) & ~1;
    for (let i = 0; i < n; i += 2) {
        mixed.writeInt16LE(Math.max(-32768, Math.min(32767, mixed.readInt16LE(i) + micQueue.readInt16LE(i))), i);
    }
    micQueue = micQueue.subarray(n);
    session.sendAudio(mixed.toString('base64'));
}

function sendMicAudio(session, base64) {
    if (Date.now() - lastSpeakerAt > SPEAKER_IDLE_MS) {
        micQueue = Buffer.alloc(0);
        return session.sendAudio(base64);
    }
    micQueue = Buffer.concat([micQueue, Buffer.from(base64, 'base64')]).subarray(-MIC_QUEUE_MAX);
}

// Speech stopped: keep that utterance's audio until its transcript arrives.
function holdUtterance(itemId) {
    const u = { audio: speechAudioBuffer, settled: false };
    speechAudioBuffer = [];
    u.timer = setTimeout(() => fallBackToWhisper(itemId), WHISPER_FALLBACK_MS);
    utterances.set(itemId, u);
}

function fallBackToWhisper(itemId) {
    const u = utterances.get(itemId);
    if (!u || u.settled) return;
    clearTimeout(u.timer);
    u.settled = true;
    const audio = u.audio;
    u.audio = null;
    whisperFallback(audio);
}

async function whisperFallback(audioChunks) {
    if (!audioChunks?.length) return;

    console.log('Whisper fallback triggered — transcribing buffered audio');

    const apiKey = getApiKey();
    if (!apiKey) return;

    try {
        // Merge all base64 chunks into one PCM buffer
        const pcmBuffer = Buffer.concat(audioChunks.map(b64 => Buffer.from(b64, 'base64')));

        if (pcmBuffer.length < 2400) {
            // Too short to be meaningful (< 0.05s at 24kHz 16-bit)
            return;
        }

        const wavBuffer = addWavHeader(pcmBuffer, 24000, 1, 16);
        const boundary = `boundary${Date.now().toString(16)}`;
        // No language hint — auto-detect per utterance so English/Urdu code-switching works.
        const body = buildMultipartBody(wavBuffer, 'audio.wav', boundary, null);

        const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
            },
            body: body,
        });

        if (!response.ok) {
            console.error('Whisper fallback HTTP error:', response.status);
            return;
        }

        const json = await response.json();
        showCost(addWhisperSeconds(pcmBuffer.length / 48000)); // 24 kHz, 16-bit mono
        const transcript = (json.text || '').trim();

        if (transcript) {
            console.log('Whisper fallback used — transcript:', redact(transcript));
            queueTranscription(transcript);
        }
    } catch (error) {
        console.error('Whisper fallback error:', error);
    }
}

// ============ OpenAI Realtime session ============

// Wraps the realtime WebSocket and exposes a small interface the rest of the
// app relies on: { sendAudio, close }.
class OpenAIRealtimeSession {
    constructor(ws) {
        this.ws = ws;
        this.sentAudioMs = 0; // L1: audio sent on this socket, to place speech_stopped's audio_end_ms in wall-clock time
    }

    _send(obj) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(obj));
        }
    }

    sendAudio(base64Pcm16) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return holdAudio(base64Pcm16);
        // Feature 4: Buffer audio when speech is active for Whisper fallback
        if (speechActive) {
            speechAudioBuffer.push(base64Pcm16);
        }
        // PCM16 mono at 24 kHz is 48 bytes per ms.
        this.sentAudioMs += Buffer.byteLength(base64Pcm16, 'base64') / 48;
        this._send({ type: 'input_audio_buffer.append', audio: base64Pcm16 });
    }

    close() {
        try {
            if (this.ws) this.ws.close();
        } catch (e) {
            console.error('Error closing OpenAI session:', e);
        }
        this.ws = null;
    }
}

// L10: a realtime session lasts at most 60 minutes; session.created says when it ends. A few minutes before, a
// second socket opens and takes over at the next pause in speech, so transcription never stops for a reconnect.
const REALTIME_MAX_MS = 60 * 60 * 1000;
const HANDOVER_LEAD_MS = 3 * 60 * 1000;
const HANDOVER_FORCE_MS = 30 * 1000; // still speaking this close to the end: switch anyway
const RETIRE_GRACE_MS = 10 * 1000; // the old socket stays open this long for transcripts still on their way
let handover = null; // { old, connecting, next, forceTimer, retireTimer, oldClosed }

function scheduleHandover(session, endsAt) {
    clearTimeout(session.handoverTimer);
    session.endsAt = endsAt;
    session.handoverTimer = setTimeout(() => startHandover(session), Math.max(0, endsAt - HANDOVER_LEAD_MS - Date.now()));
}

async function startHandover(old) {
    if (handover || !sessionParams || global.liveSessionRef?.current !== old) return;
    const h = (handover = { old, connecting: true });
    const { apiKey, customPrompt, profile, language } = sessionParams;
    h.next = await initializeOpenAISession(apiKey, customPrompt, profile, language, true);
    h.connecting = false;
    if (handover !== h) return h.next?.close(); // the session was ended meanwhile
    if (!h.next) {
        // The old socket works until it ends; then the usual reconnect takes over.
        handover = null;
        if (h.oldClosed) attemptReconnect();
        return;
    }
    if (h.oldClosed || !speechActive) return finishHandover(h);
    // Otherwise the old session's next speech_stopped finishes it.
    h.forceTimer = setTimeout(() => finishHandover(h), Math.max(0, old.endsAt - HANDOVER_FORCE_MS - Date.now()));
}

function finishHandover(h) {
    if (handover !== h || !h.next || h.retireTimer) return;
    clearTimeout(h.forceTimer);
    const { old, next } = h;
    if (speechActive) {
        // Mid-speech: the old session transcribes what it has heard, the new one hears the rest.
        old._send({ type: 'input_audio_buffer.commit' });
        speechActive = false;
    }
    old.retired = true;
    global.liveSessionRef.current = next;
    sendHeldAudio(next); // audio that came while the old socket was already gone
    h.retireTimer = setTimeout(() => {
        old.close();
        if (handover === h) handover = null;
    }, RETIRE_GRACE_MS);
}

function cancelHandover() {
    if (!handover) return;
    clearTimeout(handover.forceTimer);
    clearTimeout(handover.retireTimer);
    handover = null;
}

async function initializeOpenAISession(apiKey, customPrompt = '', profile = 'interview', language = 'en-US', isReconnect = false) {
    if (isInitializingSession) {
        console.log('Session initialization already in progress');
        return false;
    }

    isInitializingSession = true;
    if (!isReconnect) {
        sendToRenderer('session-initializing', true);
        sessionParams = { apiKey, customPrompt, profile, language };
        reconnectAttempts = 0;
        realtimeNonRetryable = null;
    }

    if (!isReconnect) {
        initializeNewSession(profile, customPrompt);
        if (apiKey) warmUpAnswers(apiKey);
    }

    return new Promise(resolve => {
        let settled = false;
        const url = `wss://api.openai.com/v1/realtime?model=${REALTIME_MODEL}`;
        // GA endpoint: no OpenAI-Beta header (it was beta-only and is now rejected).
        const ws = new WebSocket(url, {
            headers: {
                Authorization: `Bearer ${apiKey}`,
            },
        });

        const session = new OpenAIRealtimeSession(ws);

        ws.on('open', () => {
            console.log('OpenAI realtime session connected');
            sendToRenderer('update-status', 'Live session connected');

            // Transcription-only realtime session. We do NOT let the realtime model
            // answer (create_response: false) — answers are written by the chat model
            // so they are complete and competitive. No language is pinned: each
            // server-VAD turn is transcribed with auto language detection so the
            // interviewer can switch between English and Urdu (or any language)
            // mid-interview without a manual setting.
            session._send({
                type: 'session.update',
                session: {
                    type: 'realtime',
                    output_modalities: ['text'],
                    audio: {
                        input: {
                            format: { type: 'audio/pcm', rate: 24000 },
                            transcription: { model: TRANSCRIBE_MODEL },
                            turn_detection: {
                                type: 'server_vad',
                                threshold: 0.55,
                                prefix_padding_ms: 300,
                                silence_duration_ms: 800,
                                create_response: false,
                            },
                        },
                    },
                },
            });

            sendHeldAudio(session);
            scheduleHandover(session, Date.now() + REALTIME_MAX_MS); // until session.created says when it ends
            isInitializingSession = false;
            if (!isReconnect) sendToRenderer('session-initializing', false);
            if (!settled) {
                settled = true;
                resolve(session);
            }
        });

        ws.on('message', raw => {
            let message;
            try {
                message = JSON.parse(raw.toString());
            } catch (e) {
                return;
            }
            handleRealtimeMessage(message, session);
        });

        ws.on('error', err => {
            console.error('OpenAI realtime session error:', err.message);
            // ws reports a refused upgrade as "Unexpected server response: 401".
            const status = Number(/Unexpected server response: (\d+)/.exec(err.message)?.[1]) || undefined;
            // A replacement that fails to connect is not shown: the current socket still works (L10).
            if (!handover?.connecting) sendToRenderer('update-status', 'Error: ' + describeOpenAIError({ status, message: err.message }));
            isInitializingSession = false;
            if (!isReconnect) sendToRenderer('session-initializing', false);
            if (!settled) {
                settled = true;
                resolve(null);
            }
        });

        ws.on('close', () => {
            console.log('OpenAI realtime session closed');
            clearTimeout(session.handoverTimer);
            // L10: a replaced session, or a replacement that closed before taking over, while the current one works.
            const current = global.liveSessionRef?.current;
            if (session.retired || (current && current !== session)) {
                if (handover?.next === session) cancelHandover();
                return;
            }
            if (isUserClosing) {
                isUserClosing = false;
                sendToRenderer('update-status', 'Session closed');
                return;
            }
            if (speechActive) {
                // B4: the transcript of speech cut off by the close will never come.
                speechActive = false;
                const itemId = `closed-${Date.now()}`;
                holdUtterance(itemId);
                fallBackToWhisper(itemId);
            }
            if (handover?.old === session) {
                // L10: closed while its replacement connects or waits for a pause: the replacement takes over now.
                handover.oldClosed = true;
                if (handover.next) finishHandover(handover);
                return;
            }
            if (realtimeNonRetryable) {
                console.log('Not reconnecting — non-retryable error:', realtimeNonRetryable);
                sendToRenderer('update-status', 'Live listening stopped. ' + describeOpenAIError({ message: realtimeNonRetryable }));
                sessionParams = null;
                realtimeNonRetryable = null;
                return;
            }
            if (sessionParams && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                attemptReconnect();
            } else {
                sendToRenderer('update-status', 'Session closed');
            }
        });
    });
}

function handleRealtimeMessage(message, session) {
    switch (message.type) {
        // What the interviewer said (input audio transcription). queueTranscription answers it
        // at once and merges it with a fragment heard just before (L3).
        case 'conversation.item.input_audio_transcription.delta': {
            showPartialTranscript(message.item_id, message.delta);
            break;
        }

        case 'conversation.item.input_audio_transcription.failed': {
            dropPartialTranscript(message.item_id);
            restoreHeard();
            fallBackToWhisper(message.item_id);
            break;
        }

        case 'conversation.item.input_audio_transcription.completed': {
            if (message.usage?.type === 'tokens') {
                showCost(addTokens(TRANSCRIBE_MODEL, { input: message.usage.input_tokens || 0, output: message.usage.output_tokens || 0 }));
            }
            dropPartialTranscript(message.item_id);
            const text = (message.transcript || '').trim();
            const u = utterances.get(message.item_id);
            if (!text) {
                restoreHeard();
                fallBackToWhisper(message.item_id);
            } else if (u?.settled) {
                // Whisper already answered this utterance.
                utterances.delete(message.item_id);
                restoreHeard();
            } else {
                console.log('Transcription:', redact(text));
                if (u) {
                    clearTimeout(u.timer);
                    utterances.delete(message.item_id);
                }
                queueTranscription(text);
            }
            break;
        }

        // Feature 4: Speech started — buffer this utterance's audio for the Whisper fallback
        case 'input_audio_buffer.speech_started': {
            sendToRenderer('update-status', 'Hearing...');
            speechActive = true;
            speechAudioBuffer = [];
            break;
        }

        case 'input_audio_buffer.speech_stopped': {
            speechActive = false;
            holdUtterance(message.item_id);
            const now = Date.now();
            // audio_end_ms is in this session's audio timeline; our sent audio is "now" on that timeline.
            noteSpeechStop({ vadEvent: now, speechStopped: now - (session.sentAudioMs - message.audio_end_ms) });
            if (handover?.old === session) finishHandover(handover); // L10: the pause a waiting replacement needs
            break;
        }

        case 'session.created': {
            // L10: when this session ends, in seconds since epoch; its replacement is timed from it.
            if (Number.isFinite(message.session?.expires_at)) scheduleHandover(session, message.session.expires_at * 1000);
            break;
        }

        case 'error': {
            const errMsg = message.error?.message || 'Unknown error';
            console.error('OpenAI realtime error event:', errMsg);
            sendToRenderer('update-status', 'Error: ' + describeOpenAIError({ code: message.error?.code, message: errMsg }));
            // Billing/quota errors will fail identically on every retry — don't burn reconnect
            // attempts on them, just say so plainly.
            if (/no credits remaining|insufficient_quota|exceeded your current quota|invalid_api_key|incorrect api key/i.test(errMsg)) {
                realtimeNonRetryable = errMsg;
            }
            break;
        }

        default:
            // Ignore the many other realtime events we don't need.
            break;
    }
}

async function attemptReconnect() {
    reconnectAttempts++;
    console.log(`Reconnection attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`);
    clearPendingQuestion();
    sendToRenderer('update-status', `Reconnecting... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

    await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAY));

    try {
        const session = await initializeOpenAISession(
            sessionParams.apiKey,
            sessionParams.customPrompt,
            sessionParams.profile,
            sessionParams.language,
            true
        );

        if (session && global.liveSessionRef) {
            global.liveSessionRef.current = session;
            // Conversation context is preserved in chatHistory across reconnects.
            sendToRenderer('update-status', 'Reconnected! Listening...');
            return true;
        }
    } catch (error) {
        console.error(`Reconnection attempt ${reconnectAttempts} failed:`, error);
    }

    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        return attemptReconnect();
    }

    sendToRenderer('reconnect-failed', {
        message: `Live listening stopped: could not reconnect after ${MAX_RECONNECT_ATTEMPTS} tries. Check your internet connection, then end this session and start a new one. Screen answers still work.`,
    });
    sessionParams = null;
    return false;
}

// Captured audio, from the page or from SystemAudioDump: dropped while listening is paused, held while live
// listening connects.
function receiveAudio(source, base64) {
    if (!listeningEnabled) return;
    const session = global.liveSessionRef?.current || (sessionParams && heldAudioSink);
    if (session) (source === 'mic' ? sendMicAudio : sendSpeakerAudio)(session, base64);
}

function isListening() {
    return listeningEnabled;
}

function setListening(enabled) {
    listeningEnabled = !!enabled;
    // Reset speech buffer when pausing so stale audio doesn't trigger a whisper call.
    if (!listeningEnabled) clearPendingAudio();
    return listeningEnabled;
}

async function startLiveListening(apiKey, customPrompt, profile, language) {
    const session = await initializeOpenAISession(apiKey, customPrompt, profile, language);
    // L10: the live view shows while this connects, so the session may have been ended meanwhile.
    if (session && !sessionParams) {
        session.close();
        return false;
    }
    if (session) {
        global.liveSessionRef.current = session;
        return true;
    }
    return false;
}

// The user ended the session: close every socket, including a replacement still connecting.
function closeLiveSession() {
    isUserClosing = true;
    sessionParams = null;
    if (handover) {
        handover.old.close();
        handover.next?.close(); // one still connecting is closed when it opens
        cancelHandover();
    }
    const sessionRef = global.liveSessionRef;
    if (sessionRef?.current) {
        sessionRef.current.close();
        sessionRef.current = null;
    }
}

module.exports = {
    receiveAudio,
    isListening,
    setListening,
    startLiveListening,
    closeLiveSession,
    clearPendingAudio,
    // exported for unit tests
    handleRealtimeMessage,
    OpenAIRealtimeSession,
    sendSpeakerAudio,
    sendMicAudio,
};
