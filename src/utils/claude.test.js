const test = require('node:test');
const assert = require('node:assert');
const { Anthropic } = require('@anthropic-ai/sdk');
const { describeClaudeError } = require('./claude');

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
