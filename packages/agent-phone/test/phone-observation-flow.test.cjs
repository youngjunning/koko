const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createPhoneObservationFlow } = require('../dist');

test('requires a fresh frame when a live action target changes', async () => {
  const flow = createPhoneObservationFlow({
    liveFrames: true,
    capture: async () => 'fresh-frame',
    assertActive: async () => {},
    identify: async () => 2,
    targetUnchanged: (_before, _after, target) => target.x === 12,
  });
  assert.equal(flow.hasObservation(), false);
  flow.markObserved();
  assert.equal(flow.hasObservation(), true);
  assert.equal(await flow.changedBeforeAction(1, { action: 'tap', x: 12, y: 40 }), undefined);
  assert.equal(await flow.changedBeforeAction(1, { action: 'tap', isQuery: true, x: 12, y: 40 }), 'fresh-frame');
  assert.equal(await flow.changedBeforeAction(1, { action: 'swipe', x: 12, y: 40 }), 'fresh-frame');
  flow.invalidate();
  assert.equal(flow.hasObservation(), false);
});
