// U1: a saved session as Markdown, for export from History. Answers and the debrief are already Markdown.
export function sessionToMarkdown(session) {
    const lines = [`# Phantom session${session.profile ? ` (${session.profile})` : ''}`, ''];
    if (session.createdAt) lines.push(`_${new Date(session.createdAt).toLocaleString()}_`, '');

    const turns = session.conversationHistory || [];
    if (turns.length) {
        lines.push('## Conversation', '');
        for (const turn of turns) {
            if (turn.transcription) lines.push(`**Interviewer:** ${turn.transcription}`, '');
            if (turn.ai_response) lines.push('**Answer:**', '', turn.ai_response.trim(), '');
        }
    }

    const screens = (session.screenAnalysisHistory || []).filter(entry => entry.response);
    if (screens.length) {
        lines.push('## Screen answers', '');
        screens.forEach((entry, i) => lines.push(...(i ? ['---', ''] : []), entry.response.trim(), ''));
    }

    if (session.debrief) {
        // Sessions saved by older builds may hold the debrief as an object.
        const debrief =
            typeof session.debrief === 'string' ? session.debrief.trim() : '```json\n' + JSON.stringify(session.debrief, null, 2) + '\n```';
        lines.push('## Debrief', '', debrief, '');
    }
    return lines.join('\n');
}

export function sessionFileName(sessionId) {
    const d = new Date(Number(sessionId));
    const pad = n => String(n).padStart(2, '0');
    return `phantom-session-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.md`;
}
