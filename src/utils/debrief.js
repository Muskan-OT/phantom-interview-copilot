const { getApiKey, getClaudeApiKey } = require('../storage');
const { streamClaudeScreenAnswer, describeClaudeError } = require('./claude');
const { ANSWER_MODEL, ANSWER_REASONING } = require('./openaiModels');
const { openAIErrorFrom } = require('./openaiErrors');

// Feature 6: Session debrief generation. Returns null when there is nothing to debrief and throws on API errors.
async function generateSessionDebrief(convHistory, screenHistory, profile) {
    if (!convHistory?.length && !screenHistory?.length) {
        return null;
    }

    const apiKey = getApiKey();
    const claudeApiKey = getClaudeApiKey();
    if (!apiKey && !claudeApiKey) throw new Error('Add an OpenAI or Claude API key to get a debrief');

    // Build a readable transcript
    let transcript = '';
    for (const turn of convHistory || []) {
        if (turn.transcription) transcript += `Q: ${turn.transcription}\n`;
        if (turn.ai_response) transcript += `A: ${turn.ai_response}\n\n`;
    }
    if (screenHistory && screenHistory.length > 0) {
        transcript += '\n--- Screen Analysis Sessions ---\n';
        for (const entry of screenHistory) {
            if (entry.prompt) transcript += `Screen prompt: ${entry.prompt}\n`;
            if (entry.response) transcript += `Analysis: ${entry.response}\n\n`;
        }
    }

    const systemPrompt = `You are a post-interview coach. Analyze this session transcript and generate a structured debrief. Be specific, constructive, and actionable. Format your response exactly as requested.`;

    const userPrompt = `Analyze this ${profile || 'interview'} session and produce a debrief in this exact format:

## Session Summary
(2-3 sentence overview of the session)

## Questions Asked
(bulleted list of topics/questions covered)

## Performance Highlights
(what went well — be specific)

## Areas to Improve
(specific gaps or weak answers)

## Topics to Study
(concrete study recommendations with priorities)

## Next Steps
(actionable 3-5 items)

---

SESSION TRANSCRIPT:
${transcript}`;

    if (!apiKey) {
        try {
            const result = await streamClaudeScreenAnswer({ apiKey: claudeApiKey, systemPrompt, history: [], prompt: userPrompt, onText: () => {} });
            return result.text.trim() || null;
        } catch (error) {
            throw new Error(describeClaudeError(error));
        }
    }

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: ANSWER_MODEL,
            stream: false,
            reasoning_effort: ANSWER_REASONING,
            temperature: 0.7,
            // Not streamed: gpt-6-luna fails a reply that reaches the limit instead of cutting it, so leave plenty of room.
            max_completion_tokens: 4000,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
            ],
        }),
    });

    if (!response.ok) throw await openAIErrorFrom(response);

    const json = await response.json();
    console.log('Session debrief generated');
    return json.choices?.[0]?.message?.content?.trim() || null;
}

module.exports = { generateSessionDebrief };
