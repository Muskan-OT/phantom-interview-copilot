// Claude (Anthropic) backend for screen analysis and voice/text answer fallback.
//
// Used by generateAnswer() in answers.js when the user picks Claude as the
// screen-analysis provider, has only a Claude key configured, or OpenAI's
// answer request fails and Claude is used as an automatic fallback.
const { Anthropic } = require('@anthropic-ai/sdk');

const CLAUDE_MODEL = 'claude-opus-5';
// L6: Opus 5 defaults to 'high' and its thinking is hidden, which reads as a long silence.
// 'medium' rather than 'low' because screen questions are often coding problems; compare both with L1 and T1.
const CLAUDE_EFFORT = 'medium';

// L4: one client per key, so every answer goes through the same client and connection pool.
let client = null;
let clientKey = null;
function getClient(apiKey) {
    if (!client || clientKey !== apiKey) {
        client = new Anthropic({ apiKey });
        clientKey = apiKey;
    }
    return client;
}

// Streams an answer for a screenshot, or for a plain text/voice question when used as the
// OpenAI fallback (imageBase64 omitted). `onText(fullTextSoFar, isFirst)` fires on every text
// delta so the renderer can update the response live.
async function streamClaudeScreenAnswer({ apiKey, systemPrompt, history, prompt, imageBase64, signal, onText, onConnect }) {
    const client = getClient(apiKey);

    // The Messages API requires the conversation to start with a user turn.
    const priorTurns = (history || []).filter(m => m && m.content);
    while (priorTurns.length && priorTurns[0].role !== 'user') priorTurns.shift();

    const userContent = imageBase64
        ? [
              { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
              { type: 'text', text: prompt },
          ]
        : prompt;

    const stream = client.beta.messages.stream(
        {
            model: CLAUDE_MODEL,
            max_tokens: 64000,
            // If Claude's safety classifiers decline, re-run on Anthropic's recommended fallback model.
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            output_config: { effort: CLAUDE_EFFORT },
            // The ~5k-token system prompt is identical for every question in a session, so cache it.
            system: [
                {
                    type: 'text',
                    text: `${systemPrompt}\n\nLatency-sensitive; begin your visible answer immediately.`,
                    cache_control: { type: 'ephemeral' },
                },
            ],
            messages: [...priorTurns.map(m => ({ role: m.role, content: m.content })), { role: 'user', content: userContent }],
        },
        { signal }
    );

    if (onConnect) stream.on('connect', onConnect); // response headers received

    let fullText = '';
    stream.on('text', delta => {
        if (!delta) return;
        const isFirst = fullText === '';
        fullText += delta;
        onText(fullText, isFirst);
    });

    const message = await stream.finalMessage();
    if (message.stop_reason === 'refusal' && !fullText.trim()) {
        throw new Error('Claude declined to answer this screen');
    }
    const u = message.usage || {};
    return {
        text: fullText,
        model: message.model || CLAUDE_MODEL,
        usage: {
            input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
            cached: u.cache_read_input_tokens || 0,
            cacheWrite: u.cache_creation_input_tokens || 0,
            output: u.output_tokens || 0,
        },
    };
}

// U2: each message says what to do about it.
function describeClaudeError(error) {
    if (error instanceof Anthropic.AuthenticationError) return 'Anthropic rejected the Claude API key. Check the Claude key on the start screen.';
    if (error instanceof Anthropic.PermissionDeniedError)
        return 'Your Claude API key does not have access to this model. Check its permissions at console.anthropic.com.';
    if (error instanceof Anthropic.APIError && /credit balance is too low/i.test(error.message)) {
        return 'Your Anthropic account is out of credit. Add credit at console.anthropic.com, then try again.';
    }
    if (error instanceof Anthropic.RateLimitError) return 'Claude rate limit reached. Wait a few seconds and try again.';
    if (error instanceof Anthropic.APIConnectionError) return 'Could not reach Claude. Check your internet connection.';
    if (error instanceof Anthropic.APIError && error.status >= 500) return `Claude is having trouble (error ${error.status}). Try again shortly.`;
    if (error instanceof Anthropic.APIError) return `Claude error ${error.status ?? ''}: ${error.message}`;
    return error.message;
}

// B10: a free models lookup, to tell the user at once if a key they entered does not work.
// Returns null when the key works, otherwise what is wrong in plain words.
async function checkClaudeKey(apiKey) {
    try {
        await getClient(apiKey).models.list({ limit: 1 }, { maxRetries: 0, timeout: 10000 });
        return null;
    } catch (error) {
        return describeClaudeError(error);
    }
}

module.exports = {
    CLAUDE_MODEL,
    streamClaudeScreenAnswer,
    describeClaudeError,
    checkClaudeKey,
};
