// T3: end-to-end tests that launch the real app through Playwright's Electron support. Run: npm run test:e2e
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
    testDir: 'e2e',
    timeout: 120000,
    workers: 1,
    reporter: 'list',
});
