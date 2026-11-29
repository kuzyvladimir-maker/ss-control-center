/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const req = require('node:module').createRequire(process.argv[2]);
const React = req('react');
const { act, create } = req('react-test-renderer');
const OpenCasesPanel = req(process.argv[2]).default;

global.IS_REACT_ACT_ENVIRONMENT = true;
global.window = new EventTarget();
global.window.location = { href: 'http://localhost/customer-hub', pathname: '/customer-hub', search: '', hash: '' };
global.window.history = {
  pushState(_state, _title, url) {
    const parsed = new URL(url, 'http://localhost');
    global.window.location.href = parsed.href;
    global.window.location.pathname = parsed.pathname;
    global.window.location.search = parsed.search;
  },
};

const now = Date.now();
const isoOffsetHours = (h) => new Date(now + h * 3_600_000).toISOString();

let data = {
  source: 'amazon_mail',
  state: 'unknown',
  stale: true,
  reason: 'Mail check has not succeeded in over 45 minutes',
  lastScanAt: null,
  generatedAt: new Date(now).toISOString(),
  metrics: { responseNeeded: null, overSla: null, dueUnder6h: null, aged: 0 },
  notIngested: [],
  errors: [],
  messages: [],
  total: null,
};

global.fetch = async () => ({ ok: true, json: async () => data });
const text = (n) =>
  typeof n === 'string' ? n : n?.children?.map(text).join('') || '';

(async () => {
  let ui;
  await act(async () => {
    ui = create(React.createElement(OpenCasesPanel));
  });

  // 1. Stale state shows reason prominently instead of a fake zero.
  assert.match(text(ui.toJSON()), /Unverified/);
  assert.match(text(ui.toJSON()), /Mail check has not succeeded in over 45 minutes/);
  assert.doesNotMatch(text(ui.toJSON()), /All waiting \(0\)/);

  // 2. Fresh queue: sorted by deadline, live countdowns, Telegram link, evidence badges,
  //    collapsed >7d aged group, notIngested warning, and 1-click case open.
  data = {
    source: 'amazon_mail',
    state: 'fresh',
    stale: false,
    reason: null,
    lastScanAt: new Date(now).toISOString(),
    generatedAt: new Date(now).toISOString(),
    metrics: { responseNeeded: 2, overSla: 1, dueUnder6h: 1, aged: 1 },
    notIngested: [
      { order: '112-9999999-8888888', buyer: 'Missing Buyer', lastMessageAt: isoOffsetHours(-1) },
    ],
    errors: [],
    messages: [
      {
        id: 'msg-soon',
        buyer: 'Soon Buyer',
        order: '114-2222222-2222222',
        storeIndex: 1,
        receivedAt: isoOffsetHours(-20),
        deadline: isoOffsetHours(4),
        hoursLeft: 4,
        overSla: false,
        urgency: 'due_soon',
        urgencyFlags: ['due_soon'],
        aged: false,
        mail: 'awaiting',
        screenCheck: 'listed',
        cardStatus: 'PUBLISHED',
        cardId: 'card-2',
        sendTaskStatus: null,
        telegramLink: 'https://t.me/c/3924739153/42',
      },
      {
        id: 'msg-overdue',
        buyer: 'Overdue Buyer',
        order: '114-1111111-1111111',
        storeIndex: 1,
        receivedAt: isoOffsetHours(-98),
        deadline: isoOffsetHours(-74),
        hoursLeft: -74,
        overSla: true,
        urgency: 'overdue',
        urgencyFlags: ['overdue', 'no_card'],
        aged: false,
        mail: 'awaiting',
        screenCheck: 'unknown',
        cardStatus: null,
        cardId: null,
        sendTaskStatus: null,
        telegramLink: null,
      },
      {
        id: 'msg-aged',
        buyer: 'Aged Buyer',
        order: '114-3333333-3333333',
        storeIndex: 1,
        receivedAt: isoOffsetHours(-240),
        deadline: isoOffsetHours(-216),
        hoursLeft: -216,
        overSla: true,
        urgency: 'overdue',
        urgencyFlags: ['overdue'],
        aged: true,
        mail: 'awaiting',
        screenCheck: 'not_listed',
        cardStatus: 'APPROVED',
        cardId: 'card-3',
        sendTaskStatus: 'QUEUED',
        telegramLink: null,
      },
    ],
    total: 2,
  };

  const refreshBtn = () =>
    ui.root.findAllByType('button').find((b) => text(b).includes('Refresh queue'));
  await act(async () => refreshBtn().props.onClick());

  const fullText = text(ui.toJSON());
  assert.match(fullText, /overdue by 74 h/);
  assert.match(fullText, /4 h left/);
  assert.match(fullText, /in mail, not ingested by the hub/);
  assert.match(fullText, /Missing Buyer/);
  assert.match(fullText, /Mail: awaiting/);
  assert.match(fullText, /SC: listed/);

  // Sorted by deadline: Overdue Buyer appears before Soon Buyer in primary tbody.
  const activeRows = ui.root.findAllByType('tbody')[0].findAllByType('tr');
  assert.equal(activeRows.length, 2);
  assert.match(text(activeRows[0]), /Overdue Buyer/);
  assert.match(text(activeRows[1]), /Soon Buyer/);

  // Telegram link present on Soon Buyer row.
  const tgLinks = ui.root.findAllByType('a').filter((a) => a.props.href === 'https://t.me/c/3924739153/42');
  assert.equal(tgLinks.length, 1);

  // Aged group is collapsed by default with exact label.
  const details = ui.root.findAllByType('details');
  assert.equal(details.length, 1);
  assert.ok(!details[0].props.open);
  assert.match(text(details[0]), /Older than 7 days — check in Seller Central \(1\)/);

  // Clicking a row opens the case (?message=<id>).
  await act(async () => activeRows[0].props.onClick());
  assert.equal(global.window.location.search, '?message=msg-overdue');

  await act(async () => ui.unmount());
  console.log(
    'PASS: open cases stale guard, deadline sorting, live countdowns, Telegram link, notIngested warning, collapsed aged group, and 1-click case open'
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
