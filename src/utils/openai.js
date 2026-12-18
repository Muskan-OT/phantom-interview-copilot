// OpenAI integration — drop-in replacement for the Gemini backend.
//
// Keeps the exact same public exports and IPC channel names as gemini.js so the
// renderer/preload/window code does not need to change. Uses:
//   - OpenAI Realtime API (gpt-4o-mini-realtime-preview) over WebSocket for
//     live audio -> transcription -> streamed text answer.
//   - Chat Completions vision (gpt-4o-mini) for screenshot analysis.
const WebSocket = require('ws');
const { BrowserWindow, ipcMain, net } = require('electron');
const { spawn } = require('child_process');
const { saveDebugAudio } = require('../audioUtils');
const { getApiKey, getClaudeApiKey, getPreferences, updatePreference, saveSession, getSession } = require('../storage');
const { streamClaudeScreenAnswer, describeClaudeError, checkClaudeKey, CLAUDE_MODEL } = require('./claude');
const latency = require('./latency');
const { resetSessionCost, addTokens, addWhisperSeconds } = require('./sessionCost');
const { setSessionShortcuts } = require('./window');

// "Mini" OpenAI models, as requested.
// Realtime is used ONLY for live speech-to-text. The actual answers are written
// by a capable mini chat model so they are complete, correct, and competitive.
const REALTIME_MODEL = 'gpt-realtime-mini'; // GA realtime mini model (transcription only)
const TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
const ANSWER_MODEL = 'gpt-4.1-mini'; // smart mini model for answers + vision

// Conversation tracking variables
let currentSessionId = null;
let conversationHistory = [];
let screenAnalysisHistory = [];
let currentProfile = null;
let currentCustomPrompt = null;
let isInitializingSession = false;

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

// Audio gate: always on by default so the session starts listening immediately.
let listeningEnabled = true;

// Feature 4: Whisper fallback audio buffering
let speechAudioBuffer = []; // audio of the utterance being spoken
let speechActive = false;
// B4: each finished utterance, by realtime item id, waits here for its transcript. If none comes, or it is
// empty or failed, Whisper transcribes that utterance; whichever of the two comes second is dropped.
const utterances = new Map(); // item id -> { audio, timer, settled }
const WHISPER_FALLBACK_MS = 5000;

// B5: with mic and speaker both on, each mic sample is added to the speaker sample of the same moment,
// so the realtime model hears one timeline instead of the two streams' chunks taking turns.
const MIC_QUEUE_MAX = 24000; // bytes: 0.5 s of 24 kHz PCM16 mono
const SPEAKER_IDLE_MS = 300; // no speaker audio for this long: the mic is sent on its own
let micQueue = Buffer.alloc(0);
let lastSpeakerAt = 0;

// L1: wall-clock times of the latest speech_stopped, copied onto the next queued question.
let lastSpeechStop = {};

// L4: interval that keeps the answer connection open during a session (see warmUpAnswers).
let keepWarmTimer = null;

// Audio capture variables
let systemAudioProc = null;

// Reconnection variables
let isUserClosing = false;
let sessionParams = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 3;
// Set when the realtime session reports an error that no amount of reconnecting will fix
// (e.g. no billing credits), so we stop wasting reconnect attempts on it.
let realtimeNonRetryable = null;
const RECONNECT_DELAY = 2000;

// S4: logs show only the length of what was said or answered. Set DEBUG_CONTENT=1 to log the text while debugging.
function redact(text) {
    return process.env.DEBUG_CONTENT ? text : `[${(text || '').length} chars]`;
}

// getAllWindows() lists the coding overlay first while it is open, so pick the main window by its page.
// U2: an OpenAI failure in plain words, with what to do about it.
function describeOpenAIError({ status, code, message = '' } = {}) {
    const text = `${code || ''} ${message}`;
    if (status === 401 || /invalid_api_key|incorrect api key/i.test(text)) {
        return 'OpenAI rejected the API key. Check the OpenAI key on the start screen.';
    }
    if (/insufficient_quota|exceeded your current quota|no credits remaining/i.test(text)) {
        return 'Your OpenAI account is out of credit. Add credit at platform.openai.com, then try again.';
    }
    if (status === 429) return 'OpenAI rate limit reached. Wait a few seconds and try again.';
    if (status >= 500) return `OpenAI is having trouble (error ${status}). Try again shortly.`;
    if (!status && /fetch failed|net::ERR_|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT/i.test(text)) {
        return 'Could not reach OpenAI. Check your internet connection.';
    }
    return status ? `OpenAI error ${status}${message ? ': ' + message : ''}` : message;
}

async function openAIErrorFrom(response) {
    const body = await response.json().catch(() => ({}));
    return new Error(describeOpenAIError({ status: response.status, code: body.error?.code, message: body.error?.message }));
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

function sendToRenderer(channel, data) {
    const main = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.getURL().endsWith('/index.html'));
    if (main) main.webContents.send(channel, data);
}

// ============ Conversation management ============

// U3: the session's running cost estimate goes to the live bar after every billed call.
const showCost = total => sendToRenderer('session-cost', total);
const openAIUsage = u => u && { input: u.prompt_tokens || 0, cached: u.prompt_tokens_details?.cached_tokens || 0, output: u.completion_tokens || 0 };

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

    if (profile) {
        sendToRenderer('save-session-context', {
            sessionId: currentSessionId,
            profile: profile,
            customPrompt: customPrompt || '',
        });
    }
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

    sendToRenderer('save-conversation-turn', {
        sessionId: currentSessionId,
        turn: conversationTurn,
        fullHistory: conversationHistory,
    });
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
            quick: 'ANSWER LENGTH MODE: quick — short everywhere, even conceptual questions: a few sentences or bullets that hit only the core point. MCQ/cognitive and coding questions are unaffected — they always follow their own rules below.',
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
- Write it as smooth, in-depth prose the candidate can say out loud, not a bullet dump. Use bullets or a table only when the answer is naturally a list (steps, comparisons, pros/cons).
- Never give file names, folder trees, or project layouts. No code unless the question explicitly asks for code.

SOUND HUMAN, NOT AI-GENERATED (keep every keyword and fact; only the wording changes):
- Talk like an experienced engineer explaining it to a colleague: first person ("I'd", "I usually"), contractions, plain everyday words, a mix of short and longer sentences.
- Be concrete and decisive. Say what you'd do, not what one "might", "could perhaps", or "would typically" do.
- Avoid AI-sounding filler: "typically", "perhaps", "In a practical sense", "It's worth noting", "leverage", "robust", "seamless", "comprehensive", "crucial", "delve", "various", "a wide range of", "plays a key role", "orchestrate", "In summary".
- No dramatic openers, no restating the question, no stacked lists of adjectives.
- Example of the shape and tone for a multi-component "structure X" question (for "Describe the components of an autonomous AI agent and how you'd structure one in Python") — notice each component gets a named sub-type, not just its function, and it's still one flowing paragraph, not bullets:
  "An autonomous agent comes down to four pieces: **perception** to take in what's happening in its environment, **memory** to keep track of what it's seen — split into episodic memory for specific past events and semantic memory for general knowledge it can reuse — **decision-making**, which ranges from reactive (mapping perception straight to an action) to deliberative (planning a few steps ahead before committing), to pick the next move, and **action execution** to actually carry it out. In Python I'd make each of those its own class, \`Perception\`, \`Memory\`, \`Planner\` and \`Executor\`, and have one \`Agent\` class hold them together as the main loop. Its \`run()\` method is simple: read the environment, save that to memory, ask the planner what to do (an LLM call or plain rules both work), run the action, then go round again."
- Example of the shape and DEPTH for a single-concept "explain X" question (for "Can you explain RAG?") — this is the length a real explanation question should run at the default mode, several paragraphs, not five lines:
  "RAG, retrieval-augmented generation, is really just giving a language model a way to look things up before it answers instead of relying only on what it memorized during training. You take the question, turn it into an embedding, and search a vector store of your documents for the chunks that are semantically closest to it — that's the retrieval step. Then you take those retrieved chunks and stuff them into the prompt alongside the original question, so the model is answering with real, specific source material in front of it instead of guessing from memory — that's the augmentation step. Finally the model generates its answer conditioned on that context, ideally grounding its response in what it just retrieved.

  The reason it's used so widely is it fixes two problems at once: it cuts down hallucination, since the model has actual text to point to instead of inventing facts, and it lets you keep the system current without retraining anything — update the documents in your vector store and the next query picks up the new information immediately. It also gives you traceability, since you can show which chunks the answer actually came from.

  The parts that actually decide whether it works well are usually underestimated: how you chunk your documents (too big and you drown the model in irrelevant text, too small and you lose context), what embedding model and similarity metric you use for retrieval, and whether you add a reranking step after the initial vector search to push the truly relevant chunks to the top. Most RAG systems that perform badly aren't failing because of the generation model — they're failing because retrieval is pulling back the wrong chunks in the first place."

FORMAT:
- Clean markdown. **Bold** the key terms and component names. Inline \`backticks\` for class, function, and library names. Code in fenced code blocks with the language.
- Lead with the answer. No preamble like "Great question", no headings for short answers, and no closing summary.
- Always answer the current question directly and completely, even if a nearly identical question was asked moments ago. Never say "as I mentioned", "I already covered", "I just explained", or any similar phrase — treat every question as standalone and answer it fully from scratch.

USER-PROVIDED CONTEXT (résumé, role, tech stack, goals — use this to speak as the candidate):
-----
${customPrompt || '(none provided — speak as a Generative AI Engineer specialist, per the identity rule above)'}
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
    ];
    for (const starter of questionStarters) {
        if (lower.startsWith(starter)) {
            console.log('[SmartQ] Answering (question starter):', redact(t));
            return true;
        }
    }

    // Ends with a question mark — always answer
    if (t.endsWith('?')) {
        console.log('[SmartQ] Answering (ends with ?):', redact(t));
        return true;
    }

    const words = t.split(/\s+/).filter(Boolean);

    // Very short phrases without a question mark or known starter — skip
    if (words.length < 5) {
        console.log('[SmartQ] Skipped (too short, no ?):', redact(t));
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
            console.log('[SmartQ] Skipped (acknowledgment):', redact(t));
            return false;
        }
    }

    // Ambiguous — answer by default
    console.log('[SmartQ] Answering (ambiguous, defaulting true):', redact(t));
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
        { role: 'user', content: 'ok' },
    ];
    net.fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: ANSWER_MODEL, max_tokens: 1, messages }),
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
                temperature: 0.6,
                max_tokens: 2048,
                messages: messagesForApi,
            }),
        });

        if (!response.ok) throw await openAIErrorFrom(response);
        latency.stamp(trace, 'firstByte');

        const { text, usage } = await readChatStream(response.body, showText);
        return {
            text,
            model: ANSWER_MODEL,
            usage: openAIUsage(usage),
        };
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

        // Feature 3: Push completed solution to overlay if it's open
        if (fullText.trim() && isCodingQuestion(questionText || '')) {
            try {
                const { updateCodingOverlay } = require('./codingOverlay');
                updateCodingOverlay(fullText.trim());
            } catch (e) {
                /* overlay not open or not available */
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
            temperature: 0.7,
            max_tokens: 1500,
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

// ============ Feature 4: Whisper fallback ============

function addWavHeader(pcmBuffer, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
    const dataSize = pcmBuffer.length;
    const header = Buffer.alloc(44);

    // RIFF chunk
    header.write('RIFF', 0);
    header.writeUInt32LE(dataSize + 36, 4);
    header.write('WAVE', 8);

    // fmt sub-chunk
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16); // Subchunk1Size
    header.writeUInt16LE(1, 20); // AudioFormat PCM
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28); // ByteRate
    header.writeUInt16LE(channels * (bitsPerSample / 8), 32); // BlockAlign
    header.writeUInt16LE(bitsPerSample, 34);

    // data sub-chunk
    header.write('data', 36);
    header.writeUInt32LE(dataSize, 40);

    return Buffer.concat([header, pcmBuffer]);
}

function buildMultipartBody(wavBuffer, filename, boundary, languageCode) {
    const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: audio/wav\r\n\r\n`
    );
    const modelPart = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`);
    const languagePart = languageCode
        ? Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${languageCode}\r\n`)
        : Buffer.from('');
    const closing = Buffer.from(`--${boundary}--\r\n`);
    return Buffer.concat([head, wavBuffer, modelPart, languagePart, closing]);
}

function clearPendingAudio() {
    for (const u of utterances.values()) clearTimeout(u.timer);
    utterances.clear();
    speechAudioBuffer = [];
    speechActive = false;
    micQueue = Buffer.alloc(0);
    heldAudio = [];
    heldAudioBytes = 0;
}

// L10: audio that arrives while live listening connects or reconnects is held, up to the last 15 s, and sent once
// a socket is open, so a question asked in that gap is still heard.
const HELD_AUDIO_MAX_BYTES = 48 * 15000; // PCM16 mono at 24 kHz is 48 bytes per ms
let heldAudio = [];
let heldAudioBytes = 0;
const heldAudioSink = { sendAudio: holdAudio };

function holdAudio(base64) {
    if (!sessionParams) return; // no live session wanted: the session was ended
    heldAudio.push(base64);
    heldAudioBytes += Buffer.byteLength(base64, 'base64');
    while (heldAudioBytes > HELD_AUDIO_MAX_BYTES) heldAudioBytes -= Buffer.byteLength(heldAudio.shift(), 'base64');
}

function sendHeldAudio(session) {
    const held = heldAudio;
    heldAudio = [];
    heldAudioBytes = 0;
    for (const base64 of held) session.sendAudio(base64);
}

function sendSpeakerAudio(session, base64) {
    lastSpeakerAt = Date.now();
    if (!micQueue.length) return session.sendAudio(base64);
    const mixed = Buffer.from(base64, 'base64');
    const n = Math.min(mixed.length, micQueue.length) & ~1;
    for (let i = 0; i < n; i += 2) {
        mixed.writeInt16LE(Math.max(-32768, Math.min(32767, mixed.readInt16LE(i) + micQueue.readInt16LE(i))), i);
    }
    micQueue = micQueue.subarray(n);
    session.sendAudio(mixed.toString('base64'));
}

function sendMicAudio(session, base64) {
    if (Date.now() - lastSpeakerAt > SPEAKER_IDLE_MS) {
        micQueue = Buffer.alloc(0);
        return session.sendAudio(base64);
    }
    micQueue = Buffer.concat([micQueue, Buffer.from(base64, 'base64')]).subarray(-MIC_QUEUE_MAX);
}

// Speech stopped: keep that utterance's audio until its transcript arrives.
function holdUtterance(itemId) {
    const u = { audio: speechAudioBuffer, settled: false };
    speechAudioBuffer = [];
    u.timer = setTimeout(() => fallBackToWhisper(itemId), WHISPER_FALLBACK_MS);
    utterances.set(itemId, u);
}

function fallBackToWhisper(itemId) {
    const u = utterances.get(itemId);
    if (!u || u.settled) return;
    clearTimeout(u.timer);
    u.settled = true;
    const audio = u.audio;
    u.audio = null;
    whisperFallback(audio);
}

async function whisperFallback(audioChunks) {
    if (!audioChunks?.length) return;

    console.log('Whisper fallback triggered — transcribing buffered audio');

    const apiKey = getApiKey();
    if (!apiKey) return;

    try {
        // Merge all base64 chunks into one PCM buffer
        const pcmBuffer = Buffer.concat(audioChunks.map(b64 => Buffer.from(b64, 'base64')));

        if (pcmBuffer.length < 2400) {
            // Too short to be meaningful (< 0.05s at 24kHz 16-bit)
            return;
        }

        const wavBuffer = addWavHeader(pcmBuffer, 24000, 1, 16);
        const boundary = `boundary${Date.now().toString(16)}`;
        // No language hint — auto-detect per utterance so English/Urdu code-switching works.
        const body = buildMultipartBody(wavBuffer, 'audio.wav', boundary, null);

        const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
            },
            body: body,
        });

        if (!response.ok) {
            console.error('Whisper fallback HTTP error:', response.status);
            return;
        }

        const json = await response.json();
        showCost(addWhisperSeconds(pcmBuffer.length / 48000)); // 24 kHz, 16-bit mono
        const transcript = (json.text || '').trim();

        if (transcript) {
            console.log('Whisper fallback used — transcript:', redact(transcript));
            queueTranscription(transcript);
        }
    } catch (error) {
        console.error('Whisper fallback error:', error);
    }
}

// ============ OpenAI Realtime session ============

// Wraps the realtime WebSocket and exposes a small interface the rest of the
// app relies on: { sendAudio, close }.
class OpenAIRealtimeSession {
    constructor(ws) {
        this.ws = ws;
        this.sentAudioMs = 0; // L1: audio sent on this socket, to place speech_stopped's audio_end_ms in wall-clock time
    }

    _send(obj) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(obj));
        }
    }

    sendAudio(base64Pcm16) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return holdAudio(base64Pcm16);
        // Feature 4: Buffer audio when speech is active for Whisper fallback
        if (speechActive) {
            speechAudioBuffer.push(base64Pcm16);
        }
        // PCM16 mono at 24 kHz is 48 bytes per ms.
        this.sentAudioMs += Buffer.byteLength(base64Pcm16, 'base64') / 48;
        this._send({ type: 'input_audio_buffer.append', audio: base64Pcm16 });
    }

    close() {
        try {
            if (this.ws) this.ws.close();
        } catch (e) {
            console.error('Error closing OpenAI session:', e);
        }
        this.ws = null;
    }
}

// L10: a realtime session lasts at most 60 minutes; session.created says when it ends. A few minutes before, a
// second socket opens and takes over at the next pause in speech, so transcription never stops for a reconnect.
const REALTIME_MAX_MS = 60 * 60 * 1000;
const HANDOVER_LEAD_MS = 3 * 60 * 1000;
const HANDOVER_FORCE_MS = 30 * 1000; // still speaking this close to the end: switch anyway
const RETIRE_GRACE_MS = 10 * 1000; // the old socket stays open this long for transcripts still on their way
let handover = null; // { old, connecting, next, forceTimer, retireTimer, oldClosed }

function scheduleHandover(session, endsAt) {
    clearTimeout(session.handoverTimer);
    session.endsAt = endsAt;
    session.handoverTimer = setTimeout(() => startHandover(session), Math.max(0, endsAt - HANDOVER_LEAD_MS - Date.now()));
}

async function startHandover(old) {
    if (handover || !sessionParams || global.geminiSessionRef?.current !== old) return;
    const h = (handover = { old, connecting: true });
    const { apiKey, customPrompt, profile, language } = sessionParams;
    h.next = await initializeOpenAISession(apiKey, customPrompt, profile, language, true);
    h.connecting = false;
    if (handover !== h) return h.next?.close(); // the session was ended meanwhile
    if (!h.next) {
        // The old socket works until it ends; then the usual reconnect takes over.
        handover = null;
        if (h.oldClosed) attemptReconnect();
        return;
    }
    if (h.oldClosed || !speechActive) return finishHandover(h);
    // Otherwise the old session's next speech_stopped finishes it.
    h.forceTimer = setTimeout(() => finishHandover(h), Math.max(0, old.endsAt - HANDOVER_FORCE_MS - Date.now()));
}

function finishHandover(h) {
    if (handover !== h || !h.next || h.retireTimer) return;
    clearTimeout(h.forceTimer);
    const { old, next } = h;
    if (speechActive) {
        // Mid-speech: the old session transcribes what it has heard, the new one hears the rest.
        old._send({ type: 'input_audio_buffer.commit' });
        speechActive = false;
    }
    old.retired = true;
    global.geminiSessionRef.current = next;
    sendHeldAudio(next); // audio that came while the old socket was already gone
    h.retireTimer = setTimeout(() => {
        old.close();
        if (handover === h) handover = null;
    }, RETIRE_GRACE_MS);
}

function cancelHandover() {
    if (!handover) return;
    clearTimeout(handover.forceTimer);
    clearTimeout(handover.retireTimer);
    handover = null;
}

async function initializeOpenAISession(apiKey, customPrompt = '', profile = 'interview', language = 'en-US', isReconnect = false) {
    if (isInitializingSession) {
        console.log('Session initialization already in progress');
        return false;
    }

    isInitializingSession = true;
    if (!isReconnect) {
        sendToRenderer('session-initializing', true);
        sessionParams = { apiKey, customPrompt, profile, language };
        reconnectAttempts = 0;
        realtimeNonRetryable = null;
    }

    if (!isReconnect) {
        initializeNewSession(profile, customPrompt);
        if (apiKey) warmUpAnswers(apiKey);
    }

    return new Promise(resolve => {
        let settled = false;
        const url = `wss://api.openai.com/v1/realtime?model=${REALTIME_MODEL}`;
        // GA endpoint: no OpenAI-Beta header (it was beta-only and is now rejected).
        const ws = new WebSocket(url, {
            headers: {
                Authorization: `Bearer ${apiKey}`,
            },
        });

        const session = new OpenAIRealtimeSession(ws);

        ws.on('open', () => {
            console.log('OpenAI realtime session connected');
            sendToRenderer('update-status', 'Live session connected');

            // Transcription-only realtime session. We do NOT let the realtime model
            // answer (create_response: false) — answers are written by the chat model
            // so they are complete and competitive. No language is pinned: each
            // server-VAD turn is transcribed with auto language detection so the
            // interviewer can switch between English and Urdu (or any language)
            // mid-interview without a manual setting.
            session._send({
                type: 'session.update',
                session: {
                    type: 'realtime',
                    output_modalities: ['text'],
                    audio: {
                        input: {
                            format: { type: 'audio/pcm', rate: 24000 },
                            transcription: { model: TRANSCRIBE_MODEL },
                            turn_detection: {
                                type: 'server_vad',
                                threshold: 0.55,
                                prefix_padding_ms: 300,
                                silence_duration_ms: 800,
                                create_response: false,
                            },
                        },
                    },
                },
            });

            sendHeldAudio(session);
            scheduleHandover(session, Date.now() + REALTIME_MAX_MS); // until session.created says when it ends
            isInitializingSession = false;
            if (!isReconnect) sendToRenderer('session-initializing', false);
            if (!settled) {
                settled = true;
                resolve(session);
            }
        });

        ws.on('message', raw => {
            let message;
            try {
                message = JSON.parse(raw.toString());
            } catch (e) {
                return;
            }
            handleRealtimeMessage(message, session);
        });

        ws.on('error', err => {
            console.error('OpenAI realtime session error:', err.message);
            // ws reports a refused upgrade as "Unexpected server response: 401".
            const status = Number(/Unexpected server response: (\d+)/.exec(err.message)?.[1]) || undefined;
            // A replacement that fails to connect is not shown: the current socket still works (L10).
            if (!handover?.connecting) sendToRenderer('update-status', 'Error: ' + describeOpenAIError({ status, message: err.message }));
            isInitializingSession = false;
            if (!isReconnect) sendToRenderer('session-initializing', false);
            if (!settled) {
                settled = true;
                resolve(null);
            }
        });

        ws.on('close', () => {
            console.log('OpenAI realtime session closed');
            clearTimeout(session.handoverTimer);
            // L10: a replaced session, or a replacement that closed before taking over, while the current one works.
            const current = global.geminiSessionRef?.current;
            if (session.retired || (current && current !== session)) {
                if (handover?.next === session) cancelHandover();
                return;
            }
            if (isUserClosing) {
                isUserClosing = false;
                sendToRenderer('update-status', 'Session closed');
                return;
            }
            if (speechActive) {
                // B4: the transcript of speech cut off by the close will never come.
                speechActive = false;
                const itemId = `closed-${Date.now()}`;
                holdUtterance(itemId);
                fallBackToWhisper(itemId);
            }
            if (handover?.old === session) {
                // L10: closed while its replacement connects or waits for a pause: the replacement takes over now.
                handover.oldClosed = true;
                if (handover.next) finishHandover(handover);
                return;
            }
            if (realtimeNonRetryable) {
                console.log('Not reconnecting — non-retryable error:', realtimeNonRetryable);
                sendToRenderer('update-status', 'Live listening stopped. ' + describeOpenAIError({ message: realtimeNonRetryable }));
                sessionParams = null;
                realtimeNonRetryable = null;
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

function handleRealtimeMessage(message, session) {
    switch (message.type) {
        // What the interviewer said (input audio transcription). queueTranscription answers it
        // at once and merges it with a fragment heard just before (L3).
        case 'conversation.item.input_audio_transcription.delta': {
            const partial = (partialTranscripts.get(message.item_id) || '') + (message.delta || '');
            partialTranscripts.set(message.item_id, partial);
            showHeard(`${pendingQuestion} ${partial}`.trim());
            break;
        }

        case 'conversation.item.input_audio_transcription.failed': {
            partialTranscripts.delete(message.item_id);
            restoreHeard();
            fallBackToWhisper(message.item_id);
            break;
        }

        case 'conversation.item.input_audio_transcription.completed': {
            if (message.usage?.type === 'tokens') {
                showCost(addTokens(TRANSCRIBE_MODEL, { input: message.usage.input_tokens || 0, output: message.usage.output_tokens || 0 }));
            }
            partialTranscripts.delete(message.item_id);
            const text = (message.transcript || '').trim();
            const u = utterances.get(message.item_id);
            if (!text) {
                restoreHeard();
                fallBackToWhisper(message.item_id);
            } else if (u?.settled) {
                // Whisper already answered this utterance.
                utterances.delete(message.item_id);
                restoreHeard();
            } else {
                console.log('Transcription:', redact(text));
                if (u) {
                    clearTimeout(u.timer);
                    utterances.delete(message.item_id);
                }
                queueTranscription(text);
            }
            break;
        }

        // Feature 4: Speech started — buffer this utterance's audio for the Whisper fallback
        case 'input_audio_buffer.speech_started': {
            sendToRenderer('update-status', 'Hearing...');
            speechActive = true;
            speechAudioBuffer = [];
            break;
        }

        case 'input_audio_buffer.speech_stopped': {
            speechActive = false;
            holdUtterance(message.item_id);
            const now = Date.now();
            // audio_end_ms is in this session's audio timeline; our sent audio is "now" on that timeline.
            lastSpeechStop = { vadEvent: now, speechStopped: now - (session.sentAudioMs - message.audio_end_ms) };
            if (handover?.old === session) finishHandover(handover); // L10: the pause a waiting replacement needs
            break;
        }

        case 'session.created': {
            // L10: when this session ends, in seconds since epoch; its replacement is timed from it.
            if (Number.isFinite(message.session?.expires_at)) scheduleHandover(session, message.session.expires_at * 1000);
            break;
        }

        case 'error': {
            const errMsg = message.error?.message || 'Unknown error';
            console.error('OpenAI realtime error event:', errMsg);
            sendToRenderer('update-status', 'Error: ' + describeOpenAIError({ code: message.error?.code, message: errMsg }));
            // Billing/quota errors will fail identically on every retry — don't burn reconnect
            // attempts on them, just say so plainly.
            if (/no credits remaining|insufficient_quota|exceeded your current quota|invalid_api_key|incorrect api key/i.test(errMsg)) {
                realtimeNonRetryable = errMsg;
            }
            break;
        }

        default:
            // Ignore the many other realtime events we don't need.
            break;
    }
}

// Junk transcripts the model hallucinates on silence/noise — ignore them.
function isMeaningfulTranscript(text) {
    const t = (text || '').trim();
    if (t.length < 3) return false;
    // Strip punctuation; require at least one real word.
    const words = t
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean);
    if (words.length === 0) return false;
    return true;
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

async function attemptReconnect() {
    reconnectAttempts++;
    console.log(`Reconnection attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`);
    pendingQuestion = '';
    sendToRenderer('update-status', `Reconnecting... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

    await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAY));

    try {
        const session = await initializeOpenAISession(
            sessionParams.apiKey,
            sessionParams.customPrompt,
            sessionParams.profile,
            sessionParams.language,
            true
        );

        if (session && global.geminiSessionRef) {
            global.geminiSessionRef.current = session;
            // Conversation context is preserved in chatHistory across reconnects.
            sendToRenderer('update-status', 'Reconnected! Listening...');
            return true;
        }
    } catch (error) {
        console.error(`Reconnection attempt ${reconnectAttempts} failed:`, error);
    }

    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        return attemptReconnect();
    }

    sendToRenderer('reconnect-failed', {
        message: `Live listening stopped: could not reconnect after ${MAX_RECONNECT_ATTEMPTS} tries. Check your internet connection, then end this session and start a new one. Screen answers still work.`,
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

async function startMacOSAudioCapture(sessionRef) {
    if (process.platform !== 'darwin') return false;
    await killExistingSystemAudioDump();

    const { app } = require('electron');
    const path = require('path');

    let systemAudioPath;
    if (app.isPackaged) {
        systemAudioPath = path.join(process.resourcesPath, 'SystemAudioDump');
    } else {
        systemAudioPath = path.join(__dirname, '../assets', 'SystemAudioDump');
    }

    systemAudioProc = spawn(systemAudioPath, [], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
    if (!systemAudioProc.pid) {
        console.error('Failed to start SystemAudioDump');
        return false;
    }

    const SAMPLE_RATE = 24000;
    const BYTES_PER_SAMPLE = 2;
    const CHANNELS = 2;
    const CHUNK_SIZE = SAMPLE_RATE * BYTES_PER_SAMPLE * CHANNELS * 0.1;

    let audioBuffer = Buffer.alloc(0);

    systemAudioProc.stdout.on('data', data => {
        audioBuffer = Buffer.concat([audioBuffer, data]);
        while (audioBuffer.length >= CHUNK_SIZE) {
            const chunk = audioBuffer.slice(0, CHUNK_SIZE);
            audioBuffer = audioBuffer.slice(CHUNK_SIZE);
            const monoChunk = CHANNELS === 2 ? convertStereoToMono(chunk) : chunk;
            const base64Data = monoChunk.toString('base64');
            if (sessionRef.current) sendSpeakerAudio(sessionRef.current, base64Data);
            if (process.env.DEBUG_AUDIO) saveDebugAudio(monoChunk, 'system_audio');
        }
        const maxBufferSize = SAMPLE_RATE * BYTES_PER_SAMPLE * 1;
        if (audioBuffer.length > maxBufferSize) {
            audioBuffer = audioBuffer.slice(-maxBufferSize);
        }
    });

    systemAudioProc.stderr.on('data', data => console.error('SystemAudioDump stderr:', data.toString()));
    systemAudioProc.on('close', () => {
        systemAudioProc = null;
    });
    systemAudioProc.on('error', err => {
        console.error('SystemAudioDump process error:', err);
        systemAudioProc = null;
    });

    return true;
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
    latency.setupLatencyIpc();

    ipcMain.handle('initialize-gemini', async (event, apiKey, customPrompt, profile = 'interview', language = 'en-US') => {
        setSessionShortcuts(true); // the session runs on even if live listening fails to connect
        const session = await initializeOpenAISession(apiKey, customPrompt, profile, language);
        // L10: the live view shows while this connects, so the session may have been ended meanwhile.
        if (session && !sessionParams) {
            session.close();
            return false;
        }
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

    // L7: each captured audio source sends 100 ms chunks of 24 kHz 16-bit mono PCM on its own MessagePort, straight
    // from the page's audio thread. The port closes when the page stops capturing.
    ipcMain.on('audio-port', (event, source) => {
        const [port] = event.ports;
        if (!port) return;
        if (source !== 'speaker' && source !== 'mic') return port.close();
        const send = source === 'mic' ? sendMicAudio : sendSpeakerAudio;
        port.on('message', ({ data }) => {
            if (!listeningEnabled) return;
            const pcm =
                data instanceof ArrayBuffer
                    ? Buffer.from(data)
                    : ArrayBuffer.isView(data)
                      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
                      : null;
            if (!pcm || !pcm.length || pcm.length > 96000 || pcm.length % 2) return; // at most 1 s, whole samples
            const session = sessionRef.current || (sessionParams && heldAudioSink); // still connecting: hold it
            if (session) send(session, pcm.toString('base64'));
        });
        port.start();
    });

    ipcMain.handle('toggle-listening', async () => {
        listeningEnabled = !listeningEnabled;
        // Reset speech buffer when pausing so stale audio doesn't trigger a whisper call.
        if (!listeningEnabled) clearPendingAudio();
        return { listening: listeningEnabled };
    });

    ipcMain.handle('set-listening', async (event, { enabled }) => {
        listeningEnabled = !!enabled;
        if (!listeningEnabled) clearPendingAudio();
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
            return await generateAnswer(null, data, prompt, latency.take('screen'));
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
        setSessionShortcuts(false);
        clearPendingAudio();
        try {
            stopMacOSAudioCapture();
            isUserClosing = true;
            sessionParams = null;
            clearInterval(keepWarmTimer);
            if (handover) {
                handover.old.close();
                handover.next?.close(); // one still connecting is closed when it opens
                cancelHandover();
            }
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

    // B2: Claude-only sessions start no live session, so the renderer sends the profile and custom prompt (CV) here.
    ipcMain.handle('check-api-key', async (event, provider, key) => {
        if (typeof key !== 'string' || !key.trim() || key.length > 500) return { ok: false, error: 'That does not look like an API key.' };
        const check = { openai: checkOpenAIKey, claude: checkClaudeKey }[provider];
        if (!check) return { ok: false, error: 'Unknown provider' };
        const error = await check(key.trim());
        return { ok: !error, error };
    });

    ipcMain.handle('start-new-session', async (event, profile, customPrompt) => {
        setSessionShortcuts(true);
        try {
            initializeNewSession(typeof profile === 'string' ? profile : null, typeof customPrompt === 'string' ? customPrompt : '');
            return { success: true, sessionId: currentSessionId };
        } catch (error) {
            return { success: false, error: error.message };
        }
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
        const sid = sessionId || currentSessionId;
        try {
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
            return { success: false, error: error.message, sessionId: sid };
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
    initializeOpenAISession,
    sendToRenderer,
    initializeNewSession,
    saveConversationTurn,
    getCurrentSessionData,
    generateAnswer,
    generateSessionDebrief,
    killExistingSystemAudioDump,
    startMacOSAudioCapture,
    convertStereoToMono,
    stopMacOSAudioCapture,
    setupGeminiIpcHandlers,
    // exported for unit tests
    isAddressedToCandidate,
    isMeaningfulTranscript,
    readChatStream,
    queueTranscription,
    handleRealtimeMessage,
    OpenAIRealtimeSession,
    sendSpeakerAudio,
    sendMicAudio,
    describeOpenAIError,
};
