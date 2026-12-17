// L1 latency tracing (IMPROVEMENT_PLAN.md): one timing line per answer, plus rolling p50/p90.
// Dev runs only (`npm start`); a packaged build records nothing. Logs timings and token counts, never text.

const STEPS = {
    // speechStopped is where speech ended in the audio itself; vadEvent is when the server's
    // speech_stopped event reached us, so the gap between them is the silence wait plus network.
    voice: ['speechStopped', 'vadEvent', 'transcript', 'sent', 'firstByte', 'firstToken', 'firstRender', 'lastToken'],
    screen: ['keyPress', 'frameCaptured', 'imageEncoded', 'sent', 'firstByte', 'firstToken', 'firstRender', 'lastToken'],
};
const RENDERER_STEPS = ['frameCaptured', 'imageEncoded', 'firstRender'];
const STALE_MS = 60000; // a pending trace this old came from an attempt that never produced an answer
const WINDOW = 50; // answers kept per kind for the rolling percentiles
const REPORT_DELAY_MS = 500; // lets the renderer's firstRender mark arrive before a short answer is reported

let enabled = false;
const pending = { voice: null, screen: null };
const recent = { voice: [], screen: [] };
let current = null; // trace of the answer now streaming; generateAnswer never runs two at once

// Adds timestamps to the trace being built for `kind`. A later value for a step replaces the
// earlier one, so a question heard in several fragments is timed from its last fragment.
function mark(kind, times) {
    if (!enabled) return;
    const now = Date.now();
    let t = pending[kind];
    if (!t || now - t.created > STALE_MS) t = pending[kind] = { kind, created: now, fragments: 0 };
    for (const [step, at] of Object.entries(times)) if (Number.isFinite(at)) t[step] = at;
    if ('transcript' in times) t.fragments++;
}

// Like mark, but always opens a new trace (a key press is a new attempt).
function start(kind, times) {
    pending[kind] = null;
    mark(kind, times);
}

function take(kind) {
    const t = pending[kind];
    pending[kind] = null;
    return t;
}

// generateAnswer calls this once it owns the answer; null for answers that are not measured (typed text).
function begin(trace) {
    current = trace;
}

// Steps of the answer itself keep their first value, so a provider fallback cannot hide the failed attempt.
function stamp(trace, step, at = Date.now()) {
    if (trace && trace[step] === undefined) trace[step] = at;
}

function finish(trace, ok) {
    if (!trace) return;
    trace.ok = ok;
    setTimeout(() => report(trace), REPORT_DELAY_MS);
}

function report(trace) {
    if (current === trace) current = null;
    console.log(formatTrace(trace));
    if (!trace.ok || trace.fallback) return; // a fallback mixes two providers' timings
    const list = recent[trace.kind];
    list.push(trace);
    if (list.length > WINDOW) list.shift();
    console.log(formatSummary(trace.kind, list));
}

// Nearest-rank percentile.
function percentile(values, p) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

// One line per answer: each step as ms after the first step that has a time.
function formatTrace(t) {
    const present = STEPS[t.kind].filter(s => t[s] !== undefined);
    const t0 = t[present[0]];
    const steps = present.map(s => `${s}=+${t[s] - t0}`).join(' ');
    const tokens = t.usage ? ` in=${t.usage.input ?? '?'} cached=${t.usage.cached ?? 0}` : '';
    const status = t.ok ? t.provider || 'ok' : t.aborted ? 'REPLACED' : 'FAILED';
    const extra = t.kind === 'voice' ? ` fragments=${t.fragments}` : '';
    return `[latency] ${t.kind} ${status}${t.fallback ? ' (fallback)' : ''}${tokens}${extra} | ${steps}`;
}

// Rolling p50/p90 for the headline times and for every step-to-step gap.
function formatSummary(kind, traces) {
    const steps = STEPS[kind];
    const first = steps[0];
    const spans = [
        [first, 'firstRender'],
        [first, 'lastToken'],
    ];
    for (let i = 1; i < steps.length; i++) spans.push([steps[i - 1], steps[i]]);

    const parts = [];
    for (const [a, b] of spans) {
        const values = traces.filter(t => t[a] !== undefined && t[b] !== undefined).map(t => t[b] - t[a]);
        if (!values.length) continue;
        const n = values.length < traces.length ? ` n=${values.length}` : '';
        parts.push(`${a}→${b} ${percentile(values, 50)}/${percentile(values, 90)}${n}`);
    }
    return `[latency] ${kind} p50/p90 ms over last ${traces.length}: ${parts.join(' · ')}`;
}

function setupLatencyIpc() {
    const { app, ipcMain } = require('electron');
    enabled = !app.isPackaged;
    if (!enabled) return;
    // Marks from the renderer are untrusted: accept known step names and plausible timestamps only.
    ipcMain.on('latency-mark', (event, step, at) => {
        if (!RENDERER_STEPS.includes(step) || !Number.isFinite(at) || Math.abs(Date.now() - at) > STALE_MS) return;
        if (step === 'firstRender') {
            if (current && current.firstToken !== undefined) stamp(current, 'firstRender', at);
        } else {
            mark('screen', { [step]: at });
        }
    });
}

module.exports = { setupLatencyIpc, mark, start, take, begin, stamp, finish, percentile, formatTrace, formatSummary };
