// Whether a live session opens the microphone. Plain Node, unit-tested.
//
// Team Client Meeting: only the "My mic" toggle decides (default Off = scripted mode, call audio
// only); the Audio Mode setting doesn't apply. Every other profile follows Audio Mode, as before.
function shouldOpenMic({ profile, audioMode, teamMicOn }) {
    if (profile === 'team') return teamMicOn === true;
    return audioMode === 'mic_only' || audioMode === 'both';
}

module.exports = { shouldOpenMic };
