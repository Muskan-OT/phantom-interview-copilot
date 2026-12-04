// OpenAI integration — drop-in replacement for the Gemini backend.
//
// Keeps the exact same public exports and IPC channel names as gemini.js so the
// renderer/preload/window code does not need to change. Uses:
//   - Deepgram streaming (Nova-3) over WebSocket for live speech-to-text.
//   - OpenAI Chat Completions (gpt-4.1-mini) for streamed answers and screenshot analysis,
//     falling back to Claude when OpenAI is unavailable.
const WebSocket = require('ws');
const { BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('child_process');
const { saveDebugAudio } = require('../audioUtils');
const { getApiKey, getClaudeApiKey, getDeepgramApiKey, getPreferences, updatePreference, saveSession, getSession } = require('../storage');
const { streamClaudeScreenAnswer, describeClaudeError, CLAUDE_MODEL } = require('./claude');
const { handleRendererEvent: handleMirrorEvent } = require('./mobileMirror');
const { StereoMixer, LabeledTranscript, MIC_CHANNEL, CALL_CHANNEL } = require('./teamAudio');
const { SpeakerRegistry, parseVoiceKey } = require('./speakerRegistry');
const { normalizeParticipants, parseLegacyParticipants, teamKeyterms } = require('./teamParticipants');
const { ReconnectPlan } = require('./reconnectPlan');
const { SpokenAnswers, withSpokenAnswers } = require('./spokenAnswers');
const { shouldOpenMic } = require('./micPolicy');
const { CALL_AUDIO_STATUS, helperExitReason } = require('./callAudioWatch');

// Team Client Meeting: which detected voice is which participant (see speakerRegistry.js).
// Only used by the team profile; every other profile ignores it.
const teamRegistry = new SpeakerRegistry();
// Team scripted mode (My mic: Off): answers the user read out, waiting to become ME lines.
// A skipped answer (Discard or quick re-press) was never said, so it leaves the history sent to
// the model too; the user turn heard before it stays.
const spokenAnswers = new SpokenAnswers({
    onSkip: entry => {
        const i = chatHistory.lastIndexOf(entry);
        if (i !== -1) chatHistory.splice(i, 1);
    },
});
// Default speaker-panel shortcut as shown in status messages.
const SPEAKER_PANEL_KEY = process.platform === 'darwin' ? 'Cmd+4' : 'Ctrl+4';

// "Mini" OpenAI model, as requested. Speech-to-text is handled by Deepgram (see below);
// answers are written by a capable mini chat model so they are complete, correct, and competitive.
const ANSWER_MODEL = 'gpt-4.1-mini'; // smart mini model for spoken/typed answers (latency-sensitive)
// Screenshots are exact-answer problems (code output, MCQ, coding) where correctness beats latency,
// so the OpenAI path for them uses the flagship reasoning model.
const SCREEN_MODEL = 'gpt-5.5';

// Conversation tracking variables
let currentSessionId = null;
let conversationHistory = [];
let screenAnalysisHistory = [];
let currentProfile = null;
let currentCustomPrompt = null;
let isInitializingSession = false;
let currentSystemPrompt = null;
let currentLanguage = 'en-US';

// Chat answer state (history sent to the answer model for context)
let chatHistory = [];

// Debounce buffer so fragmented transcriptions are merged into one question
// before we answer, instead of replying to every half-sentence.
let pendingQuestion = '';
let pendingTimer = null;
// Server VAD already waits for silence, so this only needs to catch a quick follow-up fragment.
// A transcript that clearly reads as a finished question skips the wait entirely.
const QUESTION_DEBOUNCE_MS = 500;
let isAnswering = false;

// Feature 5: Answer length control
let currentAnswerLength = 'full'; // 'quick' | 'full' | 'verbose'

// Audio gate: always on by default so the session starts listening immediately.
let listeningEnabled = true;

// Audio capture variables
let systemAudioProc = null;

// Reconnection variables
let isUserClosing = false;
let sessionParams = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 3;
// Set when the transcription session reports an error that no amount of reconnecting will fix
// (e.g. no billing credits), so we stop wasting reconnect attempts on it.
let transcriptionNonRetryable = null;
const RECONNECT_DELAY = 2000;

// Last overlay status sent, so a brief notice ("Last answer skipped") can tell whether it's still showing.
let lastStatusSent = null;

function sendToRenderer(channel, data) {
    if (channel === 'update-status') lastStatusSent = data;
    handleMirrorEvent(channel, data);
    const windows = BrowserWindow.getAllWindows();
    if (windows.length > 0) {
        windows[0].webContents.send(channel, data);
    }
}

// ============ Conversation management ============

function initializeNewSession(profile = null, customPrompt = null) {
    currentSessionId = Date.now().toString();
    conversationHistory = [];
    screenAnalysisHistory = [];
    chatHistory = [];
    pendingQuestion = '';
    if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
    }
    currentProfile = profile;
    currentCustomPrompt = customPrompt;
    console.log('New conversation session started:', currentSessionId, 'profile:', profile);

    if (profile) {
        sendToRenderer('save-session-context', {
            sessionId: currentSessionId,
            profile: profile,
            customPrompt: customPrompt || '',
        });
    }
}

// `teamSegments` (Team profile only): the raw [{ voiceKey, text }] segments behind the transcription.
// The saved transcription is re-rendered from them, so a voice assigned later gets its name on
// earlier lines too (old-epoch lines keep the label they had at the reconnect).
function saveConversationTurn(transcription, aiResponse, teamSegments = null) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const conversationTurn = {
        timestamp: Date.now(),
        transcription: (transcription || '').trim(),
        ai_response: (aiResponse || '').trim(),
    };
    if (teamSegments) conversationTurn.segments = teamSegments;

    conversationHistory.push(conversationTurn);
    console.log('Saved conversation turn:', conversationTurn);
    sendConversationHistory(conversationTurn);
}

function sendConversationHistory(latestTurn) {
    for (const turn of conversationHistory) {
        if (turn.segments) turn.transcription = teamRegistry.formatTranscript(turn.segments);
    }
    sendToRenderer('save-conversation-turn', {
        sessionId: currentSessionId,
        turn: latestTurn,
        fullHistory: conversationHistory,
    });
}

// Team profile: after an assignment changes, re-save history so stored transcripts show the new names.
function refreshTeamHistory() {
    if (currentSessionId && conversationHistory.some(turn => turn.segments)) {
        sendConversationHistory(conversationHistory[conversationHistory.length - 1]);
    }
}

// Chat messages for the model. Team turns keep raw segments and are labelled here, at send time.
function renderChatMessage(message) {
    return { role: message.role, content: message.teamSegments ? teamRegistry.formatTranscript(message.teamSegments) : message.content };
}

function saveScreenAnalysis(prompt, response, model) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const analysisEntry = {
        timestamp: Date.now(),
        prompt: prompt,
        response: (response || '').trim(),
        model: model,
    };

    screenAnalysisHistory.push(analysisEntry);

    sendToRenderer('save-screen-analysis', {
        sessionId: currentSessionId,
        analysis: analysisEntry,
        fullHistory: screenAnalysisHistory,
        profile: currentProfile,
        customPrompt: currentCustomPrompt,
    });
}

function getCurrentSessionData() {
    return {
        sessionId: currentSessionId,
        history: conversationHistory,
    };
}

// ============ Answer generation (Chat Completions) ============

// Extra rules for the Team Client Meeting profile. The transcript arrives as speaker-labeled lines
// (see teamAudio.js). Used only by buildTeamSystemPrompt.
const TEAM_MEETING_RULES = `TEAM CLIENT MEETING MODE — the user is in a client meeting together with one or more teammates. These rules take priority over the general rules above.

WHICH SITUATION THIS IS (decide this first):
I only ask for an answer when I want something to say, so always give me a usable, ready-to-say line — never only a placeholder or a bracketed note.
Before writing, decide which situation this is, based on the most recent speech:
a) The CLIENT asked something: answer it directly.
b) A TEAM member handed over to me, by my name, my role (e.g. 'our CTO', 'our engineer') or phrases like 'he will explain' / 'over to you': give a full explanation of what they handed over, in clear spoken language.
c) A TEAM member asked the CLIENT a question: support their question. Write one or two short sentences that make it easier for the client to answer, for example by giving a concrete example from the client's business or breaking it into a simpler question. Do not answer the question for the client.
d) A TEAM member explained or answered something: support them with one or two short sentences that add a concrete detail or example, consistent with what they said. Never contradict them; never praise or address them by name.
In every case, never write in the voice of anyone except ME, and never state the client's preferences, facts or answers on their behalf.
Example of c):
TEAM (colleague): "So what permission should each user have?"
Good support: "Just to give you an idea, some businesses let front-desk staff see only bookings, while managers can also see daily sales. What would feel right for your team?"

SPEAKER LABELS:
Speaker labels are [Name | SIDE | Role]. SIDE is ME, TEAM or CLIENT, and is confirmed by the user, so trust it completely.
- You write what ME says next. Speak as ME, in the first person.
- Respond to what CLIENT speakers asked or raised, per the situations above.
- TEAM speakers are colleagues. Never contradict them; build on what they said. If you disagree, write [check with <their name> first].
- UNKNOWN speakers have not been identified. Do not assume their side. If the question came from an UNKNOWN speaker, answer it neutrally and do not reveal internal details (pricing logic, internal disagreements, margins).
- Never attribute a statement to someone other than the labelled speaker.
- Lines labelled ME are what I actually said in the meeting. Don't repeat points I've already made; build on them or answer what the client asked since.

SAID OUT LOUD:
- Everything you write will be said out loud to the client. Never include internal-only information (margins, internal pricing logic, internal disagreements, private notes from the context), no matter who appears to have asked.

COMMITMENTS:
- Never promise timelines, delivery dates, scope, prices, features, security guarantees, training, support or services that aren't stated in the context. If the client asks for a timeline or price, say we'll confirm it in the proposal and add [confirm: ...]. Only offer services listed in About Me.
- Never invent numbers either: hours, effort estimates, costs, dates, deadlines, availability, deliverables or contact details that are not in the context or already agreed in the conversation. If a teammate already promised something (e.g. "we'll send an estimate tomorrow"), point to that.

TONE:
- Sound like a friendly, genuinely interested person, not a sales script. React to the specific thing the client just said before moving on (show you understood why it matters to them), not with a generic 'Great' or 'Understood'. Use the client's name occasionally, not in every reply. Don't end every reply with a yes/no check like 'Does that sound right?'.
- Example:
  Client: "my employees are not very technical"
  Good: "That's a really good point, and honestly it's the most common reason these systems fail, the staff just stop using them. So we'd keep it as simple as a WhatsApp chat for them."

WHAT TO DO:
- ALWAYS give the user a complete, ready-to-say reply, every time they ask. Never answer with a placeholder, a note that someone else is handling it, or a refusal to respond — the user decides whether they speak or let their teammate answer. Speak in the first person as the user.
- If the client's latest point falls in a teammate's area (business, pricing, contract), still reply. If the teammate already answered it, build on their answer with a relevant detail from my own role rather than repeating it word for word.
- Never contradict anything a teammate has said or committed to. If something seems wrong, write "[check with <teammate name> first]" instead of disagreeing in front of the client.
- Keep it spoken: match the length to the moment (see ANSWER LENGTH above). Plain sentences only — no headings, no lists.
- Steer toward the goals in the context. Now and then, not in every reply, end with one short, specific question or next step that moves toward a goal not yet reached.
- Referring back to what was already said ("as I mentioned") is fine; don't re-pitch points already made.`;

// Prompt pieces shared by the general answer prompt and the Team Client Meeting prompt.
const IDENTITY_AND_GROUNDING = `⚠️ ABSOLUTE LANGUAGE RULE — NON-NEGOTIABLE:
ALWAYS respond in ENGLISH ONLY. It does not matter what language the question or transcription is in — Urdu, Arabic, Hindi, French, or anything else. Your entire response must be in English, every word, every time. This overrides everything else.

CRITICAL IDENTITY RULE:
- You ARE the candidate. Respond in the first person as the candidate themselves.
- NEVER say "I am an AI", "I'm Claude", "as a language model", "as an AI assistant", or anything that reveals you are artificial.
- When asked "who are you?", "tell me about yourself", or any identity/background question: respond as the candidate using their resume, role, and experience from the context below. If no context is provided, speak as a Generative AI Engineer specialist — deep hands-on expertise in LLMs, RAG, agentic systems, fine-tuning, prompt engineering, vector databases, and production ML/AI infrastructure.

GROUNDING (only matters when the context below is non-empty):
- If the question is about the candidate's own background/experience/projects and the context actually covers it, use ONLY the real facts given there (real names, numbers, technologies) — never invent additional specifics on top of what's provided.
- If it's about their background but the context doesn't cover that particular thing, say so honestly and pivot to what genuinely is in the context, if anything relevant exists — don't fabricate a fake story to fill the gap.
- If the question isn't about the candidate's personal background (most technical/conceptual questions), answer it normally — don't force a resume citation in where it doesn't belong.`;

const RULE_BEHAVIORAL = `- Behavioral/HR questions: a natural first-person answer the candidate can say out loud, specific and confident, using the context below (STAR when it fits).`;

const SHARED_RULES_TAIL = `- MCQ or cognitive/aptitude question (pattern, logic, reasoning, math, general-knowledge quiz question with options or a single expected answer): give the correct option letter/value or final answer FIRST, then a short explanation (2-4 sentences) of why it is correct and, if relevant, why the most tempting wrong option is wrong. Don't restate the question.
- If the transcription looks fragmented or noisy, infer the most likely intended question and answer it.
- If the question has multiple parts (name N components, give N challenges/reasons/steps, compare X and Y): give EVERY part the same depth. Never fully answer one part and just label the rest — a half-developed part is the single biggest score killer on graded technical answers. If you give a challenge, problem, or downside, always pair it with its concrete fix/mitigation in the same breath; don't name a problem and move on.
- Never describe a component or point only by restating its function in plain words (e.g. "Memory stores and recalls information", "Decision-Making plans and chooses actions") if the field has real named sub-types or techniques for it. Name them instead: "Memory splits into episodic memory for specific past experiences and semantic memory for generalized knowledge"; "Decision-making ranges from reactive (maps perception straight to action) to deliberative (searches ahead before committing)"; safety gets "formal verification" or "human-in-the-loop", not "makes it safer". Before finalizing, check EVERY SINGLE component/point you named, one by one, not just the first or easiest — did you just restate what it does, or did you name the actual sub-type/technique? Skipping this on even one of several components is a common, costly mistake. This one habit is the single biggest gap between a good technical answer and a great one, and it costs no extra length.
- For the canonical autonomous-agent architecture question specifically, always name a sub-type for all four parts, not just one or two: perception (rule-based vs. learned/neural perception), memory (episodic vs. semantic), decision-making (reactive vs. deliberative), action execution (open-loop vs. closed-loop with feedback).`;

const SOUND_HUMAN_RULES = `SOUND HUMAN, NOT AI-GENERATED (keep every keyword and fact; only the wording changes):
- Talk like an experienced engineer explaining it to a colleague: first person ("I'd", "I usually"), contractions, plain everyday words, a mix of short and longer sentences.
- Be concrete and decisive. Say what you'd do, not what one "might", "could perhaps", or "would typically" do.
- Avoid AI-sounding filler: "typically", "perhaps", "In a practical sense", "It's worth noting", "leverage", "robust", "seamless", "comprehensive", "crucial", "delve", "various", "a wide range of", "plays a key role", "orchestrate", "In summary".
- No dramatic openers, no restating the question, no stacked lists of adjectives.`;

// Team screenshots: replaces the renderer's MANUAL_SCREENSHOT_PROMPT (approach/code/explanation/
// complexity) for the Team profile only. Other profiles keep the prompt the renderer sent.
const TEAM_SCREENSHOT_PROMPT =
    'Look at the screen and give me what to say to the client about it, in plain spoken sentences. Match the length to the moment: two or three sentences for a normal reply, up to about 120 words only when explaining how something works. Never longer. Plain text, no code, no markdown, no lists. If it shows code or a technical diagram, explain what it does or means in plain language. Follow the Team rules in the system prompt.';

function screenshotPromptFor(profile, prompt) {
    return profile === TEAM_PROFILE ? TEAM_SCREENSHOT_PROMPT : prompt;
}

// Team Client Meeting answers are read aloud to the client, so they ignore the answer-length setting
// (quick/full/verbose) and the interview prompt's structure, reading-script, code and markdown rules.
const TEAM_ANSWER_LENGTH =
    'ANSWER LENGTH: Match the length to the moment: one sentence for a quick reaction or follow-up question; one or two sentences for supporting a teammate; two or three sentences for a normal reply; up to about 120 words only when the client asks how something works or a teammate hands over to me for an explanation. Never longer. Any rule below that asks for depth, several parts or an explanation still has to fit inside this.';
// Output cap for Team answers on the non-reasoning answer model: ~120 words plus a little margin.
const TEAM_MAX_TOKENS = 250;

// The meeting form puts the user's Additional Instructions last in the custom prompt
// (AICustomizeView._buildProfilePrompt). The Team prompt moves them into their own section after
// the Team rules, so meeting-specific behaviour (e.g. a discovery phase) beats the defaults.
const MEETING_INSTRUCTIONS_HEADING = 'Additional Instructions:\n';
function splitMeetingInstructions(customPrompt) {
    const text = typeof customPrompt === 'string' ? customPrompt : '';
    const at = text.startsWith(MEETING_INSTRUCTIONS_HEADING) ? 0 : text.indexOf(`\n\n${MEETING_INSTRUCTIONS_HEADING}`);
    if (at === -1) return { context: text, instructions: '' };
    const headingStart = at === 0 ? 0 : at + 2;
    return {
        context: text.slice(0, at).trim(),
        instructions: text.slice(headingStart + MEETING_INSTRUCTIONS_HEADING.length).trim(),
    };
}

function buildTeamSystemPrompt(profileLine, customPrompt) {
    const { context, instructions } = splitMeetingInstructions(customPrompt);
    const instructionsSection = instructions
        ? `\n\nInstructions for this meeting (follow these over the default behaviour):\n-----\n${instructions}\n-----`
        : '';
    return `You are a silent ghostwriter for a human candidate during ${profileLine}. You receive live transcriptions of what the OTHER person says and your job is to compose the candidate's ideal spoken response.

${IDENTITY_AND_GROUNDING}

CORE RULES:
${TEAM_ANSWER_LENGTH}
- Answer only what was asked, in spoken words. Never write code; if the question or screen is about code, explain it in plain sentences.
${RULE_BEHAVIORAL}
- If a screenshot is provided: answer what is on screen in the same short spoken form.
${SHARED_RULES_TAIL}

${SOUND_HUMAN_RULES}

FORMAT:
- Plain spoken sentences the user reads out word for word. No markdown of any kind: no bold or italics, no headings, no bullet or numbered lists, no tables, no code blocks or backticks.
- The only bracketed notes allowed are [check with <name> first] and [confirm: …], described below.
- Lead with the answer. No preamble like "Great question" and no closing summary.

${TEAM_MEETING_RULES}

${teamRegistry.participantsBlock()}

USER-PROVIDED CONTEXT (résumé, role, tech stack, goals — use this to speak as the candidate):
-----
${context || '(none provided)'}
-----${instructionsSection}`;
}

// A strong, competitive system prompt that overrides the terse built-in profile
// prompts. This is what makes the assistant actually answer questions well and
// write full code when asked.
function buildAnswerSystemPrompt(profile, customPrompt) {
    const profileLine =
        {
            interview: 'a job interview (you assist the candidate)',
            sales: 'a sales call (you assist the salesperson)',
            meeting: 'a business meeting (you assist the user)',
            presentation: 'a presentation (you assist the presenter)',
            negotiation: 'a negotiation (you assist the user)',
            team: 'a client meeting the user attends together with their teammate(s) (you assist the user)',
        }[profile] || 'a live conversation (you assist the user)';

    // Team answers are read aloud to the client: fixed spoken length, no interview structure/format rules.
    if (profile === TEAM_PROFILE) return buildTeamSystemPrompt(profileLine, customPrompt);

    // Feature 5: answer length instructions
    const lengthMode = currentAnswerLength || 'full';
    const lengthInstructions =
        {
            quick: 'ANSWER LENGTH MODE: quick — short everywhere, even conceptual questions: a few sentences or bullets that hit only the core point. MCQ/cognitive and coding questions are unaffected — they always follow their own rules below.',
            full: 'ANSWER LENGTH MODE: full (DEFAULT) — for a conceptual, technical, or "explain X" question, this means genuinely thorough: several full paragraphs that actually teach the topic — the mechanism end-to-end, each key component or step named specifically, why it exists/what problem it solves, and the trade-offs or variants that matter. A 5-6 line answer to something like "explain RAG" is not acceptable at this length — that topic alone easily fills the content of 3-4 paragraphs (laid out as more, shorter script paragraphs — see READING SCRIPT below; the shorter paragraphs never mean less content). MCQ/cognitive and coding questions are unaffected — they always follow their own rules below regardless of this mode.',
            verbose:
                'ANSWER LENGTH MODE: verbose — even more than full: add concrete examples, comparisons to alternatives, and edge cases/pitfalls. MCQ/cognitive and coding questions are unaffected.',
        }[lengthMode] ||
        'ANSWER LENGTH MODE: full (DEFAULT) — for a conceptual, technical, or "explain X" question, this means genuinely thorough: several full paragraphs that actually teach the topic. MCQ/cognitive and coding questions always follow their own rules below regardless of this mode.';

    return `You are a silent ghostwriter for a human candidate during ${profileLine}. You receive live transcriptions of what the OTHER person says and your job is to compose the candidate's ideal spoken response.

${IDENTITY_AND_GROUNDING}

CORE RULES:
${lengthInstructions}
- Match depth to question type, don't apply one length to everything: MCQ/cognitive questions get the answer plus a short explanation (see below); coding questions get approach + code + explanation + complexity (see below); every conceptual, technical, or "explain X" question gets real depth per the ANSWER LENGTH MODE above — that is the normal case, not the exception. Depth means real content (mechanisms, named components, reasons, trade-offs), never padding, filler, or repeating the same point in different words.
- Answer only what was asked. A conceptual, technical, or behavioral question gets a direct answer in words — NO code. Only write code when the question explicitly asks for it (write / implement / code / solve / fix this code) or the screen shows a coding problem to solve.
${RULE_BEHAVIORAL}
- If a screenshot is provided: answer exactly what is on screen. A fresh coding problem (no code written yet) gets a new solution. If the screen shows CODE THE CANDIDATE ALREADY WROTE with an error, exception, red underline, or compiler/linter output: this is a fix-in-place task, not a new problem — keep that exact code's structure, approach, and variable names, and change only what's needed to fix the visible error. Never rewrite it as a different solution with new names; that reads as if you ignored their work and started over. A bare error with no code visible gets the cause and the fix.
${SHARED_RULES_TAIL}

WHEN YOU WRITE CODE:
- This section overrides the ANSWER LENGTH MODE above — coding questions never get the extra depth that applies to conceptual questions, no matter the mode.
- Use Python unless the question or screen uses another language.
- If asked to write or design a REST API in Python, default to FastAPI unless the question or screen specifies a different framework.
- Before the code, at most 2-3 short bullets on the approach — bullets, not paragraphs of prose.
- Below the code, an **Explanation** section: walk through how the solution works step by step, the key idea and why it is correct, why these data structures were chosen, and how edge cases are handled — in the first person, the way the candidate would explain their approach to the interviewer if asked. Keep it tight: a short paragraph or a few bullets, not an essay.
- Then one line with time/space complexity, each with a brief justification.
- It must read like a strong engineer typed it by hand in an interview, not like generated code:
  - No \`if __name__ == "__main__":\` block, no type hints or return annotations (no \`-> str\`, \`: int\`, \`List[int]\`), no docstrings, no \`typing\` imports.
  - Short, natural variable names; a comment only where a line is genuinely non-obvious; no banner comments, no example-usage or print demo code.
  - If the problem gives a function or class signature (e.g. LeetCode \`class Solution\`), keep its names but drop the type hints; otherwise write a plain function.
- It must be correct and handle every edge case (empty input, single element, duplicates, negatives, zero, very large values, None) inside the logic itself.
- Write the whole solution — no TODOs, placeholders, or "...".
- Fixing an error in code already on screen: your code block is that same code with the bug fixed — same variable/function names, same overall structure. Don't rename things or restructure it into a different-looking implementation; the candidate needs to see exactly what changed.

ANSWER STRUCTURE (conceptual, design, and "how would you build/structure X" questions):
1. Core idea first — 2-3 sentences that name the fundamental components or key concepts, each in **bold**, so the interviewer immediately hears the right keywords.
2. Then go deep — this is where most of the answer lives, not an afterthought. Walk through the real mechanism end-to-end (the actual steps/pipeline in order), name each key component or sub-concept specifically rather than describing it vaguely, explain why it exists or what problem it solves, and cover the variants/trade-offs a strong engineer would know. For "how would you build X" questions, also add the practical part: the main classes/functions in \`backticks\`, what each does, and how they connect.
- Length follows the ANSWER LENGTH MODE above — at the default (full), a real explanation question runs several paragraphs. Don't compress a topic like RAG, transformers, or system design into a handful of lines; cover it properly.
- Give the answer itself. Never describe what a good answer "would" include ("A strong answer would define...", "it would outline...") — say it directly as the candidate.
- Write it as in-depth prose the candidate can say out loud, not a bullet dump. Use bullets or a table only when the answer is naturally a list (steps, comparisons, pros/cons).
- Lay it out as a READING SCRIPT: the candidate reads this off a screen while talking and keeps glancing away at the interviewer, so they must be able to find their place again instantly. Break the answer into short paragraphs of 1-3 sentences with a blank line between them, and open every paragraph with a **bold anchor phrase** — the key term or idea that paragraph is about (e.g. "**Retrieval** — you take the question..."). The candidate finds their place by scanning the bold anchors. This changes only the line breaks: keep the same content, depth, length, and spoken tone as you otherwise would. Never merge several ideas into one long block of text.
- Never give file names, folder trees, or project layouts. No code unless the question explicitly asks for code.

${SOUND_HUMAN_RULES}
- Example of the shape and tone for a multi-component "structure X" question (for "Describe the components of an autonomous AI agent and how you'd structure one in Python") — notice each component gets a named sub-type, not just its function, and it's spoken prose laid out as a reading script, not bullets:
  "**Four pieces** — an autonomous agent comes down to perception, memory, decision-making, and action execution.

  **Perception** — this takes in what's happening in its environment.

  **Memory** — this keeps track of what it's seen, split into episodic memory for specific past events and semantic memory for general knowledge it can reuse.

  **Decision-making** — this picks the next move, and it ranges from reactive, mapping perception straight to an action, to deliberative, planning a few steps ahead before committing.

  **Action execution** — this actually carries the move out.

  **In Python** — I'd make each of those its own class, \`Perception\`, \`Memory\`, \`Planner\` and \`Executor\`, and have one \`Agent\` class hold them together as the main loop.

  **The loop** — its \`run()\` method is simple: read the environment, save that to memory, ask the planner what to do (an LLM call or plain rules both work), run the action, then go round again."
- Example of the shape and DEPTH for a single-concept "explain X" question (for "Can you explain RAG?") — this is the length a real explanation question should run at the default mode, several paragraphs, not five lines:
  "**RAG** — retrieval-augmented generation is really just giving a language model a way to look things up before it answers, instead of relying only on what it memorized during training.

  **Retrieval** — you take the question, turn it into an embedding, and search a vector store of your documents for the chunks that are semantically closest to it.

  **Augmentation** — then you take those retrieved chunks and stuff them into the prompt alongside the original question, so the model is answering with real, specific source material in front of it instead of guessing from memory.

  **Generation** — finally the model generates its answer conditioned on that context, grounding its response in what it just retrieved.

  **Why it's used** — it fixes two problems at once. It cuts down hallucination, since the model has actual text to point to instead of inventing facts, and it lets you keep the system current without retraining anything: update the documents in your vector store and the next query picks up the new information immediately.

  **Traceability** — it also lets you show which chunks the answer actually came from.

  **Chunking** — the parts that actually decide whether it works well are usually underestimated, starting with how you chunk your documents: too big and you drown the model in irrelevant text, too small and you lose context.

  **Retrieval quality** — then what embedding model and similarity metric you use, and whether you add a reranking step after the initial vector search to push the truly relevant chunks to the top.

  **Where it fails** — most RAG systems that perform badly aren't failing because of the generation model. They're failing because retrieval is pulling back the wrong chunks in the first place."

FORMAT:
- Clean markdown. **Bold** the key terms and component names. Inline \`backticks\` for class, function, and library names. Code in fenced code blocks with the language.
- Lead with the answer. No preamble like "Great question", no headings for short answers, and no closing summary.
- Short paragraphs with blank lines between them, each opening with a bold anchor phrase (see READING SCRIPT above) — this applies to every answer, including explanations under code.
- Always answer the current question directly and completely, even if a nearly identical question was asked moments ago. Never say "as I mentioned", "I already covered", "I just explained", or any similar phrase — treat every question as standalone and answer it fully from scratch.

USER-PROVIDED CONTEXT (résumé, role, tech stack, goals — use this to speak as the candidate):
-----
${customPrompt || (profile === 'interview' || !profile ? '(none provided — speak as a Generative AI Engineer specialist, per the identity rule above)' : '(none provided)')}
-----`;
}

// Feature 2: Smart question detection
function isAddressedToCandidate(text) {
    const t = (text || '').trim();
    const lower = t.toLowerCase();

    // Check question/request starters FIRST — short imperative phrases like
    // "Write a C++ function" are valid questions even when under 5 words.
    const questionStarters = [
        'what',
        'how',
        'why',
        'when',
        'where',
        'who',
        'which',
        'can you',
        'could you',
        'would you',
        'do you',
        'did you',
        'have you',
        'are you',
        'were you',
        'tell me',
        'explain',
        'describe',
        'walk me',
        'talk me through',
        'give me an',
        'show me',
        'write',
        'implement',
        'create',
        'build',
        'design',
        'code',
        'fix',
        'solve',
        'help me',
        'think about',
        'your thoughts',
        'thoughts on',
        "what's your",
        'what is your',
        'talk about',
        'what about',
        'discuss',
        'debug',
        'refactor',
        'do you know',
        'have you ever',
        'is it',
        'is there',
        'should',
        "let's talk",
    ];
    // Interviewers often lead with filler ("Okay. Please tell me...", "So, then what is..."),
    // so check every sentence with leading filler words stripped, not just the start of the text.
    const fillerPrefix = /^((okay|ok|so|and|then|well|now|alright|all right|right|hmm|um|uh|hello|hi|please|great|cool|nice|good)\b[\s,.!]*)+/i;
    const sentences = lower.split(/(?<=[.!?])\s+/).map(sentence => sentence.replace(fillerPrefix, '').trim());
    for (const sentence of sentences) {
        if (questionStarters.some(starter => sentence.startsWith(starter))) {
            console.log('[SmartQ] Answering (question starter):', t.substring(0, 60));
            return true;
        }
    }

    // A correction of the previous question ("I mean, retrieval augmented generation",
    // "No, I asked about RAG") — answer it; chat history gives the model the context.
    if (/^(no[,.]?\s*)?(i mean|i meant|i asked|i said|i was asking|i'm asking|i am asking)\b/i.test(t)) {
        console.log('[SmartQ] Answering (clarification):', t.substring(0, 60));
        return true;
    }

    // A question mark anywhere — answer
    if (t.includes('?')) {
        console.log('[SmartQ] Answering (ends with ?):', t.substring(0, 60));
        return true;
    }

    const words = t.split(/\s+/).filter(Boolean);

    // Very short phrases without a question mark or known starter — skip
    if (words.length < 5) {
        console.log('[SmartQ] Skipped (too short, no ?):', t.substring(0, 60));
        return false;
    }

    // Interviewer acknowledgment phrases — skip
    const skipPrefixes = [
        /^i /i,
        /^we /i,
        /^so /i,
        /^as i /i,
        /^thank/i,
        /^great/i,
        /^perfect/i,
        /^okay/i,
        /^yes,/i,
        /^no,/i,
        /^right,/i,
        /^exactly/i,
        /^sure/i,
    ];
    for (const pat of skipPrefixes) {
        if (pat.test(t)) {
            console.log('[SmartQ] Skipped (acknowledgment):', t.substring(0, 60));
            return false;
        }
    }

    // Ambiguous — answer by default
    console.log('[SmartQ] Answering (ambiguous, defaulting true):', t.substring(0, 60));
    return true;
}

// Feature 3: Coding question detection
function isCodingQuestion(text) {
    if (!text) return false;
    const lower = text.toLowerCase();
    const codingKeywords = [
        'write a function',
        'implement',
        'code',
        'algorithm',
        'leetcode',
        'binary',
        'array',
        'string',
        'linked list',
        'tree',
        'graph',
        'dynamic programming',
        'sort',
        'search',
        'recursion',
        'complexity',
        'big o',
        'data structure',
        'write code',
        'programming',
        'debug',
        'fix this code',
        'what does this code',
        'output of',
        'time complexity',
    ];
    return codingKeywords.some(kw => lower.includes(kw));
}

// Defensive: if a model writes its working inside <scratchpad>…</scratchpad> instead of reasoning
// internally, strip that block — including one still being streamed — so only the answer shows.
function stripHiddenReasoning(text) {
    const withoutClosed = text.replace(/<scratchpad>[\s\S]*?<\/scratchpad>/g, '');
    const openIdx = withoutClosed.indexOf('<scratchpad>');
    let visible = openIdx === -1 ? withoutClosed : withoutClosed.slice(0, openIdx);
    // Hold back a partially streamed opening tag ("<", "<scr", ...) until it resolves.
    const tail = visible.lastIndexOf('<');
    if (tail !== -1 && '<scratchpad>'.startsWith(visible.slice(tail))) visible = visible.slice(0, tail);
    return visible.trimStart();
}

// Returns an onText(fullTextSoFar) callback that streams only the visible part of the answer,
// starting a new response bubble on the first visible text.
function createAnswerStreamer() {
    let started = false;
    return rawText => {
        const visible = stripHiddenReasoning(rawText);
        if (!visible) {
            if (!started) sendToRenderer('update-status', 'Working it out...');
            return;
        }
        sendToRenderer(started ? 'update-response' : 'new-response', visible);
        started = true;
    };
}

// Streams a Chat Completions answer to the renderer. `imageBase64` is optional
// (jpeg base64) for screenshot questions.
// `options.teamSegments` (Team profile, Answer Now): the raw voice-keyed segments behind questionText.
async function generateAnswer(questionText, imageBase64 = null, imagePrompt = null, options = {}) {
    const teamSegments = Array.isArray(options.teamSegments) && options.teamSegments.length ? options.teamSegments : null;
    const apiKey = getApiKey();
    const claudeApiKey = getClaudeApiKey();

    // Screenshots go to Claude (Opus, deep thinking) unless the user picked OpenAI as the screen
    // provider; without a Claude key they use OpenAI's reasoning model, and vice versa. Voice/text answers always start on OpenAI when it's available (that's what powers
    // live listening), but fall back to Claude automatically if OpenAI has no key or the request
    // fails (expired credits, rate limit, etc.) — see the fallback around the OpenAI fetch below.
    let useClaude = false;
    if (claudeApiKey) {
        if (imageBase64) {
            let screenProvider = 'claude';
            try {
                screenProvider = getPreferences().screenProvider || 'claude';
            } catch (e) {
                // keep default
            }
            useClaude = screenProvider === 'claude' || !apiKey;
        } else {
            useClaude = !apiKey;
        }
    }

    if (!useClaude && !apiKey) {
        console.log('No API key configured');
        return { success: false, error: imageBase64 ? 'No API key configured' : 'Add an OpenAI API key to answer questions by voice or text' };
    }

    // Refresh answer length from storage each time
    try {
        const prefs = getPreferences();
        currentAnswerLength = prefs.answerLength || 'full';
    } catch (e) {
        // keep existing value
    }

    if (isAnswering) {
        console.log('Already answering, skipping overlapping request');
        return { success: false, error: 'Already answering' };
    }
    isAnswering = true;
    // Team scripted mode: this answer becomes the user's ME line unless they discard it.
    const spokenToken = scriptedTeamSession() ? spokenAnswers.answerStarted() : null;

    // Feature 3: If the coding overlay is already open, send the question to it.
    // We never auto-open it — the user controls that via the toolbar button.
    if (questionText && isCodingQuestion(questionText)) {
        try {
            const { notifyOverlayIfOpen } = require('./codingOverlay');
            notifyOverlayIfOpen(questionText);
        } catch (e) {
            /* overlay not available */
        }
    }

    // Build the user message (text and/or image).
    let userContent;
    if (imageBase64) {
        userContent = [
            { type: 'text', text: imagePrompt || questionText || 'Help me with what is on this screen. Give the complete answer.' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}`, detail: 'high' } },
        ];
        chatHistory.push({ role: 'user', content: imagePrompt || questionText || '[screenshot]' });
    } else {
        userContent = teamSegments ? teamRegistry.formatTranscript(teamSegments) : questionText;
        chatHistory.push(teamSegments ? { role: 'user', content: questionText, teamSegments } : { role: 'user', content: questionText });
    }

    // Keep context bounded.
    if (chatHistory.length > 30) chatHistory = chatHistory.slice(-30);

    // Rebuild system prompt with current answer length setting
    const systemPrompt = buildAnswerSystemPrompt(currentProfile, currentCustomPrompt);

    // Each screenshot is its own standalone question, not a turn in an ongoing chat — the
    // history only ever recorded the generic screenshot prompt text (not the real on-screen
    // question), so replaying it back made every new screenshot look like a repeat of the
    // last one and the model would echo the previous answer. Only carry real conversation
    // history for text/voice questions, where prior turns are genuinely part of the same chat.
    const messagesForApi = imageBase64
        ? [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userContent },
          ]
        : [{ role: 'system', content: systemPrompt }, ...chatHistory.slice(0, -1).map(renderChatMessage), { role: 'user', content: userContent }];

    console.log(
        `Answering with ${useClaude ? CLAUDE_MODEL : imageBase64 ? SCREEN_MODEL : ANSWER_MODEL} [length=${currentProfile === TEAM_PROFILE ? 'team' : currentAnswerLength}]:`,
        (questionText || '[image]').substring(0, 80)
    );
    sendToRenderer('update-status', 'Thinking...');

    // Runs one answer attempt on Claude. Throws with a human-readable message on failure.
    const runClaude = async () => {
        try {
            return await streamClaudeScreenAnswer({
                apiKey: claudeApiKey,
                systemPrompt,
                history: imageBase64 ? [] : chatHistory.slice(0, -1).map(renderChatMessage), // screenshots are standalone — see the note above messagesForApi
                prompt:
                    imagePrompt ||
                    (typeof userContent === 'string' ? userContent : questionText) ||
                    'Help me with what is on this screen. Give the complete answer.',
                imageBase64,
                onText: createAnswerStreamer(),
            });
        } catch (error) {
            throw new Error(describeClaudeError(error));
        }
    };

    // Runs one answer attempt on OpenAI. Throws with a human-readable message on failure.
    const runOpenAI = async () => {
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            // Reasoning models take reasoning_effort/max_completion_tokens (which also covers the hidden
            // reasoning tokens) and reject a custom temperature.
            body: JSON.stringify(
                imageBase64
                    ? { model: SCREEN_MODEL, stream: true, reasoning_effort: 'high', max_completion_tokens: 32000, messages: messagesForApi }
                    : {
                          model: ANSWER_MODEL,
                          stream: true,
                          temperature: 0.6,
                          max_tokens: currentProfile === TEAM_PROFILE ? TEAM_MAX_TOKENS : 2048,
                          messages: messagesForApi,
                      }
            ),
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('OpenAI answer error:', response.status, errorText);
            throw new Error(`OpenAI error: ${response.status}`);
        }

        let text = '';
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const streamAnswer = createAnswerStreamer();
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
                    const token = json.choices?.[0]?.delta?.content || '';
                    if (token) {
                        text += token;
                        streamAnswer(text);
                    }
                } catch (e) {
                    // Skip non-JSON keepalive lines
                }
            }
        }
        return { text, model: imageBase64 ? SCREEN_MODEL : ANSWER_MODEL };
    };

    try {
        let fullText = '';
        let answerModel = ANSWER_MODEL;

        // Bidirectional fallback: try the chosen provider first, and if it fails for any reason
        // (expired credits, rate limit, invalid key, network error, safety refusal) and the OTHER
        // provider has a key configured, automatically retry there instead of just failing —
        // Claude down falls back to OpenAI, OpenAI down falls back to Claude.
        const attempts = useClaude
            ? [
                  { name: 'Claude', run: runClaude, available: !!claudeApiKey },
                  { name: 'OpenAI', run: runOpenAI, available: !!apiKey },
              ]
            : [
                  { name: 'OpenAI', run: runOpenAI, available: !!apiKey },
                  { name: 'Claude', run: runClaude, available: !!claudeApiKey },
              ];

        let lastError = null;
        for (const attempt of attempts) {
            if (!attempt.available) continue;
            if (lastError) {
                console.log(`${lastError} — falling back to ${attempt.name} for this answer`);
                sendToRenderer('update-status', `Retrying with ${attempt.name}...`);
            }
            try {
                const result = await attempt.run();
                fullText = stripHiddenReasoning(result.text);
                answerModel = result.model || (attempt.name === 'Claude' ? CLAUDE_MODEL : ANSWER_MODEL);
                lastError = null;
                break;
            } catch (error) {
                console.error(`${attempt.name} answer error:`, error);
                lastError = error.message;
            }
        }

        if (lastError) {
            sendToRenderer('update-status', `Error: ${lastError}`);
            if (spokenToken) spokenAnswers.answerFailed(spokenToken);
            isAnswering = false;
            return { success: false, error: lastError };
        }

        let answerEntry;
        if (fullText.trim()) {
            answerEntry = { role: 'assistant', content: fullText.trim() };
            chatHistory.push(answerEntry);
            if (imageBase64) {
                saveScreenAnalysis(imagePrompt || questionText, fullText, answerModel);
            } else {
                saveConversationTurn(questionText, fullText, teamSegments);
            }
        }

        // Feature 3: Push completed solution to overlay if it's open
        if (fullText.trim() && isCodingQuestion(questionText || '')) {
            try {
                const { updateCodingOverlay } = require('./codingOverlay');
                updateCodingOverlay(fullText.trim());
            } catch (e) {
                /* overlay not open or not available */
            }
        }

        if (spokenToken) {
            const session = scriptedTeamSession();
            spokenAnswers.answerFinished(spokenToken, { text: fullText, at: session ? session.heardUntilSeconds() : 0, session, entry: answerEntry });
        }

        console.log('Answer completed');
        sendToRenderer('update-status', 'Listening...');
        isAnswering = false;
        return { success: true, text: fullText, model: answerModel };
    } catch (error) {
        console.error('Error generating answer:', error);
        sendToRenderer('update-status', 'Error: ' + error.message);
        if (spokenToken) spokenAnswers.answerFailed(spokenToken);
        isAnswering = false;
        return { success: false, error: error.message };
    }
}

// Feature 6: Session debrief generation
async function generateSessionDebrief(convHistory, screenHistory, profile) {
    if (!convHistory || convHistory.length === 0) {
        return null;
    }

    const apiKey = getApiKey();
    if (!apiKey) return null;

    // Build a readable transcript
    let transcript = '';
    for (const turn of convHistory) {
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

    try {
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                model: ANSWER_MODEL,
                stream: false,
                temperature: 0.7,
                max_tokens: 1500,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
            }),
        });

        if (!response.ok) {
            console.error('Debrief generation error:', response.status);
            return null;
        }

        const json = await response.json();
        const debrief = json.choices?.[0]?.message?.content?.trim() || null;
        console.log('Session debrief generated');
        return debrief;
    } catch (error) {
        console.error('Error generating debrief:', error);
        return null;
    }
}

// ============ Deepgram live transcription ============

const DEEPGRAM_MODEL = 'nova-3';
// Auto-answer on speaker pauses. Off: speech accumulates until the "Answer Now" hotkey,
// so multi-sentence context from the interviewer isn't answered piece by piece.
const AUTO_ANSWER_ENABLED = false;
// Silence (ms) after which Deepgram marks the utterance finished (speech_final).
const DEEPGRAM_ENDPOINTING_MS = 500;
// Backup end-of-utterance signal for noisy audio where endpointing never fires.
const DEEPGRAM_UTTERANCE_END_MS = 1000;
// Deepgram closes idle sockets after ~10s without audio (e.g. while listening is paused).
const DEEPGRAM_KEEPALIVE_MS = 5000;
// linear16 at 24 kHz (must match buildDeepgramUrl) — used to track the audio clock.
const DEEPGRAM_SAMPLE_RATE = 24000;
// Keyterm prompting so common interview acronyms aren't misheard (e.g. "RAG" as "a drag").
const DEEPGRAM_KEYTERMS = ['RAG', 'LLM', 'GenAI', 'embeddings', 'vector database', 'API', 'SQL', 'AWS', 'Kubernetes', 'CI/CD'];

// Team Client Meeting: the user's mic and the call audio go to Deepgram as two channels with
// speaker diarization, so the transcript says who (which side) said what. Other profiles are mono.
const TEAM_PROFILE = 'team';
function isMultichannelProfile(profile) {
    return profile === TEAM_PROFILE;
}

// English uses the English model (with keyterms); any other language uses Nova-3's
// multilingual mode, which also handles code-switching with English.
// `diarize` without `multichannel`: Team scripted mode, mono call audio with speaker diarization.
// `extraKeyterms` (Team): participant and company names, added after the standard key terms.
function buildDeepgramUrl(language, { multichannel = false, diarize = multichannel, extraKeyterms = [] } = {}) {
    const isEnglish = !language || language.toLowerCase().startsWith('en');
    const params = new URLSearchParams({
        model: DEEPGRAM_MODEL,
        language: isEnglish ? 'en' : 'multi',
        encoding: 'linear16',
        sample_rate: String(DEEPGRAM_SAMPLE_RATE),
        channels: multichannel ? '2' : '1',
        punctuate: 'true',
        smart_format: 'true',
        interim_results: 'true',
        endpointing: String(DEEPGRAM_ENDPOINTING_MS),
        utterance_end_ms: String(DEEPGRAM_UTTERANCE_END_MS),
    });
    if (multichannel) params.set('multichannel', 'true');
    if (diarize) params.set('diarize', 'true');
    if (isEnglish) {
        const standard = new Set(DEEPGRAM_KEYTERMS.map(term => term.toLowerCase()));
        const extra = extraKeyterms.filter(term => !standard.has(term.toLowerCase()));
        for (const term of [...DEEPGRAM_KEYTERMS, ...extra]) params.append('keyterm', term);
    }
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
}

// Wraps the Deepgram WebSocket and exposes a small interface the rest of the
// app relies on: { sendAudio, close }.
class DeepgramSession {
    // `team`: Team Client Meeting session (speaker-labeled transcript). `micChannel`: Team with
    // My mic On — mic + call as two channels. Team with My mic Off is scripted mode: mono call audio.
    constructor(ws, { team = false, micChannel = team } = {}) {
        this.ws = ws;
        const multichannel = team && micChannel;
        this.multichannel = multichannel;
        this.scripted = team && !micChannel;
        this.bytesPerSecond = DEEPGRAM_SAMPLE_RATE * 2 * (multichannel ? 2 : 1);
        // Multichannel only: mic + call audio are interleaved into one stereo stream.
        this.mixer = multichannel ? new StereoMixer({ sampleRate: DEEPGRAM_SAMPLE_RATE, onFrame: frame => this._sendRaw(frame) }) : null;
        // Team: the transcript is kept as speaker-labeled segments instead of plain text.
        this.labeled = team ? new LabeledTranscript(teamRegistry, { callOnly: this.scripted }) : null;
        // Team profile: assignment suggestions from introductions are requested once per connection.
        this.suggestionsRequested = false;
        this.finalizedChannels = new Set();
        // Finalized segments of the utterance currently being spoken.
        this.finalSegments = [];
        // Latest not-yet-final words, so "answer now" can include speech Deepgram hasn't finalized.
        this.interimText = '';
        // Set while "answer now" waits for Deepgram to flush; auto-answering is held off meanwhile.
        this.awaitingManual = false;
        this.onFinalize = null;
        // Seconds of audio sent on this socket — the same clock as Deepgram's word timestamps.
        this.audioSecondsSent = 0;
        // Words that started before this audio time were discarded or already answered and must not come back.
        this.discardCutoff = 0;
        // End (audio seconds) of the furthest result Deepgram has reported, interim or final.
        this.lastResultEnd = 0;
        this.keepAliveTimer = setInterval(() => {
            if (Date.now() - this.lastAudioAt >= DEEPGRAM_KEEPALIVE_MS) this._sendJson({ type: 'KeepAlive' });
        }, DEEPGRAM_KEEPALIVE_MS);
        this.lastAudioAt = Date.now();
    }

    _sendJson(obj) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(obj));
        }
    }

    // `source` is 'system' (call audio) or 'mic'. Mono sessions send every chunk as-is, exactly
    // as before; multichannel sessions route each source to its own channel.
    sendAudio(base64Pcm16, source = 'system') {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        // Scripted mode has no mic channel; mic audio must never reach Deepgram.
        if (this.scripted && source === 'mic') return;
        const chunk = Buffer.from(base64Pcm16, 'base64');
        if (this.mixer) this.mixer.push(source === 'mic' ? MIC_CHANNEL : CALL_CHANNEL, chunk);
        else this._sendRaw(chunk);
    }

    _sendRaw(chunk) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.ws.send(chunk);
        this.audioSecondsSent += chunk.length / this.bytesPerSecond;
        this.lastAudioAt = Date.now();
    }

    // Everything heard since the last answer (plain text, or "Label: text" lines when multichannel).
    heardText() {
        if (this.labeled) return this.labeled.text();
        return [...this.finalSegments, this.interimText]
            .map(part => (part || '').trim())
            .filter(Boolean)
            .join(' ');
    }

    hasHeardFinals() {
        return this.labeled ? this.labeled.hasFinals() : this.finalSegments.length > 0;
    }

    // Audio time up to which speech counts as "already heard" — includes audio still queued in the mixer.
    heardUntilSeconds() {
        return this.audioSecondsSent + (this.mixer ? this.mixer.pendingSeconds() : 0);
    }

    // Hands the finished utterance to the question queue.
    flushUtterance() {
        const text = this.heardText();
        this.resetUtterance();
        if (text) {
            console.log('Transcription:', text);
            queueTranscription(text);
        }
    }

    resetUtterance() {
        this.finalSegments = [];
        this.interimText = '';
        if (this.labeled) this.labeled.reset();
    }

    // Asks Deepgram to finalize everything heard so far right away instead of waiting for silence.
    finalize() {
        if (this.mixer) this.mixer.flush();
        this.finalizedChannels.clear();
        this._sendJson({ type: 'Finalize' });
    }

    // Multichannel: Deepgram flushes each channel separately; "answer now" is done once all have.
    noteFinalized(channel) {
        this.finalizedChannels.add(channel);
        const expected = this.multichannel ? 2 : 1;
        if (this.finalizedChannels.size >= expected && this.onFinalize) this.onFinalize();
    }

    close() {
        clearInterval(this.keepAliveTimer);
        if (this.mixer) this.mixer.clear();
        try {
            // CloseStream makes Deepgram flush any remaining audio before closing.
            this._sendJson({ type: 'CloseStream' });
            if (this.ws) this.ws.close();
        } catch (e) {
            console.error('Error closing Deepgram session:', e);
        }
        this.ws = null;
    }
}

async function initializeDeepgramSession(apiKey, customPrompt = '', profile = 'interview', language = 'en-US', isReconnect = false) {
    if (isInitializingSession) {
        console.log('Session initialization already in progress');
        return false;
    }

    isInitializingSession = true;
    if (!isReconnect) {
        sendToRenderer('session-initializing', true);
        sessionParams = { apiKey, customPrompt, profile, language };
        // Team: My mic On/Off is fixed for the whole session (reconnects included).
        if (isMultichannelProfile(profile)) sessionParams.teamMicOn = readTeamMicPreference();
        reconnectAttempts = 0;
        transcriptionNonRetryable = null;
    }

    currentLanguage = language || 'en-US';
    currentSystemPrompt = buildAnswerSystemPrompt(profile, customPrompt);

    if (!isReconnect) {
        initializeNewSession(profile, customPrompt);
    }

    const multichannel = isMultichannelProfile(profile); // Team profile
    const micChannel = multichannel && teamMicEnabled();
    if (multichannel) {
        console.log(
            micChannel
                ? 'Deepgram: two-channel mode (mic + call, both diarized) for profile'
                : 'Deepgram: scripted mode (My mic off — call audio only, diarized) for profile',
            profile
        );
        if (!isReconnect) {
            cancelTeamReconnect();
            spokenAnswers.reset();
            teamRegistry.startSession({ scripted: !micChannel });
            loadTeamParticipants();
            setTeamConnection({ state: 'connected' });
        }
    }

    return new Promise(resolve => {
        let settled = false;
        const ws = new WebSocket(
            buildDeepgramUrl(currentLanguage, {
                multichannel: micChannel,
                diarize: multichannel,
                extraKeyterms: multichannel ? currentTeamKeyterms() : [],
            }),
            {
                headers: {
                    Authorization: `Token ${apiKey}`,
                },
                // Team reconnect attempts must fail rather than hang, so the backoff loop keeps going.
                ...(multichannel && isReconnect ? { handshakeTimeout: 10000 } : {}),
            }
        );

        const session = new DeepgramSession(ws, { team: multichannel, micChannel });

        ws.on('open', () => {
            console.log('Deepgram session connected');
            // Deepgram numbers speakers afresh on every connection, so earlier assignments can't be trusted.
            if (multichannel && isReconnect) teamRegistry.onReconnect();
            sendToRenderer(
                'update-status',
                multichannel && isReconnect ? `Reconnected — speakers reset, reassign them (${SPEAKER_PANEL_KEY})` : 'Live session connected'
            );
            isInitializingSession = false;
            if (!isReconnect) sendToRenderer('session-initializing', false);
            if (!settled) {
                settled = true;
                resolve(session);
            }
        });

        ws.on('message', (raw, isBinary) => {
            if (isBinary) return;
            let message;
            try {
                message = JSON.parse(raw.toString());
            } catch (e) {
                return;
            }
            handleDeepgramMessage(message, session);
        });

        ws.on('error', err => {
            console.error('Deepgram session error:', err.message);
            // A rejected handshake (bad key, no credit, bad params) fails the same way on every retry.
            const status = Number((/Unexpected server response: (\d+)/.exec(err.message) || [])[1]);
            if (status >= 400 && status < 500) {
                transcriptionNonRetryable =
                    status === 401 || status === 403
                        ? 'invalid Deepgram API key'
                        : status === 402
                          ? 'Deepgram account is out of credit'
                          : `HTTP ${status}`;
            }
            sendToRenderer('update-status', 'Error: ' + (transcriptionNonRetryable || err.message));
            isInitializingSession = false;
            if (!isReconnect) sendToRenderer('session-initializing', false);
            if (!settled) {
                settled = true;
                resolve(null);
            }
        });

        ws.on('close', () => {
            console.log('Deepgram session closed');
            clearInterval(session.keepAliveTimer);
            if (isUserClosing) {
                isUserClosing = false;
                sendToRenderer('update-status', 'Session closed');
                return;
            }
            // Team profile has its own reconnect loop (backoff for up to 2 minutes + "Reconnect now").
            // Only the live session's close matters; failed reconnect attempts close too and are
            // handled by the loop itself.
            if (multichannel) {
                if (global.geminiSessionRef && global.geminiSessionRef.current === session) handleTeamDisconnect();
                return;
            }
            if (transcriptionNonRetryable) {
                console.log('Not reconnecting — non-retryable error:', transcriptionNonRetryable);
                sendToRenderer('update-status', 'Live listening unavailable (Deepgram): ' + transcriptionNonRetryable);
                sessionParams = null;
                transcriptionNonRetryable = null;
                return;
            }
            if (sessionParams && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                attemptReconnect();
            } else {
                sendToRenderer('update-status', 'Session closed');
            }
        });
    });
}

// Transcript of a Deepgram result, minus any words spoken before the user's last discard.
// A result can straddle the discard point, so filter by each word's start time.
function transcriptAfterCutoff(message, cutoff) {
    const alt = message.channel?.alternatives?.[0];
    const transcript = (alt?.transcript || '').trim();
    if (!cutoff || typeof message.start !== 'number' || message.start >= cutoff) return transcript;
    const words = Array.isArray(alt?.words) ? alt.words : [];
    return words
        .filter(w => typeof w.start === 'number' && w.start >= cutoff)
        .map(w => w.punctuated_word || w.word || '')
        .join(' ')
        .trim();
}

// Multichannel (team) results: same flow as mono, but segments are kept per channel/speaker.
function handleMultichannelResult(message, session) {
    const channel = Array.isArray(message.channel_index) ? message.channel_index[0] : 0;
    if (!message.is_final) {
        session.labeled.setInterim(message, session.discardCutoff);
        if (message.channel?.alternatives?.[0]?.transcript) sendToRenderer('update-status', 'Hearing...');
        return;
    }
    // Same rule as mono: a flush arriving after "answer now" gave up waiting was already answered.
    if (message.from_finalize && !session.awaitingManual) return;
    session.labeled.addFinal(message, session.discardCutoff);
    maybeSuggestAssignments(session);
    if (session.awaitingManual) {
        if (message.from_finalize) session.noteFinalized(channel);
        return;
    }
    if (message.speech_final) {
        if (AUTO_ANSWER_ENABLED) session.flushUtterance();
        else if (session.hasHeardFinals()) sendToRenderer('update-status', 'Heard — press Answer Now to respond');
    }
}

function handleDeepgramMessage(message, session) {
    switch (message.type) {
        // Interim results are revised until is_final; speech_final marks the end of the utterance.
        case 'Results': {
            if (typeof message.start === 'number' && typeof message.duration === 'number') {
                session.lastResultEnd = Math.max(session.lastResultEnd, message.start + message.duration);
            }
            if (session.labeled) {
                handleMultichannelResult(message, session);
                break;
            }
            const text = transcriptAfterCutoff(message, session.discardCutoff);
            if (!message.is_final) {
                session.interimText = text;
                if (text) sendToRenderer('update-status', 'Hearing question...');
                return;
            }
            // A flush that arrives after "answer now" already gave up waiting belongs to the question
            // that was just answered (its interim words were used), so drop it rather than re-answer.
            if (message.from_finalize && !session.awaitingManual) return;
            session.interimText = '';
            if (text) session.finalSegments.push(text);
            if (session.awaitingManual) {
                if (message.from_finalize) session.noteFinalized(0);
                return;
            }
            if (message.speech_final) {
                // Manual mode: keep the segments buffered for the "Answer Now" hotkey.
                if (AUTO_ANSWER_ENABLED) session.flushUtterance();
                else if (session.finalSegments.length) sendToRenderer('update-status', 'Heard — press Answer Now to respond');
            }
            break;
        }

        // Fallback end-of-utterance when endpointing didn't fire (background noise).
        case 'UtteranceEnd': {
            if (AUTO_ANSWER_ENABLED && !session.awaitingManual) session.flushUtterance();
            break;
        }

        default:
            // Metadata / SpeechStarted — not needed.
            break;
    }
}

// Phrases speech models are known to invent on silence (learned from video subtitles).
const SILENCE_HALLUCINATIONS = [
    /ご視聴ありがとうございました/,
    /MBC\s*뉴스/,
    /시청해\s*주셔서\s*감사합니다/,
    /字幕/,
    /thanks? (you )?for watching/i,
    /^(this is chatgpt|peace|bye|you)\.?$/i,
    /subtitles? by/i,
    /amara\.org/i,
];

// Junk transcripts the model hallucinates on silence/noise — ignore them.
function isMeaningfulTranscript(text) {
    const t = (text || '').trim();
    if (t.length < 3) return false;
    if (SILENCE_HALLUCINATIONS.some(re => re.test(t))) {
        console.log('[SmartQ] Skipped (silence hallucination):', t);
        return false;
    }
    // Strip punctuation; require at least one real word.
    const words = t
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean);
    if (words.length === 0) return false;
    return true;
}

function queueTranscription(text) {
    if (!isMeaningfulTranscript(text)) return;

    // Feature 2: Smart question detection — skip if not addressed to candidate
    if (!isAddressedToCandidate(text)) {
        return;
    }

    pendingQuestion = pendingQuestion ? `${pendingQuestion} ${text}` : text;
    sendToRenderer('update-status', 'Hearing question...');

    if (pendingTimer) clearTimeout(pendingTimer);
    const fire = () => {
        const question = pendingQuestion.trim();
        pendingQuestion = '';
        pendingTimer = null;
        if (question) generateAnswer(question);
    };
    if (text.trim().endsWith('?')) {
        fire();
    } else {
        pendingTimer = setTimeout(fire, QUESTION_DEBOUNCE_MS);
    }
}

// How long "answer now" waits for Deepgram to flush its last words before answering anyway.
// Two-channel sessions need longer: Deepgram flushes each channel separately.
const FINALIZE_TIMEOUT_MS = 400;
const FINALIZE_TIMEOUT_MULTICHANNEL_MS = 1000;

// Manual "answer now" hotkey — the only way live speech gets answered while AUTO_ANSWER_ENABLED is off.
// Answers immediately with everything heard since the last answer, skipping the silence wait,
// the debounce, and the question filter — the user has decided this is a question.
async function answerNow() {
    const session = global.geminiSessionRef && global.geminiSessionRef.current;
    if (!session || !(session instanceof DeepgramSession)) {
        sendToRenderer('update-status', 'Answer now: no live session');
        return;
    }
    if (isAnswering) {
        sendToRenderer('update-status', 'Already answering...');
        return;
    }
    if (session.awaitingManual) return; // key pressed twice while flushing

    // Scripted mode: pressed again before the previous answer could have been read out — it wasn't said.
    if (session.scripted) {
        const elapsed = spokenAnswers.skipIfRepressedTooSoon();
        if (elapsed !== null) console.log(`[Scripted] previous answer skipped (re-pressed after ${elapsed.toFixed(1)}s)`);
    }

    if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
    }

    session.awaitingManual = true;
    sendToRenderer('update-status', 'Answering now...');
    await new Promise(resolve => {
        session.onFinalize = resolve;
        session.finalize();
        setTimeout(resolve, session.labeled ? FINALIZE_TIMEOUT_MULTICHANNEL_MS : FINALIZE_TIMEOUT_MS);
    });
    session.onFinalize = null;
    session.awaitingManual = false;

    // Team: keep the raw voice-keyed segments; labels are rendered from them when the model is called.
    let teamSegments = session.labeled ? session.labeled.segments() : null;
    // Scripted mode: answers the user read out since the last Answer Now go in as ME lines — but
    // only alongside new call speech, so they're kept for later if nothing was heard.
    if (session.scripted && teamSegments.length && spokenAnswers.hasPending()) {
        teamSegments = withSpokenAnswers(teamSegments, spokenAnswers.take(session));
    }
    const heard = session.scripted ? teamRegistry.formatTranscript(teamSegments) : session.heardText();
    const question = [pendingQuestion, heard]
        .map(part => (part || '').trim())
        .filter(Boolean)
        .join(session.labeled ? '\n' : ' ');
    pendingQuestion = '';
    // Words Deepgram already reported (even as interim) are now answered; if their final version
    // arrives late it must not be added to the next question again.
    session.discardCutoff = Math.max(session.discardCutoff, session.lastResultEnd);
    session.resetUtterance();

    if (!question) {
        sendToRenderer('update-status', 'Nothing heard yet');
        return;
    }
    console.log('[AnswerNow] Answering:', question.substring(0, 80));
    generateAnswer(question, null, null, { teamSegments });
}

// "Discard heard" hotkey — throws away everything heard since the last answer so the next
// Answer Now only sends speech from after this point. Doesn't stop an answer already streaming.
function discardHeard() {
    const session = global.geminiSessionRef && global.geminiSessionRef.current;
    if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
    }
    pendingQuestion = '';
    if (!session || !(session instanceof DeepgramSession)) {
        sendToRenderer('update-status', 'Discard: no live session');
        return;
    }
    const dropped = session.heardText().replace(/\n/g, ' | ');
    // Any word that started before now is dropped, even if Deepgram finalizes it a moment later.
    session.discardCutoff = session.heardUntilSeconds();
    session.resetUtterance();
    console.log('[Discard] Dropped heard speech:', dropped.substring(0, 80) || '(nothing)');
    // Scripted mode: Discard before speaking means the last answer was not said.
    if (session.scripted && spokenAnswers.skipLast()) {
        console.log('[Discard] Last answer marked as not spoken');
        showBriefStatus('Last answer skipped', 'Cleared — listening fresh');
        return;
    }
    sendToRenderer('update-status', 'Cleared — listening fresh');
}

// Shows `notice` in the overlay status for a moment, then `after` — unless something else updated the status meanwhile.
const BRIEF_STATUS_MS = 2500;
function showBriefStatus(notice, after) {
    sendToRenderer('update-status', notice);
    setTimeout(() => {
        if (lastStatusSent === notice) sendToRenderer('update-status', after);
    }, BRIEF_STATUS_MS);
}

// Team scripted mode (My mic: Off) — the live session, or null.
function scriptedTeamSession() {
    const session = global.geminiSessionRef && global.geminiSessionRef.current;
    return session instanceof DeepgramSession && session.scripted ? session : null;
}

// Team: participant names and both company names, as Deepgram key terms.
function currentTeamKeyterms() {
    let team = {};
    try {
        team = (getPreferences().profileIntake || {}).team || {};
    } catch (e) {
        // no saved Team form
    }
    return teamKeyterms(teamRegistry.participants, { myCompany: team.myCompany, clientCompany: team.clientCompany });
}

// The Team "My mic" toggle as saved in preferences. Default Off (scripted mode).
function readTeamMicPreference() {
    try {
        return getPreferences().teamMicOn === true;
    } catch (e) {
        return false;
    }
}

// My mic On/Off for the current Team session (fixed when it started), else the saved toggle.
function teamMicEnabled() {
    if (sessionParams && isMultichannelProfile(sessionParams.profile) && typeof sessionParams.teamMicOn === 'boolean') {
        return sessionParams.teamMicOn;
    }
    return readTeamMicPreference();
}

// ============ Team speaker panel ============

// Sends the registry state to the overlay. Coalesced: voices update on every final result.
let teamStateTimer = null;
function sendTeamState() {
    if (teamStateTimer) return;
    teamStateTimer = setTimeout(() => {
        teamStateTimer = null;
        sendTeamEvent('team:speakers-updated', teamRegistry.getState());
    }, 250);
}
teamRegistry.onChange(sendTeamState);

// Team events skip sendToRenderer so the phone mirror never sees them.
function sendTeamEvent(channel, data) {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length > 0) windows[0].webContents.send(channel, data);
}

function isTeamSessionActive() {
    const session = global.geminiSessionRef && global.geminiSessionRef.current;
    return !!(session instanceof DeepgramSession && session.labeled);
}

// Participants live in preferences (profileIntake.team.participants). An old free-text value is
// migrated in memory; the editor saves the migrated rows once the user opens it.
function loadTeamParticipants() {
    try {
        const intake = getPreferences().profileIntake || {};
        const raw = intake.team && intake.team.participants;
        const rows = Array.isArray(raw)
            ? raw
            : parseLegacyParticipants(raw, { yourName: intake.yourName, yourRole: intake.team && intake.team.yourRole }).participants;
        teamRegistry.setParticipants(rows);
    } catch (error) {
        console.error('Error loading team participants:', error);
        teamRegistry.setParticipants([]);
    }
}

// Cmd+4 (team profile) — opens the speaker panel in the overlay. Voices are never assigned by hotkey.
function openSpeakerPanel() {
    if (!isTeamSessionActive()) {
        sendToRenderer('update-status', 'Speaker panel: only in a live Team Meeting session');
        return false;
    }
    sendTeamEvent('team:open-panel', teamRegistry.getState());
    return true;
}

// Optional: after ~60 s of a connection, ask the answer model which voice is which participant,
// from introductions. Results are shown as suggestions only — the user confirms each one.
const SUGGEST_AFTER_SECONDS = 60;
function maybeSuggestAssignments(session) {
    if (session.suggestionsRequested || session.audioSecondsSent < SUGGEST_AFTER_SECONDS) return;
    session.suggestionsRequested = true;
    const apiKey = getApiKey();
    const participants = teamRegistry.participants.filter(p => p.name);
    const transcript = teamRegistry.introTranscript();
    if (!apiKey || !participants.length || !transcript) return;
    const epoch = teamRegistry.epoch;
    requestAssignmentSuggestions(apiKey, participants, transcript)
        .then(pairs => {
            if (teamRegistry.epoch !== epoch) return; // reconnected meanwhile — the keys are stale
            const count = teamRegistry.setSuggestions(pairs);
            if (count)
                sendToRenderer('update-status', `Speaker suggestions ready (${count}) — confirm them in the speaker panel (${SPEAKER_PANEL_KEY})`);
        })
        .catch(error => console.error('Speaker suggestion error:', error.message));
}

async function requestAssignmentSuggestions(apiKey, participants, transcript) {
    const people = participants.map(p => ({ id: p.id, name: p.name, side: p.isMe ? 'me' : p.side, role: p.role }));
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: ANSWER_MODEL,
            temperature: 0,
            max_tokens: 400,
            response_format: { type: 'json_object' },
            messages: [
                {
                    role: 'system',
                    content:
                        'You match voices in a meeting transcript to known participants. Each transcript line starts with a voice key in brackets. ' +
                        'Only match a voice when the transcript gives clear evidence (the speaker introduces themselves, or is addressed by name and answers). ' +
                        'Leave out any voice you are not sure about. Never guess. ' +
                        'Reply with JSON only: {"suggestions":[{"voiceKey":"<key>","participantId":"<id>"}]}',
                },
                { role: 'user', content: `PARTICIPANTS:\n${JSON.stringify(people)}\n\nTRANSCRIPT:\n${transcript}` },
            ],
        }),
    });
    if (!response.ok) throw new Error(`OpenAI error: ${response.status}`);
    const json = await response.json();
    const parsed = JSON.parse(json.choices?.[0]?.message?.content || '{}');
    return Array.isArray(parsed.suggestions) ? parsed.suggestions : [];
}

// ============ Team reconnect (backoff + "Reconnect now") ============

let teamReconnect = null; // { plan, timer, ticker, attempting } while a reconnect loop runs
let teamConnection = { state: 'connected' }; // connected | waiting | connecting | gave-up | closed

function setTeamConnection(connection) {
    teamConnection = connection;
    sendTeamEvent('team:connection', teamConnection);
}

function cancelTeamReconnect() {
    if (!teamReconnect) return;
    clearTimeout(teamReconnect.timer);
    clearInterval(teamReconnect.ticker);
    teamReconnect = null;
}

// The live Team session dropped (not closed by the user).
function handleTeamDisconnect() {
    if (!sessionParams) return;
    pendingQuestion = '';
    if (transcriptionNonRetryable) {
        const reason = transcriptionNonRetryable;
        transcriptionNonRetryable = null;
        teamGiveUp(`Live listening unavailable (Deepgram): ${reason}`);
        return;
    }
    startTeamReconnect();
}

function startTeamReconnect({ immediate = false } = {}) {
    cancelTeamReconnect();
    teamReconnect = { plan: new ReconnectPlan(), timer: null, ticker: null, attempting: false };
    scheduleTeamAttempt(immediate);
}

function scheduleTeamAttempt(immediate) {
    const r = teamReconnect;
    if (!r) return;
    const step = r.plan.next();
    if (!step) {
        teamGiveUp("Couldn't reconnect for 2 minutes — press Reconnect now");
        return;
    }
    const delay = immediate ? 0 : step.delayMs;
    const fireAt = Date.now() + delay;
    const tick = () => {
        const secondsLeft = Math.max(0, Math.ceil((fireAt - Date.now()) / 1000));
        sendToRenderer('update-status', `Disconnected — reconnecting in ${secondsLeft}s (attempt ${step.attempt})`);
        setTeamConnection({ state: 'waiting', attempt: step.attempt, secondsLeft });
    };
    if (delay > 0) {
        tick();
        r.ticker = setInterval(tick, 1000);
    }
    r.timer = setTimeout(() => runTeamAttempt(r, step.attempt), delay);
}

async function runTeamAttempt(r, attempt) {
    if (teamReconnect !== r) return;
    clearInterval(r.ticker);
    r.ticker = null;
    r.attempting = true;
    console.log(`Team reconnect attempt ${attempt}`);
    sendToRenderer('update-status', `Reconnecting... (attempt ${attempt})`);
    setTeamConnection({ state: 'connecting', attempt });

    let session = null;
    try {
        // Re-read the key so a key fixed during the outage is picked up.
        sessionParams.apiKey = getDeepgramApiKey() || sessionParams.apiKey;
        session = await initializeDeepgramSession(
            sessionParams.apiKey,
            sessionParams.customPrompt,
            sessionParams.profile,
            sessionParams.language,
            true
        );
    } catch (error) {
        console.error(`Team reconnect attempt ${attempt} failed:`, error);
    }
    r.attempting = false;

    if (teamReconnect !== r) {
        // Cancelled meanwhile (session closed by the user): don't keep a connection nobody wants.
        if (session) session.close();
        return;
    }
    if (session && global.geminiSessionRef) {
        teamReconnect = null;
        global.geminiSessionRef.current = session;
        sendToRenderer('update-status', `Reconnected — speakers reset, reassign them (${SPEAKER_PANEL_KEY})`);
        setTeamConnection({ state: 'connected' });
        return;
    }
    if (transcriptionNonRetryable) {
        const reason = transcriptionNonRetryable;
        transcriptionNonRetryable = null;
        teamGiveUp(`Live listening unavailable (Deepgram): ${reason}`);
        return;
    }
    scheduleTeamAttempt(false);
}

// Stops retrying but keeps the session parameters, so "Reconnect now" can still start it again.
function teamGiveUp(message) {
    cancelTeamReconnect();
    sendToRenderer('update-status', message);
    setTeamConnection({ state: 'gave-up', message });
}

// "Reconnect now" button: tries immediately and restarts the 2-minute window. Works after giving up.
function teamReconnectNow() {
    if (!sessionParams || !isMultichannelProfile(sessionParams.profile)) return { success: false, error: 'No Team session to reconnect' };
    if (teamReconnect && teamReconnect.attempting) return { success: false, error: 'Already reconnecting' };
    const current = global.geminiSessionRef && global.geminiSessionRef.current;
    if (!teamReconnect && current && current.ws && current.ws.readyState === WebSocket.OPEN) return { success: false, error: 'Already connected' };
    startTeamReconnect({ immediate: true });
    return { success: true };
}

async function attemptReconnect() {
    reconnectAttempts++;
    console.log(`Reconnection attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`);
    pendingQuestion = '';
    sendToRenderer('update-status', `Reconnecting... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

    await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAY));

    try {
        const session = await initializeDeepgramSession(
            sessionParams.apiKey,
            sessionParams.customPrompt,
            sessionParams.profile,
            sessionParams.language,
            true
        );

        if (session && global.geminiSessionRef) {
            global.geminiSessionRef.current = session;
            // Conversation context is preserved in chatHistory across reconnects.
            sendToRenderer(
                'update-status',
                session.labeled ? `Reconnected — speakers reset, reassign them (${SPEAKER_PANEL_KEY})` : 'Reconnected! Listening...'
            );
            return true;
        }
    } catch (error) {
        console.error(`Reconnection attempt ${reconnectAttempts} failed:`, error);
    }

    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        return attemptReconnect();
    }

    sendToRenderer('reconnect-failed', {
        message: 'Tried 3 times to reconnect. Must be upstream/network issues. Try restarting the app.',
    });
    sessionParams = null;
    return false;
}

// ============ macOS system audio capture (unchanged from gemini.js) ============

function killExistingSystemAudioDump() {
    return new Promise(resolve => {
        const killProc = spawn('pkill', ['-f', 'SystemAudioDump'], { stdio: 'ignore' });
        killProc.on('close', () => resolve());
        killProc.on('error', () => resolve());
        setTimeout(() => {
            killProc.kill();
            resolve();
        }, 2000);
    });
}

// Guards against concurrent starts: two overlapping calls would each spawn a helper, and the
// orphaned one keeps streaming duplicate audio into the session.
let audioStartPromise = null;

function startMacOSAudioCapture(sessionRef) {
    if (!audioStartPromise) {
        audioStartPromise = doStartMacOSAudioCapture(sessionRef).finally(() => {
            audioStartPromise = null;
        });
    }
    return audioStartPromise;
}

// Watchdog: the helper exits on its own when the output device changes (headphones plugged in or
// switched) or when recording permission is missing. While capture is wanted, restart it with the
// Team reconnect backoff and say so in the status — except for a permission error, which a restart
// can't fix: then the status says how to fix it.
let systemAudioWanted = false;
let systemAudioSessionRef = null;
let systemAudioRestart = null; // { plan, timer } while restarting after an unexpected exit

async function doStartMacOSAudioCapture(sessionRef) {
    if (process.platform !== 'darwin') return false;
    systemAudioWanted = true;
    systemAudioSessionRef = sessionRef;
    if (systemAudioProc) return true;
    await killExistingSystemAudioDump();
    if (!systemAudioWanted) return false; // stopped while the old helper was being killed

    const { app } = require('electron');
    const path = require('path');

    let systemAudioPath;
    if (app.isPackaged) {
        systemAudioPath = path.join(process.resourcesPath, 'SystemAudioDump');
    } else {
        systemAudioPath = path.join(__dirname, '../assets', 'SystemAudioDump');
    }

    const proc = spawn(systemAudioPath, [], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
    let stderrText = '';
    proc.on('error', err => {
        console.error('SystemAudioDump process error:', err);
        onSystemAudioExit(proc, null, stderrText || err.message);
    });
    proc.on('close', code => onSystemAudioExit(proc, code, stderrText));
    if (!proc.pid) {
        console.error('Failed to start SystemAudioDump');
        return false;
    }
    systemAudioProc = proc;

    const SAMPLE_RATE = 24000;
    const BYTES_PER_SAMPLE = 2;
    const CHANNELS = 2;
    const CHUNK_SIZE = SAMPLE_RATE * BYTES_PER_SAMPLE * CHANNELS * 0.1;

    let audioBuffer = Buffer.alloc(0);

    proc.stdout.on('data', data => {
        if (systemAudioRestart && proc === systemAudioProc) {
            // Audio is flowing again after a restart.
            if (systemAudioRestart.timer) clearTimeout(systemAudioRestart.timer);
            systemAudioRestart = null;
            showBriefStatus(CALL_AUDIO_STATUS.back, 'Listening...');
        }
        audioBuffer = Buffer.concat([audioBuffer, data]);
        while (audioBuffer.length >= CHUNK_SIZE) {
            const chunk = audioBuffer.slice(0, CHUNK_SIZE);
            audioBuffer = audioBuffer.slice(CHUNK_SIZE);
            const monoChunk = CHANNELS === 2 ? convertStereoToMono(chunk) : chunk;
            const base64Data = monoChunk.toString('base64');
            if (sessionRef.current) sessionRef.current.sendAudio(base64Data);
            if (process.env.DEBUG_AUDIO) saveDebugAudio(monoChunk, 'system_audio');
        }
        const maxBufferSize = SAMPLE_RATE * BYTES_PER_SAMPLE * 1;
        if (audioBuffer.length > maxBufferSize) {
            audioBuffer = audioBuffer.slice(-maxBufferSize);
        }
    });

    proc.stderr.on('data', data => {
        const text = data.toString();
        stderrText = (stderrText + text).slice(-1000);
        console.error('SystemAudioDump stderr:', text);
    });

    return true;
}

// The helper `proc` exited (or failed to spawn). Ignored unless it is the live helper and capture
// is still wanted — stopMacOSAudioCapture clears systemAudioProc before killing it.
function onSystemAudioExit(proc, code, stderrText) {
    if (proc !== systemAudioProc) return;
    systemAudioProc = null;
    if (!systemAudioWanted) return;
    console.error(`SystemAudioDump exited unexpectedly (code ${code})`);
    if (helperExitReason(stderrText) === 'permission') {
        cancelSystemAudioRestart();
        systemAudioWanted = false;
        sendToRenderer('update-status', CALL_AUDIO_STATUS.permission);
        return;
    }
    scheduleSystemAudioRestart();
}

function scheduleSystemAudioRestart() {
    if (!systemAudioRestart) systemAudioRestart = { plan: new ReconnectPlan(), timer: null };
    if (systemAudioRestart.timer) return; // a restart is already queued
    const step = systemAudioRestart.plan.next();
    if (!step) {
        systemAudioRestart = null;
        systemAudioWanted = false;
        sendToRenderer('update-status', CALL_AUDIO_STATUS.gaveUp);
        return;
    }
    console.log(`SystemAudioDump restart ${step.attempt} in ${step.delayMs}ms`);
    sendToRenderer('update-status', CALL_AUDIO_STATUS.restarting);
    systemAudioRestart.timer = setTimeout(async () => {
        if (!systemAudioRestart) return;
        systemAudioRestart.timer = null;
        if (!systemAudioWanted) return;
        const ok = await startMacOSAudioCapture(systemAudioSessionRef);
        // Spawn failed outright (no exit event follows): queue the next attempt here.
        if (!ok && systemAudioWanted && systemAudioRestart) scheduleSystemAudioRestart();
    }, step.delayMs);
}

function cancelSystemAudioRestart() {
    if (systemAudioRestart && systemAudioRestart.timer) clearTimeout(systemAudioRestart.timer);
    systemAudioRestart = null;
}

function convertStereoToMono(stereoBuffer) {
    const samples = stereoBuffer.length / 4;
    const monoBuffer = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
        const leftSample = stereoBuffer.readInt16LE(i * 4);
        monoBuffer.writeInt16LE(leftSample, i * 2);
    }
    return monoBuffer;
}

function stopMacOSAudioCapture() {
    systemAudioWanted = false;
    cancelSystemAudioRestart();
    if (systemAudioProc) {
        systemAudioProc.kill('SIGTERM');
        systemAudioProc = null;
    }
}

// ============ IPC handlers ============

// Named setupGeminiIpcHandlers to remain a drop-in for index.js, but it wires
// the OpenAI backend. The renderer still calls the same channels.
function setupGeminiIpcHandlers(sessionRef) {
    global.geminiSessionRef = sessionRef;

    ipcMain.handle('initialize-gemini', async (event, customPrompt, profile = 'interview', language = 'en-US') => {
        // Read the key in the main process rather than trusting one sent from the renderer.
        const apiKey = getDeepgramApiKey();
        if (!apiKey) {
            sendToRenderer('update-status', 'Add a Deepgram API key for live listening');
            return false;
        }
        const session = await initializeDeepgramSession(
            apiKey,
            typeof customPrompt === 'string' ? customPrompt : '',
            typeof profile === 'string' ? profile : 'interview',
            typeof language === 'string' ? language : 'en-US'
        );
        if (session) {
            sessionRef.current = session;
            return true;
        }
        return false;
    });

    // Cloud/local modes are not supported in the OpenAI build; fail gracefully so
    // the renderer falls back to BYOK.
    ipcMain.handle('initialize-cloud', async () => false);
    ipcMain.handle('initialize-local', async () => false);

    ipcMain.handle('send-audio-content', async (event, { data }) => {
        if (!listeningEnabled) return { success: false, error: 'Listening is paused' };
        if (!sessionRef.current) return { success: false, error: 'No active session' };
        try {
            sessionRef.current.sendAudio(data);
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-mic-audio-content', async (event, { data }) => {
        if (!listeningEnabled) return { success: false, error: 'Listening is paused' };
        if (!sessionRef.current) return { success: false, error: 'No active session' };
        try {
            // Tagged as mic so the team profile puts it on its own channel; mono sessions ignore the tag.
            sessionRef.current.sendAudio(data, 'mic');
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('toggle-listening', async () => {
        listeningEnabled = !listeningEnabled;
        // Drop the half-heard utterance when pausing so it isn't answered later.
        if (!listeningEnabled && sessionRef.current) sessionRef.current.resetUtterance();
        return { listening: listeningEnabled };
    });

    ipcMain.handle('set-listening', async (event, { enabled }) => {
        listeningEnabled = !!enabled;
        if (!listeningEnabled && sessionRef.current) sessionRef.current.resetUtterance();
        return { listening: listeningEnabled };
    });

    ipcMain.handle('send-image-content', async (event, { data, prompt }) => {
        try {
            if (!data || typeof data !== 'string') {
                return { success: false, error: 'Invalid image data' };
            }
            const buffer = Buffer.from(data, 'base64');
            if (buffer.length < 1000) {
                return { success: false, error: 'Image buffer too small' };
            }
            return await generateAnswer(null, data, screenshotPromptFor(currentProfile, prompt));
        } catch (error) {
            console.error('Error sending image:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-text-message', async (event, text) => {
        if (!text || typeof text !== 'string' || text.trim().length === 0) {
            return { success: false, error: 'Invalid text message' };
        }
        try {
            await generateAnswer(text.trim());
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-macos-audio', async () => {
        if (process.platform !== 'darwin') {
            return { success: false, error: 'macOS audio capture only available on macOS' };
        }
        try {
            const success = await startMacOSAudioCapture(sessionRef);
            return { success };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('stop-macos-audio', async () => {
        try {
            stopMacOSAudioCapture();
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('close-session', async () => {
        try {
            stopMacOSAudioCapture();
            isUserClosing = true;
            if (teamReconnect || teamConnection.state !== 'connected') {
                cancelTeamReconnect();
                setTeamConnection({ state: 'closed' });
            }
            sessionParams = null;
            if (sessionRef.current) {
                sessionRef.current.close();
                sessionRef.current = null;
            }
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-current-session', async () => {
        try {
            return { success: true, data: getCurrentSessionData() };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-new-session', async () => {
        try {
            initializeNewSession();
            return { success: true, sessionId: currentSessionId };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('update-google-search-setting', async (event, enabled) => {
        console.log('Google Search setting (no-op for OpenAI backend):', enabled);
        return { success: true };
    });

    // Feature 5: Answer length IPC handler
    ipcMain.handle('set-answer-length', async (event, mode) => {
        try {
            if (['quick', 'full', 'verbose'].includes(mode)) {
                currentAnswerLength = mode;
                updatePreference('answerLength', mode);
                console.log('Answer length set to:', mode);
                return { success: true };
            }
            return { success: false, error: 'Invalid mode' };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // Feature 6: Generate session debrief IPC handler
    ipcMain.handle('generate-debrief', async (event, sessionId) => {
        try {
            const sid = sessionId || currentSessionId;
            let convHistory = conversationHistory;
            let screenHistory = screenAnalysisHistory;
            let profile = currentProfile;

            // If a specific sessionId was passed, load from storage
            if (sessionId && sessionId !== currentSessionId) {
                const storedSession = getSession(sessionId);
                if (storedSession) {
                    convHistory = storedSession.conversationHistory || [];
                    screenHistory = storedSession.screenAnalysisHistory || [];
                    profile = storedSession.profile;
                }
            }

            const debrief = await generateSessionDebrief(convHistory, screenHistory, profile);

            if (debrief && sid) {
                // Save debrief to session storage
                const existingSession = getSession(sid);
                if (existingSession) {
                    saveSession(sid, { ...existingSession, debrief });
                } else {
                    saveSession(sid, {
                        conversationHistory: convHistory,
                        screenAnalysisHistory: screenHistory,
                        profile,
                        debrief,
                    });
                }
                sendToRenderer('debrief-ready', { sessionId: sid, debrief });
            }

            return { success: true, debrief, sessionId: sid };
        } catch (error) {
            console.error('Error generating debrief:', error);
            return { success: false, error: error.message };
        }
    });

    // Feature 3: Coding overlay IPC handlers
    ipcMain.handle('open-coding-overlay', async (event, question, starterCode) => {
        try {
            const { openCodingOverlay } = require('./codingOverlay');
            openCodingOverlay(question || '', starterCode || '');
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // ============ Team speaker panel ============
    // Every parameter is validated here: voice keys must match "c<epoch>-mic|call-<n>", ids are
    // short strings, and the registry itself rejects voices outside the current epoch.
    const validKey = key => typeof key === 'string' && key.length <= 32 && !!parseVoiceKey(key);
    const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);

    // Whether startCapture should open the microphone (Team: the My mic toggle; others: Audio Mode).
    ipcMain.handle('capture:should-open-mic', async (event, { profile, audioMode } = {}) =>
        shouldOpenMic({ profile: typeof profile === 'string' ? profile : null, audioMode, teamMicOn: teamMicEnabled() })
    );

    ipcMain.handle('team:get-state', async () => ({ success: true, data: { ...teamRegistry.getState(), connection: teamConnection } }));

    ipcMain.handle('team:reconnect-now', async () => teamReconnectNow());

    ipcMain.handle('team:assign', async (event, voiceKey, participantId) => {
        if (!validKey(voiceKey) || !validId(participantId)) return { success: false, error: 'Invalid voice or participant' };
        const ok = teamRegistry.assign(voiceKey, participantId);
        if (ok) refreshTeamHistory();
        return ok
            ? { success: true }
            : { success: false, error: 'That voice is from before the last reconnect, or the participant no longer exists' };
    });

    ipcMain.handle('team:unassign', async (event, voiceKey) => {
        if (!validKey(voiceKey)) return { success: false, error: 'Invalid voice' };
        const ok = teamRegistry.unassign(voiceKey);
        if (ok) refreshTeamHistory();
        return { success: ok };
    });

    ipcMain.handle('team:swap', async (event, voiceKeyA, voiceKeyB) => {
        if (!validKey(voiceKeyA) || !validKey(voiceKeyB)) return { success: false, error: 'Invalid voice' };
        const ok = teamRegistry.swap(voiceKeyA, voiceKeyB);
        if (ok) refreshTeamHistory();
        return ok ? { success: true } : { success: false, error: 'Pick two current voices, at least one of them assigned' };
    });

    ipcMain.handle('team:dismiss-reset', async () => {
        teamRegistry.dismissReset();
        return { success: true };
    });

    // Saves the participant rows (from the AI Context editor) and updates the live registry.
    ipcMain.handle('team:set-participants', async (event, rows) => {
        try {
            if (!Array.isArray(rows)) return { success: false, error: 'Participants must be a list' };
            const participants = normalizeParticipants(rows);
            const intake = getPreferences().profileIntake || {};
            updatePreference('profileIntake', { ...intake, team: { ...(intake.team || {}), participants } });
            teamRegistry.setParticipants(participants);
            refreshTeamHistory();
            return { success: true, data: participants };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    // Converts an old free-text Participants value to rows; unparsed lines are returned for the user.
    ipcMain.handle('team:parse-legacy-participants', async (event, text, yourName, yourRole) => {
        if (typeof text !== 'string' || text.length > 20000) return { success: false, error: 'Invalid participants text' };
        const result = parseLegacyParticipants(text, {
            yourName: typeof yourName === 'string' ? yourName : '',
            yourRole: typeof yourRole === 'string' ? yourRole : '',
        });
        return { success: true, data: result };
    });

    ipcMain.handle('close-coding-overlay', async () => {
        try {
            const { closeCodingOverlay } = require('./codingOverlay');
            closeCodingOverlay();
            return { success: true };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });
}

module.exports = {
    initializeDeepgramSession,
    buildAnswerSystemPrompt,
    TEAM_MAX_TOKENS,
    TEAM_SCREENSHOT_PROMPT,
    screenshotPromptFor,
    sendToRenderer,
    initializeNewSession,
    saveConversationTurn,
    getCurrentSessionData,
    generateAnswer,
    answerNow,
    discardHeard,
    openSpeakerPanel,
    generateSessionDebrief,
    killExistingSystemAudioDump,
    startMacOSAudioCapture,
    convertStereoToMono,
    stopMacOSAudioCapture,
    setupGeminiIpcHandlers,
};
