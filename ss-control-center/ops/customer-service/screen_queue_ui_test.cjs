/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const req = require('node:module').createRequire(process.argv[2]);
const React = req('react');
const { act, create } = req('react-test-renderer');
const Panel = req(process.argv[2]).default;

global.IS_REACT_ACT_ENVIRONMENT = true;
global.window = new EventTarget();

let data = {
  state: 'unknown',
  stale: true,
  lastSuccessfulCheckAt: null,
  reason: 'No snapshot yet',
  metrics: { unread: null, responseNeeded: null, overSla: null, reportedUnresolved: null },
  threads: [],
};
let failed = false;
global.fetch = async () => {
  if (failed) throw Error('unavailable');
  return { ok: true, json: async () => data };
};

const text = (n) =>
  typeof n === 'string' ? n : n?.children?.map(text).join('') || '';

(async () => {
  let ui;
  await act(async () => {
    ui = create(React.createElement(Panel));
  });

  // Unknown/stale never shows 0.
  assert.match(text(ui.toJSON()), /Seller Central cross-check/);
  assert.match(text(ui.toJSON()), /Count: unverified/);
  assert.doesNotMatch(text(ui.toJSON()), /Count: 0/);
  assert.match(text(ui.toJSON()), /No snapshot yet/);

  // Fresh snapshot shows state, time, and count.
  data = {
    ...data,
    state: 'fresh',
    stale: false,
    reason: null,
    lastSuccessfulCheckAt: new Date().toISOString(),
    metrics: { unread: 0, responseNeeded: 2, overSla: 2, reportedUnresolved: 1 },
  };
  await act(async () => window.dispatchEvent(new Event('cs-mail-refresh')));
  assert.match(text(ui.toJSON()), /Fresh/);
  assert.match(text(ui.toJSON()), /Count: 2/);
  assert.doesNotMatch(text(ui.toJSON()), /Last snapshot: Never/);

  // Partial read surfaces partial coverage and error note.
  data = {
    ...data,
    readStatus: 'partial',
    coverage: { read: 1, expected: 2 },
    errors: [{ account: 'Salutem Solutions', error: 'Thread 2 identity unreadable' }],
  };
  await act(async () => window.dispatchEvent(new Event('cs-mail-refresh')));
  assert.match(text(ui.toJSON()), /Partial screen read: 1 of 2/);
  assert.match(text(ui.toJSON()), /Thread 2 identity unreadable/);

  // Stale snapshot reverts count to unverified and states reason out loud.
  data = {
    ...data,
    readStatus: 'ok',
    state: 'stale',
    stale: true,
    reason: 'Snapshot expired (>60m)',
    metrics: { unread: null, responseNeeded: null, overSla: null, reportedUnresolved: null },
  };
  await act(async () => window.dispatchEvent(new Event('cs-mail-refresh')));
  assert.match(text(ui.toJSON()), /Stale/);
  assert.match(text(ui.toJSON()), /Snapshot expired/);
  assert.match(text(ui.toJSON()), /Count: unverified/);
  assert.doesNotMatch(text(ui.toJSON()), /Count: 0/);

  // API outage says unavailable, keeps count unverified, and retains last good snapshot time.
  failed = true;
  await act(async () => window.dispatchEvent(new Event('cs-mail-refresh')));
  assert.match(text(ui.toJSON()), /Screen source unavailable/);
  assert.match(text(ui.toJSON()), /Count: unverified/);
  assert.doesNotMatch(text(ui.toJSON()), /Last snapshot: Never/);

  await act(async () => ui.unmount());
  console.log(
    'PASS: compact Seller Central cross-check unknown/fresh/partial/stale/outage, no fake zeros, last snapshot retained'
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
