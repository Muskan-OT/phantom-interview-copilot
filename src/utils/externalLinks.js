// S2: the only sites the page may open in the user's browser, through the open-external IPC handler.
const ALLOWED_HOSTS = new Set(['platform.openai.com', 'console.anthropic.com', 'github.com', 'forms.gle', 'ollama.com']);

function isAllowedExternalUrl(url) {
    try {
        const { protocol, hostname } = new URL(url);
        return protocol === 'https:' && ALLOWED_HOSTS.has(hostname);
    } catch {
        return false;
    }
}

module.exports = { isAllowedExternalUrl };
