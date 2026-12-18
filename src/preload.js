// Preload for the main window (S1). The page runs with context isolation and no Node, and reaches the
// main process only through this bridge, on the channels listed here. A new channel must be added here.
const { contextBridge, ipcRenderer } = require('electron');

const INVOKE = new Set([
    'capture-screen-still',
    'check-api-key',
    'close-coding-overlay',
    'close-session',
    'generate-debrief',
    'get-app-version',
    'get-displays',
    'initialize-cloud',
    'start-live-listening',
    'initialize-local',
    'open-coding-overlay',
    'open-external',
    'quit-application',
    'send-image-content',
    'send-text-message',
    'set-answer-length',
    'start-macos-audio',
    'start-new-session',
    'stop-macos-audio',
    'storage:clear-all',
    'storage:delete-all-sessions',
    'storage:delete-session',
    'storage:get-all-sessions',
    'storage:get-api-key',
    'storage:get-claude-api-key',
    'storage:get-config',
    'storage:get-credentials',
    'storage:get-keybinds',
    'storage:get-preferences',
    'storage:get-session',
    'storage:save-session',
    'storage:set-api-key',
    'storage:set-claude-api-key',
    'storage:set-config',
    'storage:set-credentials',
    'storage:set-keybinds',
    'storage:set-preferences',
    'storage:update-config',
    'storage:update-preference',
    'toggle-listening',
    'toggle-window-visibility',
    'upload-resume',
    'window-minimize',
]);

const SEND = new Set(['latency-mark', 'update-keybinds', 'view-changed']);

const ON = new Set([
    'clear-sensitive-data',
    'click-through-toggled',
    'debrief-ready',
    'navigate-next-response',
    'navigate-previous-response',
    'new-response',
    'question-heard',
    'reconnect-failed',
    'save-conversation-turn',
    'save-screen-analysis',
    'save-session-context',
    'scroll-response-down',
    'scroll-response-up',
    'session-cost',
    'update-response',
    'update-status',
    'whisper-downloading',
]);

function notAllowed(channel) {
    return new Error(`IPC channel not allowed: ${channel}`);
}

contextBridge.exposeInMainWorld('electron', {
    platform: process.platform,
    // L7: a MessagePort straight to the main process for one audio source ('speaker' or 'mic'). A port cannot cross
    // this bridge, so the page's end arrives as a window message: { phantomAudioPort: source } with the port.
    openAudioPort: source => {
        if (source !== 'speaker' && source !== 'mic') throw notAllowed(`audio-port:${source}`);
        const { port1, port2 } = new MessageChannel();
        ipcRenderer.postMessage('audio-port', source, [port1]);
        window.postMessage({ phantomAudioPort: source }, '*', [port2]);
    },
    ipcRenderer: {
        invoke: (channel, ...args) => (INVOKE.has(channel) ? ipcRenderer.invoke(channel, ...args) : Promise.reject(notAllowed(channel))),
        send: (channel, ...args) => {
            if (!SEND.has(channel)) throw notAllowed(channel);
            ipcRenderer.send(channel, ...args);
        },
        // Nothing here may hand the page the real ipcRenderer, or it could use any channel. Listeners get
        // null instead of the IpcRendererEvent (its `sender` is ipcRenderer), and the unsubscribe returns
        // nothing (removeListener returns ipcRenderer). on() returns the unsubscribe because functions
        // crossing the bridge are new proxies on every call, so removeListener(channel, fn) could never match.
        on: (channel, listener) => {
            if (!ON.has(channel)) throw notAllowed(channel);
            const wrapped = (_event, ...args) => listener(null, ...args);
            ipcRenderer.on(channel, wrapped);
            return () => {
                ipcRenderer.removeListener(channel, wrapped);
            };
        },
        removeAllListeners: channel => {
            if (!ON.has(channel)) throw notAllowed(channel);
            ipcRenderer.removeAllListeners(channel);
        },
    },
});
