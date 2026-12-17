const test = require('node:test');
const assert = require('node:assert');

test('a session exports as Markdown with the conversation, screen answers and debrief (U1)', async () => {
    const { sessionToMarkdown, sessionFileName } = await import('./sessionMarkdown.js');
    const md = sessionToMarkdown({
        profile: 'interview',
        createdAt: 1797000000000,
        conversationHistory: [{ transcription: 'What is a closure?', ai_response: '**A closure** keeps its scope.\n' }, { transcription: 'Okay.' }],
        screenAnalysisHistory: [{ response: 'Use a hash map.' }, { response: '' }, { response: 'O(n) time.' }],
        debrief: '## Session Summary\nGood.',
    });
    assert.match(md, /^# Phantom session \(interview\)\n/);
    assert.match(
        md,
        /## Conversation\n\n\*\*Interviewer:\*\* What is a closure\?\n\n\*\*Answer:\*\*\n\n\*\*A closure\*\* keeps its scope\.\n\n\*\*Interviewer:\*\* Okay\./
    );
    assert.match(md, /## Screen answers\n\nUse a hash map\.\n\n---\n\nO\(n\) time\./);
    assert.match(md, /## Debrief\n\n## Session Summary\nGood\./);

    assert.match(sessionToMarkdown({ debrief: { summary: 'old format' } }), /```json\n\{\n {2}"summary": "old format"\n\}\n```/);
    assert.doesNotMatch(sessionToMarkdown({}), /## /, 'an empty session has no sections');
    assert.match(sessionFileName('1797000000000'), /^phantom-session-\d{4}-\d{2}-\d{2}-\d{4}\.md$/);
});
