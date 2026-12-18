const test = require('node:test');
const assert = require('node:assert');
const { Anthropic } = require('@anthropic-ai/sdk');
const { describeClaudeError, checkClaudeKey } = require('./claude');

test('Claude failures are described in plain words with what to do (U2)', () => {
    const api = (status, message) => Anthropic.APIError.generate(status, { type: 'error', error: { message } }, message, new Headers());
    assert.match(describeClaudeError(api(401, 'invalid x-api-key')), /rejected the Claude API key\. Check the Claude key/);
    assert.match(
        describeClaudeError(api(400, 'Your credit balance is too low to access the Anthropic API.')),
        /out of credit\. Add credit at console\.anthropic\.com/
    );
    assert.match(describeClaudeError(api(429, 'rate_limit_error')), /rate limit reached\. Wait/);
    assert.match(describeClaudeError(api(529, 'Overloaded')), /having trouble \(error 529\)/);
    assert.match(describeClaudeError(new Anthropic.APIConnectionError({ message: 'Connection error.' })), /Could not reach Claude/);
    assert.strictEqual(describeClaudeError(new Error('plain')), 'plain');
});

test('a Claude key is checked with one models lookup (B10)', async t => {
    const realFetch = globalThis.fetch;
    t.after(() => (globalThis.fetch = realFetch));
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), key: new Headers(init.headers).get('x-api-key') });
        if (new Headers(init.headers).get('x-api-key') === 'good-key') return Response.json({ data: [], has_more: false });
        return Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 });
    };
    assert.strictEqual(await checkClaudeKey('good-key'), null);
    assert.match(await checkClaudeKey('bad-key'), /rejected the Claude API key/);
    assert.deepStrictEqual(
        calls.map(c => [new URL(c.url).pathname, c.key]),
        [
            ['/v1/models', 'good-key'],
            ['/v1/models', 'bad-key'],
        ],
        'one call per check, no retries'
    );
});
