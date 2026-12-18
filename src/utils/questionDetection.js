// What counts as a question for the candidate, judged from the transcript alone.
const redact = require('./redact');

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

module.exports = { isAddressedToCandidate, isCodingQuestion, isMeaningfulTranscript };
