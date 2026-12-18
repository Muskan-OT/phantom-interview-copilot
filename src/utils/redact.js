// S4: logs show only the length of what was said or answered. Set DEBUG_CONTENT=1 to log the text while debugging.
function redact(text) {
    return process.env.DEBUG_CONTENT ? text : `[${(text || '').length} chars]`;
}

module.exports = redact;
