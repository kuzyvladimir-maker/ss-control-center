/* eslint-disable @typescript-eslint/no-require-imports */
// Run against the esbuild bundle with React/react-test-renderer 19 installed in its directory.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const req = createRequire(process.argv[2]);
const React = req('react');
const { act, create } = req('react-test-renderer');
const Panel = req(process.argv[2]).default;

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

const date = new Date().toISOString();
const thread = (buyer, status, messageId = null) => ({
  account: 'test@example.com',
  buyer,
  thread: buyer,
  date,
  lastMessageAt: date,
  lastSender: status === 'sent' ? 'seller' : 'buyer',
  status,
  messageId,
  order: '114-0000000-0000001',
  cardStatus: null,
  mailLink: 'https://mail.google.com',
  stale: false,
  messages: [{ id: buyer, date, sender: 'buyer', text: 'Test buyer message' }],
});

let data = {
  stale: false,
  historyAvailable: true,
  lookbackDays: 30,
  lastSuccessfulCheckAt: date,
  accounts: [],
  threads: [
    thread('Answered', 'sent', 'msg-answered-1'),
    thread('Ignored', 'resolved', null),
  ],
};
let fail = false;
let reads = 0;
global.fetch = async (url, options) => {
  if (url.includes('mail-refresh')) {
    return {
      ok: !fail,
      status: fail ? 503 : 200,
      json: async () =>
        fail
          ? { error: 'Worker unavailable' }
          : { id: 'job', status: options?.method === 'POST' ? 'pending' : 'completed' },
    };
  }
  reads++;
  return { ok: true, json: async () => data };
};

const text = (node) =>
  typeof node === 'string' ? node : node?.children?.map(text).join('') || '';

(async () => {
  let ui;
  await act(async () => {
    ui = create(React.createElement(Panel));
  });
  const button = (prefix) =>
    ui.root.findAllByType('button').find((b) => text(b).startsWith(prefix));

  assert.match(text(ui.toJSON()), /Amazon mail history/);
  assert.match(text(ui.toJSON()), /All \(2\)/);
  await act(async () => button('Sent (').props.onClick());
  assert.equal(ui.root.findAllByType('tbody')[0].findAllByType('tr').length, 1);

  // Expanding inline messages does not navigate away, while clicking a row with messageId opens the case.
  await act(async () =>
    button('View messages').props.onClick({ stopPropagation() {} })
  );
  assert.match(text(ui.toJSON()), /Test buyer message/);
  assert.equal(global.window.location.search, '');

  const sentRow = ui.root.findAllByType('tbody')[0].findAllByType('tr')[0];
  await act(async () => sentRow.props.onClick());
  assert.equal(global.window.location.search, '?message=msg-answered-1');

  // Row without messageId does not change URL when clicked.
  global.window.location.search = '';
  await act(async () => button('Resolved (').props.onClick());
  const resolvedRow = ui.root.findAllByType('tbody')[0].findAllByType('tr')[0];
  assert.match(text(resolvedRow), /Ignored/);
  await act(async () => resolvedRow.props.onClick());
  assert.equal(global.window.location.search, '');

  // Refresh failure & recovery.
  fail = true;
  await act(async () => button('Refresh mail history').props.onClick());
  assert.match(text(ui.toJSON()), /Worker unavailable/);

  fail = false;
  const before = reads;
  await act(async () => button('Refresh mail history').props.onClick());
  assert.ok(reads > before);
  assert.match(text(ui.toJSON()), /Mail checked successfully/);

  // Unpublished history does not fake an empty queue.
  data = { ...data, historyAvailable: false, threads: [] };
  await act(async () => window.dispatchEvent(new Event('cs-mail-refresh')));
  assert.match(text(ui.toJSON()), /empty archive does not mean there are no conversations/);

  await act(async () => ui.unmount());
  console.log(
    'PASS: mail history filters, inline messages, row case navigation via messageId, refresh failure/recovery, and no fake empty archive'
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
