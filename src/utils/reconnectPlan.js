// Reconnect schedule for the Team Client Meeting live session: exponential backoff (1s, 2s, 4s, 8s,
// then every 15s) for up to two minutes after the connection dropped. Plain Node, unit-tested.

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15000;
const WINDOW_MS = 2 * 60 * 1000;

// Delay before attempt `attempt` (1-based).
function backoffDelay(attempt) {
    const n = Math.max(1, Math.floor(attempt));
    return Math.min(BASE_DELAY_MS * 2 ** (n - 1), MAX_DELAY_MS);
}

class ReconnectPlan {
    constructor({ now = () => Date.now(), windowMs = WINDOW_MS } = {}) {
        this.now = now;
        this.windowMs = windowMs;
        this.start();
    }

    start() {
        this.startedAt = this.now();
        this.attempt = 0;
    }

    // The next attempt { attempt, delayMs }, or null once the window has run out. The last delay is
    // shortened so the final attempt still happens inside the window.
    next() {
        const remaining = this.windowMs - (this.now() - this.startedAt);
        if (remaining <= 0) return null;
        this.attempt += 1;
        return { attempt: this.attempt, delayMs: Math.min(backoffDelay(this.attempt), remaining) };
    }
}

module.exports = { backoffDelay, ReconnectPlan, BASE_DELAY_MS, MAX_DELAY_MS, WINDOW_MS };
