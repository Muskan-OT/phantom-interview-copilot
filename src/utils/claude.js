// Claude (Anthropic) backend for screen analysis and voice/text answer fallback.
//
// Used by generateAnswer() in openai.js when the user picks Claude as the
// screen-analysis provider, has only a Claude key configured, or OpenAI's
// answer request fails and Claude is used as an automatic fallback.
const { Anthropic } = require('@anthropic-ai/sdk');

const CLAUDE_MODEL = 'claude-opus-5-5';

// Streams an answer for a screenshot, or for a plain text/voice question when used as the
// OpenAI fallback (imageBase64 omitted). `onText(fullTextSoFar, isFirst)` fires on every text
// delta so the renderer can update the response live.
async function streamClaudeScreenAnswer({ apiKey, systemPrompt, history, prompt, imageBase64, onText }) {
    const client = new Anthropic({ apiKey });

    // The Messages API requires the conversation to start with a user turn.
    const priorTurns = (history || []).filter(m => m && m.content);
    while (priorTurns.length && priorTurns[0].role !== 'user') priorTurns.shift();

    const userContent = imageBase64
        ? [
              { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
              { type: 'text', text: prompt },
          ]
        : prompt;

    const stream = client.beta.messages.stream({
        model: CLAUDE_MODEL,
        max_tokens: 64000,
        // Thinking is always on (adaptive) for this model; effort sets how hard it thinks. Screenshots are
        // exact-answer problems (code output, MCQ, coding) where correctness beats latency; spoken/typed
        // questions only land here as the OpenAI fallback, where speed matters more.
        output_config: { effort: imageBase64 ? 'xhigh' : 'low' },
        // If Claude's safety classifiers decline, re-run on Anthropic's recommended fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        // Screenshots should think as long as needed (effort above), so only push for an immediate
        // answer on spoken/typed questions.
        system: imageBase64 ? systemPrompt : `${systemPrompt}\n\nLatency-sensitive; begin your visible answer immediately.`,
        messages: [...priorTurns.map(m => ({ role: m.role, content: m.content })), { role: 'user', content: userContent }],
    });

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
    return { text: fullText, model: message.model || CLAUDE_MODEL };
}

function describeClaudeError(error) {
    if (error instanceof Anthropic.AuthenticationError) return 'Invalid Claude API key';
    if (error instanceof Anthropic.PermissionDeniedError) return 'Claude API key does not have access to this model';
    if (error instanceof Anthropic.RateLimitError) return 'Claude rate limit reached - try again shortly';
    if (error instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API - check your connection';
    if (error instanceof Anthropic.APIError) return `Claude error ${error.status ?? ''}: ${error.message}`;
    return error.message;
}

module.exports = {
    CLAUDE_MODEL,
    streamClaudeScreenAnswer,
    describeClaudeError,
};
