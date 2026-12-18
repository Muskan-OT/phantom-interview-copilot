// C4: a small rule set for real mistakes (undefined names, dead code, unreachable code); style is Prettier's job.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
    { ignores: ['src/assets/**', 'out/**', 'node_modules/**'] },
    js.configs.recommended,
    {
        files: ['**/*.js'],
        languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: { ...globals.node } },
        rules: {
            'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
            'no-empty': ['error', { allowEmptyCatch: true }],
        },
    },
    {
        // Page code: Lit components and helpers load as ES modules in the sandboxed window.
        files: ['src/components/**/*.js', 'src/utils/safeMarkdown.js', 'src/utils/sessionMarkdown.js', 'src/utils/version.js'],
        languageOptions: { sourceType: 'module', globals: { ...globals.browser, phantom: 'readonly' } },
    },
    {
        // Page code loaded as classic scripts; the overlay also uses Monaco's AMD loader.
        files: ['src/utils/renderer.js', 'src/coding-overlay.js'],
        languageOptions: { sourceType: 'script', globals: { ...globals.browser, require: 'readonly', monaco: 'readonly' } },
    },
    // The preload runs in the page's renderer, beside the page in its own world.
    { files: ['src/preload.js'], languageOptions: { globals: { window: 'readonly' } } },
    // Runs on the audio thread (L7).
    {
        files: ['src/utils/pcmChunker.worklet.js'],
        languageOptions: { sourceType: 'module', globals: { AudioWorkletProcessor: 'readonly', registerProcessor: 'readonly' } },
    },
    // Playwright tests: Node code that also passes callbacks to run in the page.
    { files: ['e2e/**/*.js'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
];
