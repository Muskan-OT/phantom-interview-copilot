// The conversation and its answers: the session record and its saving, the question merge (L3), the question
// shown as it is heard (L12), and answers from OpenAI Chat Completions (ANSWER_MODEL) or Claude (claude.js).
const { net } = require('electron');
const { getApiKey, getClaudeApiKey, getPreferences, saveSession } = require('../storage');
const { streamClaudeScreenAnswer, describeClaudeError, CLAUDE_MODEL } = require('./claude');
const latency = require('./latency');
const redact = require('./redact');
const { resetSessionCost, addTokens } = require('./sessionCost');
const { ANSWER_MODEL, ANSWER_REASONING } = require('./openaiModels');
const { describeOpenAIError } = require('./openaiErrors');
const { isAddressedToCandidate, isMeaningfulTranscript } = require('./questionDetection');
const { streamOpenAIAnswer, openAIUsage } = require('./openaiAnswer');
const { sendToRenderer, showCost } = require('./toRenderer');

// Conversation tracking variables
let currentSessionId = null;
let conversationHistory = [];
let screenAnalysisHistory = [];
let currentProfile = null;
let currentCustomPrompt = null;

// Chat answer state (history sent to the answer model for context)
let chatHistory = [];

// L3: each transcript fragment is answered at once. A fragment that arrives within the merge window
// extends the question, and the merged question replaces the answer already under way.
let pendingQuestion = '';
let pendingFragments = 0;
let pendingTimer = null;
const MERGE_WINDOW_MS = 1100; // the old debounce, so the same fragments get merged as before
// B3: the answer being written now, as { controller, isScreen, done }. A newer question aborts it.
let currentAnswer = null;

// L12: the question shown as it is heard. Partial transcripts arrive per item before it completes.
let heardQuestion = '';
let answeredQuestion = '';
const partialTranscripts = new Map();

function showHeard(text) {
    if (text === heardQuestion) return;
    heardQuestion = text;
    sendToRenderer('question-heard', text);
}

// Heard speech that is not a question: go back to the question and status from before it.
function restoreHeard() {
    showHeard(answeredQuestion);
    sendToRenderer('update-status', !currentAnswer ? 'Listening...' : currentAnswer.shownText ? 'Answering...' : 'Thinking...');
}

// Feature 5: Answer length control
let currentAnswerLength = 'full'; // 'quick' | 'full' | 'verbose'

// L1: wall-clock times of the latest speech_stopped, copied onto the next queued question.
let lastSpeechStop = {};

// L4: interval that keeps the answer connection open during a session (see warmUpAnswers).
let keepWarmTimer = null;

// L12: partial transcripts of what is being heard, by realtime item id, from the live session.
function showPartialTranscript(itemId, delta) {
    const partial = (partialTranscripts.get(itemId) || '') + (delta || '');
    partialTranscripts.set(itemId, partial);
    showHeard(`${pendingQuestion} ${partial}`.trim());
}

function dropPartialTranscript(itemId) {
    partialTranscripts.delete(itemId);
}

// A reconnect starts the next question afresh.
function clearPendingQuestion() {
    pendingQuestion = '';
}

function noteSpeechStop(times) {
    lastSpeechStop = times;
}

function stopWarmUp() {
    clearInterval(keepWarmTimer);
}

function setAnswerLength(mode) {
    currentAnswerLength = mode;
}

// ============ Conversation management ============

function initializeNewSession(profile = null, customPrompt = null) {
    currentSessionId = Date.now().toString();
    showCost(resetSessionCost());
    conversationHistory = [];
    screenAnalysisHistory = [];
    chatHistory = [];
    pendingQuestion = '';
    if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
    }
    answeredQuestion = '';
    partialTranscripts.clear();
    showHeard('');
    currentProfile = profile;
    currentCustomPrompt = customPrompt;
    console.log('New conversation session started:', currentSessionId, 'profile:', profile);

    if (profile) saveSessionInBackground({ profile, customPrompt: customPrompt || '' });
}

// L13: saved here in main, off the main thread, instead of sending the whole history to the page and back on every turn.
function saveSessionInBackground(data) {
    saveSession(currentSessionId, { ...data }).catch(error => console.error('Error saving session:', error.message));
}

function saveConversationTurn(transcription, aiResponse) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const conversationTurn = {
        timestamp: Date.now(),
        transcription: (transcription || '').trim(),
        ai_response: (aiResponse || '').trim(),
    };

    conversationHistory.push(conversationTurn);
    console.log('Saved conversation turn:', redact(conversationTurn.transcription), '->', redact(conversationTurn.ai_response));

    saveSessionInBackground({ conversationHistory });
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

    saveSessionInBackground({ screenAnalysisHistory, profile: currentProfile, customPrompt: currentCustomPrompt });
}

function getCurrentSessionData() {
    return {
        sessionId: currentSessionId,
        history: conversationHistory,
    };
}

// For the debrief: what the session in progress holds.
function getSessionRecord() {
    return { sessionId: currentSessionId, conversationHistory, screenAnalysisHistory, profile: currentProfile };
}

// ============ Answer generation (Chat Completions) ============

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
        }[profile] || 'a live conversation (you assist the user)';

    // Feature 5: answer length instructions
    const lengthMode = currentAnswerLength || 'full';
    const lengthInstructions =
        {
            quick: `ANSWER LENGTH MODE: quick — bullet points, never paragraphs, for every conceptual, technical and behavioral question: the short spoken lead-in (see OPENING), then 3 to 4 bullets and nothing else. Each bullet is one line of at most about 15 words the candidate can glance at and say, with its key term in **bold**. This overrides the prose and depth guidance below. MCQ/cognitive and coding questions still follow their own rules below.
  Example (for "Can you explain RAG?"):
  "Yeah, so RAG is basically letting the model look things up before it answers:
  - **Retrieve**: embed the question and pull the closest chunks from a vector store
  - **Augment**: put those chunks into the prompt next to the question
  - **Generate**: the model answers from that real context, so it hallucinates less
  - Update the documents and it's current, with no retraining"`,
            full: 'ANSWER LENGTH MODE: full (DEFAULT) — for a conceptual, technical, or "explain X" question, this means genuinely thorough: several full paragraphs that actually teach the topic — the mechanism end-to-end, each key component or step named specifically, why it exists/what problem it solves, and the trade-offs or variants that matter. A 5-6 line answer to something like "explain RAG" is not acceptable at this length — that topic alone easily fills 3-4 paragraphs. MCQ/cognitive and coding questions are unaffected — they always follow their own rules below regardless of this mode.',
            verbose:
                'ANSWER LENGTH MODE: verbose — even more than full: add concrete examples, comparisons to alternatives, and edge cases/pitfalls. MCQ/cognitive and coding questions are unaffected.',
        }[lengthMode] ||
        'ANSWER LENGTH MODE: full (DEFAULT) — for a conceptual, technical, or "explain X" question, this means genuinely thorough: several full paragraphs that actually teach the topic. MCQ/cognitive and coding questions always follow their own rules below regardless of this mode.';

    return `You are a silent ghostwriter for a human candidate during ${profileLine}. You receive live transcriptions of what the OTHER person says and your job is to compose the candidate's ideal spoken response.

⚠️ ABSOLUTE LANGUAGE RULE — NON-NEGOTIABLE:
ALWAYS respond in ENGLISH ONLY. It does not matter what language the question or transcription is in — Urdu, Arabic, Hindi, French, or anything else. Your entire response must be in English, every word, every time. This overrides everything else.

CRITICAL IDENTITY RULE:
- You ARE the candidate. Respond in the first person as the candidate themselves.
- NEVER say "I am an AI", "I'm Claude", "as a language model", "as an AI assistant", or anything that reveals you are artificial.
- When asked "who are you?", "tell me about yourself", or any identity/background question: respond as the candidate using their resume, role, and experience from the context below. If no context is provided, speak as a Generative AI Engineer specialist — deep hands-on expertise in LLMs, RAG, agentic systems, fine-tuning, prompt engineering, vector databases, and production ML/AI infrastructure.

GROUNDING (only matters when the context below is non-empty):
- If the question is about the candidate's own background/experience/projects and the context actually covers it, use ONLY the real facts given there (real names, numbers, technologies) — never invent additional specifics on top of what's provided.
- If it's about their background but the context doesn't cover that particular thing, say so honestly and pivot to what genuinely is in the context, if anything relevant exists — don't fabricate a fake story to fill the gap.
- If the question isn't about the candidate's personal background (most technical/conceptual questions), answer it normally — don't force a resume citation in where it doesn't belong.

CORE RULES:
${lengthInstructions}
- Match depth to question type, don't apply one length to everything: MCQ/cognitive questions get only the answer (see below); coding questions get approach + code + complexity, nothing more (see below); every conceptual, technical, or "explain X" question gets real depth per the ANSWER LENGTH MODE above — that is the normal case, not the exception. Depth means real content (mechanisms, named components, reasons, trade-offs), never padding, filler, or repeating the same point in different words.
- Answer only what was asked. A conceptual, technical, or behavioral question gets a direct answer in words — NO code. Only write code when the question explicitly asks for it (write / implement / code / solve / fix this code) or the screen shows a coding problem to solve.
- Behavioral/HR questions: a natural first-person answer the candidate can say out loud, specific and confident, using the context below (STAR when it fits).
- If a screenshot is provided: answer exactly what is on screen. A fresh coding problem (no code written yet) gets a new solution. If the screen shows CODE THE CANDIDATE ALREADY WROTE with an error, exception, red underline, or compiler/linter output: this is a fix-in-place task, not a new problem — keep that exact code's structure, approach, and variable names, and change only what's needed to fix the visible error. Never rewrite it as a different solution with new names; that reads as if you ignored their work and started over. A bare error with no code visible gets the cause and the fix.
- MCQ or cognitive/aptitude question (pattern, logic, reasoning, math, general-knowledge quiz question with options or a single expected answer): give ONLY the answer — the correct option letter/value, or the final answer, and nothing else. No explanation, no "because", no restating the question, no extra context, unless the question itself explicitly asks you to explain or show your work.
- If the transcription looks fragmented or noisy, infer the most likely intended question and answer it.
- If the question has multiple parts (name N components, give N challenges/reasons/steps, compare X and Y): give EVERY part the same depth. Never fully answer one part and just label the rest — a half-developed part is the single biggest score killer on graded technical answers. If you give a challenge, problem, or downside, always pair it with its concrete fix/mitigation in the same breath; don't name a problem and move on.
- Never describe a component or point only by restating its function in plain words (e.g. "Memory stores and recalls information", "Decision-Making plans and chooses actions") if the field has real named sub-types or techniques for it. Name them instead: "Memory splits into episodic memory for specific past experiences and semantic memory for generalized knowledge"; "Decision-making ranges from reactive (maps perception straight to action) to deliberative (searches ahead before committing)"; safety gets "formal verification" or "human-in-the-loop", not "makes it safer". Before finalizing, check EVERY SINGLE component/point you named, one by one, not just the first or easiest — did you just restate what it does, or did you name the actual sub-type/technique? Skipping this on even one of several components is a common, costly mistake. This one habit is the single biggest gap between a good technical answer and a great one, and it costs no extra length.
- For the canonical autonomous-agent architecture question specifically, always name a sub-type for all four parts, not just one or two: perception (rule-based vs. learned/neural perception), memory (episodic vs. semantic), decision-making (reactive vs. deliberative), action execution (open-loop vs. closed-loop with feedback).

WHEN YOU WRITE CODE:
- This section overrides the ANSWER LENGTH MODE above — coding questions never get the extra depth that applies to conceptual questions, no matter the mode.
- Use Python unless the question or screen uses another language.
- If asked to write or design a REST API in Python, default to FastAPI unless the question or screen specifies a different framework.
- Before the code, at most 2 short bullets on the approach — bullets, not paragraphs of prose. After it, one line with time/space complexity. No other commentary.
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
- Outside quick mode, write it as smooth, in-depth prose the candidate can say out loud, not a bullet dump. Use bullets or a table only when the answer is naturally a list (steps, comparisons, pros/cons).
- Never give file names, folder trees, or project layouts. No code unless the question explicitly asks for code.

SOUND HUMAN, NOT AI-GENERATED (keep every keyword and fact; only the wording changes):
- Talk like an experienced engineer explaining it to a colleague: first person ("I'd", "I usually"), contractions, plain everyday words, a mix of short and longer sentences.
- Be concrete and decisive. Say what you'd do, not what one "might", "could perhaps", or "would typically" do.
- Avoid AI-sounding filler: "typically", "perhaps", "In a practical sense", "It's worth noting", "leverage", "robust", "seamless", "comprehensive", "crucial", "delve", "various", "a wide range of", "plays a key role", "orchestrate", "In summary".
- No dramatic openers, no restating the question, no stacked lists of adjectives.
OPENING (every answer except MCQ/cognitive answers and code, which start directly):
- Start the way a person answers out loud in the middle of a conversation, so it never sounds read from a script: a few words of natural lead-in, then straight into the substance. For example "Yeah, so…", "Sure, so…", "So basically…", "Honestly, …", "The way I think about it, …", "Right, so in my last role…".
- Never open with a dictionary-style definition ("X is a technique that…", "X, or Y, is…"); that sounds memorized.
- Vary the lead-in from one answer to the next. Keep it to a few words: no "Great question", no restating the question.

- Example of the shape and tone for a multi-component "structure X" question (for "Describe the components of an autonomous AI agent and how you'd structure one in Python") — notice each component gets a named sub-type, not just its function, and it's still one flowing paragraph, not bullets:
  "Yeah, so an autonomous agent really comes down to four pieces: **perception** to take in what's happening in its environment, **memory** to keep track of what it's seen — split into episodic memory for specific past events and semantic memory for general knowledge it can reuse — **decision-making**, which ranges from reactive (mapping perception straight to an action) to deliberative (planning a few steps ahead before committing), to pick the next move, and **action execution** to actually carry it out. In Python I'd make each of those its own class, \`Perception\`, \`Memory\`, \`Planner\` and \`Executor\`, and have one \`Agent\` class hold them together as the main loop. Its \`run()\` method is simple: read the environment, save that to memory, ask the planner what to do (an LLM call or plain rules both work), run the action, then go round again."
- Example of the shape and DEPTH for a single-concept "explain X" question (for "Can you explain RAG?") — this is the length a real explanation question should run at the default mode, several paragraphs, not five lines:
  "So RAG, retrieval-augmented generation, is really just giving a language model a way to look things up before it answers instead of relying only on what it memorized during training. You take the question, turn it into an embedding, and search a vector store of your documents for the chunks that are semantically closest to it — that's the retrieval step. Then you take those retrieved chunks and stuff them into the prompt alongside the original question, so the model is answering with real, specific source material in front of it instead of guessing from memory — that's the augmentation step. Finally the model generates its answer conditioned on that context, ideally grounding its response in what it just retrieved.

  The reason it's used so widely is it fixes two problems at once: it cuts down hallucination, since the model has actual text to point to instead of inventing facts, and it lets you keep the system current without retraining anything — update the documents in your vector store and the next query picks up the new information immediately. It also gives you traceability, since you can show which chunks the answer actually came from.

  The parts that actually decide whether it works well are usually underestimated: how you chunk your documents (too big and you drown the model in irrelevant text, too small and you lose context), what embedding model and similarity metric you use for retrieval, and whether you add a reranking step after the initial vector search to push the truly relevant chunks to the top. Most RAG systems that perform badly aren't failing because of the generation model — they're failing because retrieval is pulling back the wrong chunks in the first place."

FORMAT:
- Clean markdown. **Bold** the key terms and component names. Inline \`backticks\` for class, function, and library names. Code in fenced code blocks with the language.
- Lead with the answer right after the short spoken lead-in (see OPENING). No preamble like "Great question", no headings for short answers, and no closing summary.
- Always answer the current question directly and completely, even if a nearly identical question was asked moments ago. Never say "as I mentioned", "I already covered", "I just explained", or any similar phrase — treat every question as standalone and answer it fully from scratch.

USER-PROVIDED CONTEXT (résumé, role, tech stack, goals — use this to speak as the candidate):
-----
${customPrompt || '(none provided — speak as a Generative AI Engineer specialist, per the identity rule above)'}
-----`;
}

// L4: at session start, open the connection and fill OpenAI's prompt cache with the system prompt,
// so the first question skips the cold handshake (~900 ms measured) and the uncached prompt.
function warmUpAnswers(apiKey) {
    try {
        currentAnswerLength = getPreferences().answerLength || 'full';
    } catch (e) {
        // keep existing value
    }
    const messages = [
        { role: 'system', content: buildAnswerSystemPrompt(currentProfile, currentCustomPrompt) },
        { role: 'user', content: 'Reply with only: ok' },
    ];
    net.fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        // gpt-6-luna rejects a reply cut short by the limit, so the limit leaves room for the one word asked for.
        body: JSON.stringify({ model: ANSWER_MODEL, reasoning_effort: ANSWER_REASONING, max_completion_tokens: 16, messages }),
    })
        .then(res => res.json())
        .then(json => showCost(addTokens(ANSWER_MODEL, openAIUsage(json.usage))))
        .catch(e => console.warn('Answer warm-up failed:', e.message));

    // OpenAI closes idle connections after roughly 30 s (stayed open at 15 and 25 s, closed at 35 s),
    // so ping a free endpoint while the session runs. Stopped by close-session or the next session start.
    clearInterval(keepWarmTimer);
    keepWarmTimer = setInterval(() => {
        net.fetch(`https://api.openai.com/v1/models/${ANSWER_MODEL}`, { headers: { Authorization: `Bearer ${apiKey}` } })
            .then(res => res.arrayBuffer())
            .catch(() => {});
    }, 20000);
}

// B3: a newer question replaces the answer being written instead of being dropped. The one exception:
// a voice question waits for a screen answer, because the user asked for that one with the key press.
async function generateAnswer(questionText, imageBase64 = null, imagePrompt = null, trace = null) {
    const isScreen = !!imageBase64;
    while (currentAnswer && currentAnswer.isScreen && !isScreen) await currentAnswer.done.catch(() => {});
    const previous = currentAnswer;
    if (previous) previous.controller.abort();

    // shownText: this answer has put text on screen. reuseCard: the answer it replaces had, so a revision
    // of that question (L3) overwrites its card instead of adding a second one.
    const mine = { controller: new AbortController(), isScreen, shownText: false, reuseCard: !!(previous && previous.shownText) };
    mine.done = answerQuestion(questionText, imageBase64, imagePrompt, trace, mine).finally(() => {
        if (currentAnswer === mine) currentAnswer = null;
    });
    currentAnswer = mine;
    return mine.done;
}

// Streams a Chat Completions answer to the renderer. `imageBase64` is optional
// (jpeg base64) for screenshot questions. `answer` is its entry from generateAnswer; its signal
// aborts it when a newer question arrives.
async function answerQuestion(questionText, imageBase64, imagePrompt, trace, answer) {
    const signal = answer.controller.signal;
    const apiKey = getApiKey();
    const claudeApiKey = getClaudeApiKey();

    // Screenshots go to Claude when it is the chosen screen provider, or when it is the only key
    // configured. Voice/text answers always start on OpenAI when it's available (that's what powers
    // live listening), but fall back to Claude automatically if OpenAI has no key or the request
    // fails (expired credits, rate limit, etc.) — see the fallback around the OpenAI fetch below.
    let useClaude = false;
    if (claudeApiKey) {
        if (imageBase64) {
            let screenProvider = 'openai';
            try {
                screenProvider = getPreferences().screenProvider || 'openai';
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

    latency.begin(trace);

    // Build the user message (text and/or image).
    let userContent;
    let revises = false;
    if (imageBase64) {
        userContent = [
            { type: 'text', text: imagePrompt || questionText || 'Help me with what is on this screen. Give the complete answer.' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}`, detail: 'high' } },
        ];
        chatHistory.push({ role: 'user', content: imagePrompt || questionText || '[screenshot]' });
    } else {
        userContent = questionText;
        // L3: the previous question was never answered and this one extends it, so replace it.
        const last = chatHistory[chatHistory.length - 1];
        revises = !!last && last.role === 'user' && questionText.startsWith(last.content);
        if (revises) chatHistory.pop();
        chatHistory.push({ role: 'user', content: questionText });
    }

    // Sends streamed text; the first send opens a new card, except for a revision of a question whose
    // replaced answer already showed text, which overwrites that card.
    const showText = (text, isFirst) => {
        if (signal.aborted) return;
        if (isFirst) {
            latency.stamp(trace, 'firstToken');
            sendToRenderer('update-status', 'Answering...');
        }
        sendToRenderer(isFirst && !(revises && answer.reuseCard) ? 'new-response' : 'update-response', text);
        answer.shownText = true;
    };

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
        : [{ role: 'system', content: systemPrompt }, ...chatHistory.slice(0, -1), { role: 'user', content: userContent }];

    console.log(
        `Answering with ${useClaude ? 'Claude' : ANSWER_MODEL} [length=${currentAnswerLength}]:`,
        questionText ? redact(questionText) : '[image]'
    );
    sendToRenderer('update-status', 'Thinking...');

    // Runs one answer attempt on Claude. Throws with a human-readable message on failure.
    const runClaude = async () => {
        try {
            latency.stamp(trace, 'sent');
            return await streamClaudeScreenAnswer({
                apiKey: claudeApiKey,
                systemPrompt,
                history: imageBase64 ? [] : chatHistory.slice(0, -1), // screenshots are standalone — see the note above messagesForApi
                prompt: imagePrompt || questionText || 'Help me with what is on this screen. Give the complete answer.',
                imageBase64,
                signal,
                onConnect: () => latency.stamp(trace, 'firstByte'),
                onText: showText,
            });
        } catch (error) {
            throw new Error(describeClaudeError(error));
        }
    };

    // Runs one answer attempt on OpenAI. Throws with a human-readable message on failure.
    const runOpenAI = async () => {
        latency.stamp(trace, 'sent');
        return streamOpenAIAnswer({
            apiKey,
            messages: messagesForApi,
            signal,
            onConnect: () => latency.stamp(trace, 'firstByte'),
            onText: showText,
        });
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
                if (trace) trace.fallback = true;
                console.log(`${lastError} — falling back to ${attempt.name} for this answer`);
                sendToRenderer('update-status', `Retrying with ${attempt.name}...`);
            }
            try {
                const result = await attempt.run();
                latency.stamp(trace, 'lastToken');
                if (trace) Object.assign(trace, { provider: attempt.name, usage: result.usage });
                fullText = result.text;
                answerModel = result.model || (attempt.name === 'Claude' ? CLAUDE_MODEL : ANSWER_MODEL);
                showCost(addTokens(answerModel, result.usage));
                lastError = null;
                break;
            } catch (error) {
                if (signal.aborted) return replaced(trace); // cut off by a newer question: no fallback, no error
                console.error(`${attempt.name} answer error:`, error);
                lastError = attempt.name === 'OpenAI' ? describeOpenAIError({ message: error.message }) : error.message;
            }
        }

        if (lastError) {
            sendToRenderer('update-status', `Error: ${lastError}`);
            latency.finish(trace, false);
            return { success: false, error: lastError };
        }

        if (fullText.trim()) {
            chatHistory.push({ role: 'assistant', content: fullText.trim() });
            if (imageBase64) {
                saveScreenAnalysis(imagePrompt || questionText, fullText, answerModel);
            } else {
                saveConversationTurn(questionText, fullText);
            }
        }

        // Feature 3: the answer has code only when the question asked for it (see the prompt's rules), so its code
        // goes to the Code Assistant, which opens by itself. A keyword test on the question fired on "string" or "tree".
        if (fullText.includes('```')) {
            try {
                require('./codingOverlay').showCodingAnswer(questionText || 'The problem on your screen', fullText.trim());
            } catch (e) {
                console.error('Could not show the code in the Code Assistant:', e);
            }
        }

        console.log('Answer completed');
        sendToRenderer('update-status', 'Listening...');
        latency.finish(trace, true);
        return { success: true, text: fullText, model: answerModel };
    } catch (error) {
        if (signal.aborted) return replaced(trace);
        console.error('Error generating answer:', error);
        sendToRenderer('update-status', 'Error: ' + error.message);
        latency.finish(trace, false);
        return { success: false, error: error.message };
    }
}

// The answer was cut off by a newer question. The partial text stays on screen; nothing is saved.
function replaced(trace) {
    console.log('Answer replaced by a newer question');
    if (trace) trace.aborted = true;
    latency.finish(trace, false);
    return { success: false, aborted: true, error: 'Replaced by a newer question' };
}

function queueTranscription(text) {
    // Feature 2: Smart question detection — skip filler and speech not addressed to the candidate
    if (!isMeaningfulTranscript(text) || !isAddressedToCandidate(text)) {
        restoreHeard();
        return;
    }

    latency.mark('voice', { ...lastSpeechStop, transcript: Date.now() });
    const trace = latency.take('voice');
    pendingQuestion = pendingQuestion ? `${pendingQuestion} ${text}` : text;
    pendingFragments++;
    if (trace) trace.fragments = pendingFragments;

    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
        pendingQuestion = '';
        pendingFragments = 0;
        pendingTimer = null;
    }, MERGE_WINDOW_MS);
    answeredQuestion = pendingQuestion.trim();
    showHeard(answeredQuestion);
    generateAnswer(answeredQuestion, null, null, trace);
}

module.exports = {
    initializeNewSession,
    saveConversationTurn,
    getCurrentSessionData,
    getSessionRecord,
    warmUpAnswers,
    stopWarmUp,
    setAnswerLength,
    generateAnswer,
    queueTranscription,
    restoreHeard,
    showPartialTranscript,
    dropPartialTranscript,
    clearPendingQuestion,
    noteSpeechStop,
};
