/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const Module = require('node:module');
const req = Module.createRequire(process.argv[2]);
const React = req('react');
const { act, create } = req('react-test-renderer');

const oldLoad = Module._load;
const passthrough = (p) => React.createElement('div', null, p?.children);
Module._load = function (id, ...args) {
  if (id === 'next/link') return (p) => React.createElement('a', p);
  if (id === '@/components/ui/dialog') {
    return {
      Dialog: ({ open, children }) => (open ? React.createElement('div', null, children) : null),
      DialogContent: passthrough,
      DialogHeader: passthrough,
      DialogTitle: passthrough,
      DialogDescription: passthrough,
    };
  }
  return oldLoad.call(this, id, ...args);
};

const HubStatsCards = req(process.argv[2]).default;
const MessageDetail = req(process.argv[3]).default;

global.IS_REACT_ACT_ENVIRONMENT = true;
global.window = new EventTarget();
let copiedText = '';
Object.defineProperty(global, 'navigator', {
  configurable: true,
  value: {
    clipboard: {
      writeText: async (val) => {
        copiedText = val;
      },
    },
  },
});

let statsPayload = {
  responseNeeded: null,
  overSla: null,
  dueUnder6h: null,
  urgentMessages: null,
  activeAtoz: null,
  activeChargebacks: null,
  newFeedback: null,
  queue: { stale: true, reason: 'Mail stale' },
  metadata: {
    atoz: { storedTotal: 0, definition: 'Not verified: legacy' },
    chargebacks: { storedTotal: 0, definition: 'Not verified: legacy' },
    feedback: { storedTotal: 0, definition: 'Not verified: legacy' },
  },
  errors: {},
};

let transportEnabled = false;
let sendEndpointCalled = false;

global.fetch = async (url) => {
  if (url.includes('/send')) {
    sendEndpointCalled = true;
    return { ok: false, status: 422, json: async () => ({ error: 'disabled' }) };
  }
  if (url.includes('/api/customer-hub/stats')) {
    return { ok: true, json: async () => statsPayload };
  }
  if (url.includes('/api/customer-hub/executions')) {
    return { ok: true, json: async () => ({ transportEnabled, blocker: null, tasks: [] }) };
  }
  if (url.includes('/api/customer-hub/messages/')) {
    return {
      ok: true,
      json: async () => ({
        message: {
          id: 'case-1',
          storeName: 'Salutem Solutions',
          amazonOrderId: '114-7777777-8888888',
          customerName: 'Alice',
          status: 'ANALYZED',
          receivedAt: new Date().toISOString(),
          customerMessage: 'Where is my package?',
          suggestedResponse: 'Hello Alice, your package is arriving tomorrow.',
        },
        history: [],
      }),
    };
  }
  return { ok: true, json: async () => ({}) };
};

const text = (n) =>
  typeof n === 'string' ? n : n?.children?.map(text).join('') || '';

(async () => {
  // 1. KPI cards: stale never shows 0; manual tiles say "No data source" (never "Not verified" or "0").
  const selectedFilters = [];
  const selectedTabs = [];
  let kpiUi;
  await act(async () => {
    kpiUi = create(
      React.createElement(HubStatsCards, {
        onQueueFilterSelect: (f) => selectedFilters.push(f),
        onCardClick: (t) => selectedTabs.push(t),
      })
    );
  });

  const staleText = text(kpiUi.toJSON());
  assert.match(staleText, /Awaiting reply/);
  assert.match(staleText, /Overdue/);
  assert.match(staleText, /Due in under 6 h/);
  assert.match(staleText, /Stale source/);
  assert.match(staleText, /No data source/);
  assert.doesNotMatch(staleText, /not verified/i);

  // Fresh stats numbers and filter drill-down clicks.
  statsPayload = {
    ...statsPayload,
    responseNeeded: 5,
    overSla: 2,
    dueUnder6h: 1,
    urgentMessages: 3,
    queue: { stale: false, reason: null },
  };
  await act(async () => window.dispatchEvent(new Event('cs-mail-refresh')));
  const freshText = text(kpiUi.toJSON());
  assert.match(freshText, /5/);
  assert.match(freshText, /2/);
  assert.match(freshText, /1/);
  assert.doesNotMatch(freshText, /not verified/i);

  const buttons = kpiUi.root.findAllByType('button');
  await act(async () => buttons.find((b) => text(b).includes('Overdue')).props.onClick());
  await act(async () => buttons.find((b) => text(b).includes('Due in under 6 h')).props.onClick());
  await act(async () => buttons.find((b) => text(b).includes('A-to-Z claims')).props.onClick());
  assert.deepEqual(selectedFilters, ['overdue', 'due_under_6h']);
  assert.deepEqual(selectedTabs, ['atoz']);
  await act(async () => kpiUi.unmount());

  // 2. MessageDetail: Copy reply + executions explanation (sending off vs sending on), no Send to buyer.
  let detailUi;
  await act(async () => {
    detailUi = create(
      React.createElement(MessageDetail, { messageId: 'case-1', onClose() {} })
    );
  });
  const offText = text(detailUi.toJSON());
  assert.match(offText, /Copy reply/);
  assert.match(
    offText,
    /Send this text in Seller Central; the hub closes the case when Amazon's confirmation arrives/
  );
  assert.doesNotMatch(offText, /Send to buyer/);
  assert.doesNotMatch(offText, /Process next/);

  const copyBtn = detailUi.root
    .findAllByType('button')
    .find((b) => text(b).includes('Copy reply'));
  await act(async () => copyBtn.props.onClick());
  assert.equal(copiedText, 'Hello Alice, your package is arriving tomorrow.');
  assert.equal(sendEndpointCalled, false);

  transportEnabled = true;
  await act(async () => {
    detailUi.update(
      React.createElement(MessageDetail, { messageId: 'case-2', onClose() {} })
    );
  });
  assert.match(
    text(detailUi.toJSON()),
    /After approval the VPS agent sends it and confirms/
  );
  await act(async () => detailUi.unmount());

  console.log(
    'PASS: KPI tiles (stale guard, drill-down filters, plain No data source) and MessageDetail (Copy reply, executions off/on text, no Send to buyer)'
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
