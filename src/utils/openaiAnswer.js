// Answers on OpenAI Chat Completions, streamed. Same shape as streamClaudeScreenAnswer in claude.js: the signal
// cancels it, onConnect fires when the response starts, onText(fullTextSoFar, isFirst) on every token, and it
// returns { text, model, usage }. Throws with a readable message on an API error.
const { net } = require('electron');
const { ANSWER_MODEL, ANSWER_REASONING } = require('./openaiModels');
const { openAIErrorFrom, describeOpenAIError } = require('./openaiErrors');

// U3: token counts in the cost meter's terms.
const openAIUsage = u => u && { input: u.prompt_tokens || 0, cached: u.prompt_tokens_details?.cached_tokens || 0, output: u.completion_tokens || 0 };

// Reads a streamed Chat Completions body. `onText(fullTextSoFar, isFirst)` fires on every token.
// Returns the full text and the usage block from the final chunk (null if the stream has none).
async function readChatStream(body, onText) {
    let text = '';
    let usage = null;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let isFirst = true;
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const data = trimmed.slice(6);
            if (data === '[DONE]') continue;
            try {
                const json = JSON.parse(data);
                if (json.usage) usage = json.usage;
                const token = json.choices?.[0]?.delta?.content || '';
                if (token) {
                    text += token;
                    onText(text, isFirst);
                    isFirst = false;
                }
            } catch (e) {
                // Skip non-JSON keepalive lines
            }
        }
    }
    return { text, usage };
}

async function streamOpenAIAnswer({ apiKey, messages, signal, onConnect, onText }) {
    // L4: Electron's net.fetch keeps the connection open between questions. Node's fetch drops it
    // after ~4 s idle, so a question after a pause paid ~350-400 ms for a new handshake (measured).
    const response = await net.fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal,
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: ANSWER_MODEL,
            stream: true,
            stream_options: { include_usage: true }, // final chunk carries token counts, incl. cached prompt tokens
            reasoning_effort: ANSWER_REASONING,
            temperature: 0.6,
            max_completion_tokens: 2048,
            messages,
        }),
    });

    if (!response.ok) throw await openAIErrorFrom(response);
    onConnect?.();
    const { text, usage } = await readChatStream(response.body, onText);
    return { text, model: ANSWER_MODEL, usage: openAIUsage(usage) };
}

// B10: a free models lookup, to tell the user at once if a key they entered does not work. It cannot see
// an empty balance; that shows on the first answer. Returns null when the key works, otherwise the problem.
async function checkOpenAIKey(apiKey) {
    try {
        const response = await net.fetch(`https://api.openai.com/v1/models/${ANSWER_MODEL}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(10000),
        });
        return response.ok ? null : (await openAIErrorFrom(response)).message;
    } catch (error) {
        return describeOpenAIError({ message: error.message });
    }
}

module.exports = { streamOpenAIAnswer, readChatStream, openAIUsage, checkOpenAIKey };
