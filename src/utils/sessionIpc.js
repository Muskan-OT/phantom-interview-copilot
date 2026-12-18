// IPC handlers for the session: live listening, captured audio, answers, the debrief and the coding overlay.
const { ipcMain } = require('electron');
const { updatePreference, saveSession, getSession } = require('../storage');
const { checkClaudeKey } = require('./claude');
const latency = require('./latency');
const { setSessionShortcuts } = require('./window');
const { generateSessionDebrief } = require('./debrief');
const { checkOpenAIKey } = require('./openaiAnswer');
const { startMacOSAudioCapture, stopMacOSAudioCapture } = require('./macAudio');
const { sendToRenderer } = require('./toRenderer');
const { initializeNewSession, getCurrentSessionData, getSessionRecord, setAnswerLength, stopWarmUp, generateAnswer } = require('./answers');
const { receiveAudio, isListening, setListening, startLiveListening, closeLiveSession, clearPendingAudio } = require('./liveSession');

function setupSessionIpcHandlers(sessionRef) {
    global.liveSessionRef = sessionRef;
    latency.setupLatencyIpc();

    ipcMain.handle('start-live-listening', async (event, apiKey, customPrompt, profile = 'interview', language = 'en-US') => {
        setSessionShortcuts(true); // the session runs on even if live listening fails to connect
        return startLiveListening(apiKey, customPrompt, profile, language);
    });

    // Cloud/local modes are not supported in the OpenAI build; fail gracefully so
    // the renderer falls back to BYOK.
    ipcMain.handle('initialize-cloud', async () => false);
    ipcMain.handle('initialize-local', async () => false);

    // L7: each captured audio source sends 100 ms chunks of 24 kHz 16-bit mono PCM on its own MessagePort, straight
    // from the page's audio thread. The port closes when the page stops capturing.
    ipcMain.on('audio-port', (event, source) => {
        const [port] = event.ports;
        if (!port) return;
        if (source !== 'speaker' && source !== 'mic') return port.close();
        port.on('message', ({ data }) => {
            const pcm =
                data instanceof ArrayBuffer
                    ? Buffer.from(data)
                    : ArrayBuffer.isView(data)
                      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
                      : null;
            if (!pcm || !pcm.length || pcm.length > 96000 || pcm.length % 2) return; // at most 1 s, whole samples
            receiveAudio(source, pcm.toString('base64'));
        });
        port.start();
    });

    ipcMain.handle('toggle-listening', async () => ({ listening: setListening(!isListening()) }));

    ipcMain.handle('set-listening', async (event, { enabled }) => ({ listening: setListening(enabled) }));

    ipcMain.handle('send-image-content', async (event, { data, prompt }) => {
        try {
            if (!data || typeof data !== 'string') {
                return { success: false, error: 'Invalid image data' };
            }
            const buffer = Buffer.from(data, 'base64');
            if (buffer.length < 1000) {
                return { success: false, error: 'Image buffer too small' };
            }
            return await generateAnswer(null, data, prompt, latency.take('screen'));
        } catch (error) {
            console.error('Error sending image:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-text-message', async (event, text) => {
        if (!text || typeof text !== 'string' || text.trim().length === 0) {
            return { success: false, error: 'Invalid text message' };
        }
        try {
            await generateAnswer(text.trim());
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-macos-audio', async () => {
        if (process.platform !== 'darwin') {
            return { success: false, error: 'macOS audio capture only available on macOS' };
        }
        try {
            const success = await startMacOSAudioCapture(base64 => receiveAudio('speaker', base64));
            return { success };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('stop-macos-audio', async () => {
        try {
            stopMacOSAudioCapture();
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('close-session', async () => {
        setSessionShortcuts(false);
        clearPendingAudio();
        try {
            stopMacOSAudioCapture();
            stopWarmUp();
            closeLiveSession();
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-current-session', async () => {
        try {
            return { success: true, data: getCurrentSessionData() };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // B2: Claude-only sessions start no live session, so the renderer sends the profile and custom prompt (CV) here.
    ipcMain.handle('check-api-key', async (event, provider, key) => {
        if (typeof key !== 'string' || !key.trim() || key.length > 500) return { ok: false, error: 'That does not look like an API key.' };
        const check = { openai: checkOpenAIKey, claude: checkClaudeKey }[provider];
        if (!check) return { ok: false, error: 'Unknown provider' };
        const error = await check(key.trim());
        return { ok: !error, error };
    });

    ipcMain.handle('start-new-session', async (event, profile, customPrompt) => {
        setSessionShortcuts(true);
        try {
            initializeNewSession(typeof profile === 'string' ? profile : null, typeof customPrompt === 'string' ? customPrompt : '');
            return { success: true, sessionId: getCurrentSessionData().sessionId };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // Feature 5: Answer length IPC handler
    ipcMain.handle('set-answer-length', async (event, mode) => {
        try {
            if (['quick', 'full', 'verbose'].includes(mode)) {
                setAnswerLength(mode);
                updatePreference('answerLength', mode);
                console.log('Answer length set to:', mode);
                return { success: true };
            }
            return { success: false, error: 'Invalid mode' };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // Feature 6: Generate session debrief IPC handler
    ipcMain.handle('generate-debrief', async (event, sessionId) => {
        const current = getSessionRecord();
        const sid = sessionId || current.sessionId;
        try {
            let convHistory = current.conversationHistory;
            let screenHistory = current.screenAnalysisHistory;
            let profile = current.profile;

            // If a specific sessionId was passed, load from storage
            if (sessionId && sessionId !== current.sessionId) {
                const storedSession = getSession(sessionId);
                if (storedSession) {
                    convHistory = storedSession.conversationHistory || [];
                    screenHistory = storedSession.screenAnalysisHistory || [];
                    profile = storedSession.profile;
                }
            }

            const debrief = await generateSessionDebrief(convHistory, screenHistory, profile);

            if (debrief && sid) {
                // Save debrief to session storage
                // Only the debrief when the session exists: a copy read here could miss a turn whose write is still running.
                if (getSession(sid)) {
                    await saveSession(sid, { debrief });
                } else {
                    await saveSession(sid, {
                        conversationHistory: convHistory,
                        screenAnalysisHistory: screenHistory,
                        profile,
                        debrief,
                    });
                }
                sendToRenderer('debrief-ready', { sessionId: sid, debrief });
            }

            return { success: true, debrief, sessionId: sid };
        } catch (error) {
            console.error('Error generating debrief:', error);
            return { success: false, error: error.message, sessionId: sid };
        }
    });

    // Feature 3: Coding overlay IPC handlers
    ipcMain.handle('open-coding-overlay', async (event, question, starterCode) => {
        try {
            const { openCodingOverlay } = require('./codingOverlay');
            openCodingOverlay(question || '', starterCode || '');
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('close-coding-overlay', async () => {
        try {
            const { closeCodingOverlay } = require('./codingOverlay');
            closeCodingOverlay();
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });
}

module.exports = { setupSessionIpcHandlers };
