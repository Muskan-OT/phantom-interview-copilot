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

const { buildAnswerSystemPrompt, TEAM_MAX_TOKENS } = loadOpenAI();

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

test('the Team prompt has the 2-4 spoken sentence rule', () => {
    const team = buildAnswerSystemPrompt('team', 'CTX');
    assert.ok(team.includes('ANSWER LENGTH: 2-4 spoken sentences, about 60 words at most'));
    assert.ok(team.includes('No markdown of any kind'));
});

test('the Team prompt has none of the full/verbose length or markdown/structure instructions', () => {
    const team = buildAnswerSystemPrompt('team', 'CTX');
    for (const phrase of INTERVIEW_ONLY) assert.ok(!team.includes(phrase), `Team prompt must not contain "${phrase}"`);
});

test('Team answers are capped at a small output budget', () => {
    assert.ok(TEAM_MAX_TOKENS > 0 && TEAM_MAX_TOKENS <= 250);
});
