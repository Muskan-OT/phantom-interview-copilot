const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// openai.js needs Electron and the storage module; stub just enough to load it outside the app.
function loadOpenAI() {
    const origLoad = Module._load;
    Module._load = function (req, ...rest) {
        if (req === 'electron') return { BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle() {}, on() {} }, app: {} };
        if (req === '../storage') {
            return {
                getApiKey: () => '',
                getClaudeApiKey: () => '',
                getDeepgramApiKey: () => '',
                getPreferences: () => ({ answerLength: 'verbose' }),
                updatePreference() {},
                saveSession() {},
                getSession() {},
            };
        }
        return origLoad.call(this, req, ...rest);
    };
    try {
        return require('../src/utils/openai');
    } finally {
        Module._load = origLoad;
    }
}

const { buildAnswerSystemPrompt, TEAM_MAX_TOKENS, TEAM_SCREENSHOT_PROMPT } = loadOpenAI();

// Phrases from the general prompt's length modes and its structure/format rules.
const INTERVIEW_ONLY = [
    'ANSWER LENGTH MODE',
    'several full paragraphs',
    'several paragraphs',
    'verbose',
    'bold anchor',
    'READING SCRIPT',
    'ANSWER STRUCTURE',
    'Clean markdown',
    'WHEN YOU WRITE CODE',
    '**',
];

test('the interview prompt still carries the length/format rules this test looks for', () => {
    const interview = buildAnswerSystemPrompt('interview', 'CTX');
    assert.ok(interview.includes('ANSWER LENGTH MODE: full'));
    for (const phrase of ['several full paragraphs', 'bold anchor', 'READING SCRIPT', 'Clean markdown']) {
        assert.ok(interview.includes(phrase), phrase);
    }
});

test('the Team prompt has the adaptive length rule and stays plain text', () => {
    const team = buildAnswerSystemPrompt('team', 'CTX');
    assert.ok(
        team.includes(
            'Match the length to the moment: one sentence for a quick reaction or follow-up question; one or two sentences for supporting a teammate; two or three sentences for a normal reply; up to about 120 words only when the client asks how something works or a teammate hands over to me for an explanation. Never longer.'
        )
    );
    assert.ok(!team.includes('2-4 spoken sentences'), 'the old fixed length rule is gone');
    assert.ok(team.includes('No markdown of any kind'));
});

test('the Team prompt has the situation rules (a-d) near the top of the Team rules, with the support example', () => {
    const team = buildAnswerSystemPrompt('team', 'CTX');
    const rules = team.indexOf('TEAM CLIENT MEETING MODE');
    const situations = team.indexOf('Before writing, decide which situation this is, based on the most recent speech:');
    assert.ok(rules !== -1 && situations > rules && situations < team.indexOf('SPEAKER LABELS:'), 'situations come first in the Team rules');
    for (const line of [
        'a) The CLIENT asked something: answer it directly.',
        "b) A TEAM member handed over to me, by my name, my role (e.g. 'our CTO', 'our engineer') or phrases like 'he will explain' / 'over to you'",
        'c) A TEAM member asked the CLIENT a question: support their question.',
        'Do not answer the question for the client.',
        'd) A TEAM member explained or answered something: support them with one or two short sentences',
        'Never contradict them; never praise or address them by name.',
        "In every case, never write in the voice of anyone except ME, and never state the client's preferences, facts or answers on their behalf.",
        'TEAM (colleague): "So what permission should each user have?"',
        'Good support: "Just to give you an idea, some businesses let front-desk staff see only bookings, while managers can also see daily sales. What would feel right for your team?"',
    ]) {
        assert.ok(team.includes(line), line);
    }
});

test('the Team prompt has the warmth rule and example, and the commitment rule', () => {
    const team = buildAnswerSystemPrompt('team', 'CTX');
    for (const line of [
        'Sound like a friendly, genuinely interested person, not a sales script.',
        "Use the client's name occasionally, not in every reply. Don't end every reply with a yes/no check like 'Does that sound right?'.",
        'Client: "my employees are not very technical"',
        "Good: \"That's a really good point, and honestly it's the most common reason these systems fail, the staff just stop using them. So we'd keep it as simple as a WhatsApp chat for them.\"",
        "Never promise timelines, delivery dates, scope, prices, features, security guarantees, training, support or services that aren't stated in the context. If the client asks for a timeline or price, say we'll confirm it in the proposal and add [confirm: ...]. Only offer services listed in About Me.",
    ]) {
        assert.ok(team.includes(line), line);
    }
});

test('Additional Instructions get their own section after the Team rules', () => {
    const custom =
        "My Name: Ali — I am the person on this call; always respond as me, in the first person.\n\nAbout Me & Experience:\nWeb apps\n\nAdditional Instructions:\nThis is discovery only: ask, don't pitch.";
    const team = buildAnswerSystemPrompt('team', custom);
    const heading = 'Instructions for this meeting (follow these over the default behaviour):';
    const section = team.indexOf(heading);
    assert.ok(section > team.indexOf('WHAT TO DO:'), 'after the Team rules');
    assert.ok(section > team.indexOf('USER-PROVIDED CONTEXT'), 'and after the context, as the last section');
    assert.ok(team.slice(section).includes("This is discovery only: ask, don't pitch."));
    assert.equal(team.split("This is discovery only: ask, don't pitch.").length, 2, 'the instructions appear once');
    assert.ok(!team.includes('Additional Instructions:'), 'moved out of the context block');
    assert.ok(team.includes('About Me & Experience:\nWeb apps'), 'the rest of the context is kept');
    // No instructions, no section.
    assert.ok(!buildAnswerSystemPrompt('team', 'CTX').includes(heading));
    // The other profiles keep Additional Instructions inside their context, as before.
    assert.ok(buildAnswerSystemPrompt('meeting', custom).includes('Additional Instructions:\nThis is discovery only'));
});

test('the Team prompt has none of the full/verbose length or markdown/structure instructions', () => {
    const team = buildAnswerSystemPrompt('team', 'CTX');
    for (const phrase of INTERVIEW_ONLY) assert.ok(!team.includes(phrase), `Team prompt must not contain "${phrase}"`);
});

test('Team answers are capped at 250 output tokens', () => {
    assert.equal(TEAM_MAX_TOKENS, 250);
});

test('the examples are generic: no names or business from a real meeting', () => {
    const team = buildAnswerSystemPrompt('team', 'CTX');
    for (const word of ['Abdullah', 'Areesha', 'salon', 'not that educated']) assert.ok(!team.toLowerCase().includes(word.toLowerCase()), word);
});

test('the Team screenshot prompt uses the adaptive length, not the old fixed 2-4 sentences', () => {
    assert.ok(
        TEAM_SCREENSHOT_PROMPT.includes(
            'two or three sentences for a normal reply, up to about 120 words only when explaining how something works. Never longer.'
        )
    );
    assert.ok(!TEAM_SCREENSHOT_PROMPT.includes('2-4'));
    assert.ok(!TEAM_SCREENSHOT_PROMPT.includes('60 words'));
    assert.ok(TEAM_SCREENSHOT_PROMPT.includes('no code, no markdown, no lists'));
});
