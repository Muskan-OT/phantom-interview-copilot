const test = require('node:test');
const assert = require('node:assert');
const { isAllowedExternalUrl } = require('./externalLinks');

test('open-external allows only https links to the listed sites (S2)', () => {
    for (const ok of [
        'https://platform.openai.com/api-keys',
        'https://console.anthropic.com/settings/keys',
        'https://github.com/muneebanwar69/phantom-interview-copilot/releases',
        'https://forms.gle/1JPoh81mUPkJMvje7',
        'https://ollama.com/download',
    ]) {
        assert.ok(isAllowedExternalUrl(ok), ok);
    }
    for (const bad of [
        'http://platform.openai.com/api-keys',
        'file:///C:/Windows/System32/calc.exe',
        'javascript:alert(1)',
        'ms-settings:privacy',
        'https://evil.example/',
        'https://platform.openai.com.evil.example/',
        'https://platform.openai.com@evil.example/',
        'https://evil.example/?u=https://github.com',
        'not a url',
        '',
        null,
        { href: 'https://github.com' },
    ]) {
        assert.ok(!isAllowedExternalUrl(bad), String(bad));
    }
});
