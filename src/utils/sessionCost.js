// U3: an estimate of what the current session has cost, from the token counts each API reports.
// US$ per million tokens, standard tier, from OpenAI's and Anthropic's price pages on 2026-12-18 (gpt-6-luna: 2026-12-20).
const PRICES = {
    'gpt-6-luna': { input: 0.1, cached: 0.01, output: 0.5 },
    'gpt-4o-mini-transcribe': { input: 3, output: 5 }, // input is audio; the short text prompt costs less, so this is a slight overestimate
    'claude-opus-5': { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 },
};
const WHISPER_PER_MINUTE = 0.006;

let totals = { tokens: 0, cost: 0 };

function resetSessionCost() {
    totals = { tokens: 0, cost: 0 };
    return { ...totals };
}

// `input` counts every input token, cached and cache-write ones included, as both APIs report it.
function addTokens(model, usage) {
    const { input = 0, cached = 0, cacheWrite = 0, output = 0 } = usage || {};
    // Claude's refusal fallback can answer with another Claude model; none costs more than Opus 5.
    const p = PRICES[model] || PRICES['claude-opus-5'];
    const fresh = Math.max(0, input - cached - cacheWrite);
    totals.tokens += input + output;
    totals.cost += (fresh * p.input + cached * (p.cached ?? p.input) + cacheWrite * (p.cacheWrite ?? p.input) + output * p.output) / 1e6;
    return { ...totals };
}

function addWhisperSeconds(seconds) {
    totals.cost += (seconds / 60) * WHISPER_PER_MINUTE;
    return { ...totals };
}

module.exports = { resetSessionCost, addTokens, addWhisperSeconds, PRICES };
