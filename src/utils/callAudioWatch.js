// macOS call-audio helper (SystemAudioDump) watchdog: what to tell the user when it exits on its own.
// It exits when the output device changes (headphones plugged in or switched) — restarting fixes
// that — or when screen/system audio recording permission is missing, which restarting can't fix.
// Plain Node, unit-tested.

const CALL_AUDIO_STATUS = {
    restarting: 'Call audio stopped — restarting...',
    back: 'Call audio back',
    gaveUp: 'Call audio stopped — restart the session',
    permission: 'Call audio blocked — allow Screen & System Audio Recording in System Settings, then restart',
};

// The helper's stderr when macOS refused capture (ScreenCaptureKit TCC errors).
const PERMISSION_PATTERN = /TCC|declined|not authori[sz]ed|permission/i;

// Why the helper exited, from its stderr: 'permission' (don't retry) or 'other' (restart it).
function helperExitReason(stderrText) {
    return PERMISSION_PATTERN.test(String(stderrText || '')) ? 'permission' : 'other';
}

module.exports = { CALL_AUDIO_STATUS, helperExitReason };
