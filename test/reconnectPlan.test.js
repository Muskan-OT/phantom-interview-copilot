const test = require('node:test');
const assert = require('node:assert/strict');
const { backoffDelay, ReconnectPlan, WINDOW_MS } = require('../src/utils/reconnectPlan');

test('backoff doubles from 1s and caps at 15s', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 10].map(backoffDelay), [1000, 2000, 4000, 8000, 15000, 15000, 15000]);
});

// Simulates the loop: wait the planned delay, the attempt fails instantly, ask for the next one.
function runUntilGiveUp(plan, clock) {
    const delays = [];
    for (let step = plan.next(); step; step = plan.next()) {
        delays.push(step.delayMs);
        clock.t += step.delayMs;
    }
    return delays;
}

test('plan keeps retrying for two minutes, then gives up', () => {
    const clock = { t: 0 };
    const plan = new ReconnectPlan({ now: () => clock.t });
    const delays = runUntilGiveUp(plan, clock);
    assert.deepEqual(delays.slice(0, 5), [1000, 2000, 4000, 8000, 15000]);
    assert.equal(
        delays.reduce((a, b) => a + b, 0),
        WINDOW_MS,
        'the last delay is shortened so the final attempt lands exactly at the 2-minute mark'
    );
    assert.equal(plan.next(), null);
});

test('time spent inside attempts counts toward the window', () => {
    const clock = { t: 0 };
    const plan = new ReconnectPlan({ now: () => clock.t });
    plan.next();
    clock.t += 119500; // e.g. a hung handshake
    assert.deepEqual(plan.next(), { attempt: 2, delayMs: 500 });
    clock.t += 500;
    assert.equal(plan.next(), null);
});

test('start() restarts the window and the attempt count ("Reconnect now" after giving up)', () => {
    const clock = { t: 0 };
    const plan = new ReconnectPlan({ now: () => clock.t });
    runUntilGiveUp(plan, clock);
    plan.start();
    assert.deepEqual(plan.next(), { attempt: 1, delayMs: 1000 });
});
