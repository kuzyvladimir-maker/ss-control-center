#!/usr/bin/env python3
"""Deterministic helper for one owner-approved Amazon buyer reply (queue kind: cs-reply).

Usage: cs_reply_exec.py <hubTaskId> <step> [flags]
Steps, strictly in order: preflight -> focus -> locate -> precheck -> fill -> send -> verify -> report.
Read-only extras: shot, scroll N, status.

Only the Salutem VPS through scripts/ss_hands.sh (tailnet RDP, screen lease of the queue task
vpsq-cs-<hubTaskId>). No DOM/CDP, no credentials, no Chrome debugging dialogs.

Safety contract (durable state file .state/cs-reply/<hubTaskId>.json, fsync'd):
- The reply text is the exact approved body from body_file; sha256 must equal body_sha256.
  It goes in by clipboard paste and is checked by clipboard read-back (CRLF normalised).
- `send` is refused unless state == filled with a matching read-back hash, the mode is live
  (task exec_mode AND state mode AND no --dry-run/--stop-before-send), and no send was ever
  clicked for this hub task (current state or archived attempts). `sendClickedAt` is written
  BEFORE the click; after that `send` is refused forever. An unknown result is never retried:
  only `verify` (read-only) and `report` remain.
- Modes: dry-run (fill then clear the field, never send; the default when exec_mode is
  missing), stop-before-send (fill and leave the text for the owner), live.
Exit codes: 0 ok, 2 blocked (safe stop), 3 refused by the state machine, 4 send outcome unknown.
"""
import argparse
import contextlib
import csv
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(os.environ.get('CS_REPLY_WS', '/root/.openclaw/workspace'))
SCRIPTS = ROOT / 'scripts'
QUEUE = Path(os.environ.get('VPS_QUEUE_DIR', str(ROOT / 'memory/vps_queue/tasks')))
STATE_DIR = ROOT / '.state/cs-reply'
EVIDENCE = ROOT / 'data/cs-reply'
INBOX = 'https://sellercentral.amazon.com/messaging/inbox'
HUB = 'https://salutemsolutions.info/api/mcp'
VPS = 'salutem-vps'
MODES = ('dry-run', 'stop-before-send', 'live')
PRE_SEND = ('preflight', 'focus', 'locate', 'precheck')
POST_FILL = ('filling', 'filled', 'held', 'fill_failed', 'dry_run_complete', 'send_clicked',
             'send_click_done', 'verified', 'verify_failed', 'already_sent')
MAX_PHASE_ATTEMPTS = 3
ORDER_RE = re.compile(r'\b\d{3}-\d{7}-\d{7}\b')
# Default points of the pinned 1366x768 inbox layout (screenshots 2026-11-19 / 2026-11-23).
SEARCH_AT = (196, 224)
RESULT_AT = (240, 490)
NEUTRAL_X = 800          # blank part of the thread header row, right of "See all communication"
FIELD_FROM_SEND = (-338, -79)   # reply textarea centre relative to the Send button
SEND_REGION = (870, 380, 1105, 728)
WRITE_REGION = (365, 300, 1105, 728)
HEADER_REGION = (365, 150, 1105, 480)
SEARCH_BOX = (92, 210, 304, 238)
SEARCH_REGION = (0, 180, 700, 330)
LIST_REGION = (130, 400, 480, 728)
VERIFY_FRESH_SECONDS = 55 * 60


class Blocked(Exception):
    """Safe stop: nothing irreversible happened in this step."""


class Refused(Exception):
    """The state machine forbids this step."""


class HubError(Exception):
    pass


def now_iso():
    return dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


def sha256(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode('utf-8')).hexdigest()


def norm_nl(text):
    return text.replace('\x00', '').replace('\r\n', '\n').replace('\r', '\n')


def norm_ws(text):
    return re.sub(r'\s+', ' ', norm_nl(text)).strip()


def env_file(path):
    return {k.strip(): v.strip().strip('"\'') for line in Path(path).read_text().splitlines()
            if '=' in line and not line.lstrip().startswith('#') for k, v in [line.split('=', 1)]}


# ---------------------------------------------------------------- queue task file
def parse_task(path):
    text = Path(path).read_text()
    m = re.match(r'---\n(.*?)\n---\n(.*)', text, re.S)
    if not m:
        raise Blocked('queue task file has no frontmatter')
    fm = {}
    for line in m.group(1).splitlines():
        k, _, v = line.partition(':')
        fm[k.strip()] = v.split('#')[0].strip().strip('"')
    return fm


def task_path(hub):
    return QUEUE / f'cs-{hub}.md'


def load_task(hub):
    p = task_path(hub)
    if not p.exists():
        raise Blocked(f'queue task {p.name} not found')
    fm = parse_task(p)
    if fm.get('kind') != 'cs-reply' or fm.get('hub_task_id') != hub:
        raise Blocked('queue task is not the cs-reply task of this hub id')
    if fm.get('store_index') != '1':
        raise Blocked('store_index must be 1 (Salutem Solutions)')
    if not ORDER_RE.fullmatch(fm.get('order_id', '')):
        raise Blocked('order_id missing or malformed')
    if not re.fullmatch(r'[0-9a-f]{64}', fm.get('body_sha256', '')):
        raise Blocked('body_sha256 missing or malformed')
    bf = Path(fm.get('body_file', ''))
    bf = bf if bf.is_absolute() else ROOT / bf
    try:
        raw = bf.read_bytes()
    except OSError:
        raise Blocked('body_file unreadable')
    if sha256(raw) != fm['body_sha256']:
        raise Blocked('body_file hash differs from body_sha256; text is not the approved one')
    fm['_body'] = raw.decode('utf-8')
    if not fm['_body'].strip():
        raise Blocked('approved body is empty')
    return fm


def claim_token_file(hub):
    return STATE_DIR / f'{hub}.claim'


def save_claim_token(hub, token):
    """The hub issues one token per claim (cs_task_claim); every report must carry it."""
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    p = claim_token_file(hub)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(token)


def claim_token(hub):
    try:
        return claim_token_file(hub).read_text().strip() or None
    except OSError:
        return None


def complete(hub, outcome, result, error=None):
    """cs_task_complete for the current claim of this hub task."""
    args = {'task_id': hub, 'outcome': outcome, 'result': result}
    token = claim_token(hub)
    if token:
        args['claim_token'] = token
    if error:
        args['error'] = error
    return mcp_call('cs_task_complete', args)


def task_mode(fm):
    m = fm.get('exec_mode', '')
    return m if m in MODES else 'dry-run'


def tighter(*modes):
    return min((m for m in modes if m in MODES), key=MODES.index)


# ---------------------------------------------------------------- durable state
def state_file(hub):
    return STATE_DIR / f'{hub}.json'


def archived_states(hub):
    return sorted(STATE_DIR.glob(f'{hub}.attempt-*.json'))


def new_state(hub):
    return {'hubTaskId': hub, 'state': 'new', 'done': [], 'attempts': {}, 'history': [], 'typed': False}


def load_state(hub):
    try:
        return json.loads(state_file(hub).read_text())
    except FileNotFoundError:
        return new_state(hub)


def save_state(st):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    path = state_file(st['hubTaskId'])
    tmp = path.with_name(path.name + '.tmp')
    with open(tmp, 'w') as f:
        f.write(json.dumps(st, ensure_ascii=False, indent=1))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    fd = os.open(str(STATE_DIR), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def record(st, state, **detail):
    st['state'] = state
    st['history'].append({'at': now_iso(), 'state': state, **detail})
    save_state(st)


def ever_clicked(hub):
    paths = [state_file(hub), *archived_states(hub)]
    for p in paths:
        try:
            if json.loads(p.read_text()).get('sendClickedAt'):
                return True
        except FileNotFoundError:
            continue
        except ValueError:
            return True  # unreadable journal: assume the worst
    return False


@contextlib.contextmanager
def locked(hub):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with open(STATE_DIR / f'{hub}.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Refused('another cs_reply_exec step for this task is running')
        yield


# ---------------------------------------------------------------- screen / clipboard layer
OWNER = ''


def owner_for(hub):
    return f'vpsq-cs-{hub}'


def run(args, timeout=60, **kw):
    return subprocess.run([str(a) for a in args], capture_output=True, text=True, timeout=timeout,
                          check=True, **kw).stdout


def hands(*args):
    return run(['bash', SCRIPTS / 'ss_hands.sh', *args], timeout=120,
               env={**os.environ, 'SS_SCREEN_OWNER': OWNER})


def sleep(seconds):
    time.sleep(seconds)


def clip_set(text):
    # xclip forks to serve the selection: no pipes may stay open or run() would wait forever.
    subprocess.run(['xclip', '-selection', 'clipboard', '-i'], input=text.encode('utf-8'),
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=True,
                   env={**os.environ, 'DISPLAY': ':92'})


def clip_get():
    r = subprocess.run(['xclip', '-selection', 'clipboard', '-o'], capture_output=True, timeout=20,
                       env={**os.environ, 'DISPLAY': ':92'})
    return r.stdout.decode('utf-8', errors='replace') if r.returncode == 0 else ''


def ocr_words(shot, region):
    """Words with screen-coordinate boxes; OCR of the upscaled crop, normal and inverted."""
    from PIL import Image, ImageOps
    im = Image.open(shot).convert('L').crop(region)
    im = im.resize((im.width * 2, im.height * 2))
    words = []
    for variant, img in (('n', im), ('i', ImageOps.invert(im))):
        tmp = Path(str(shot) + f'.{variant}.ocr.png')
        img.save(tmp)
        try:
            tsv = run(['tesseract', tmp, 'stdout', '--psm', '11', 'tsv'])
        finally:
            tmp.unlink(missing_ok=True)
        for r in csv.DictReader(io.StringIO(tsv), delimiter='\t', quoting=csv.QUOTE_NONE):
            t = (r.get('text') or '').strip()
            if not t:
                continue
            x, y, w, h = (int(r[k]) // 2 for k in ('left', 'top', 'width', 'height'))
            words.append({'text': t, 'x': region[0] + x, 'y': region[1] + y, 'w': w, 'h': h})
    return words


def clean(word):
    return re.sub(r'[^A-Za-z0-9]', '', word)


def find_label(words, label):
    """Centres of every occurrence of the word sequence `label` (deduplicated)."""
    seq = label.split()
    hits = []
    for w in words:
        if clean(w['text']) != seq[0]:
            continue
        box, cur, ok = [w['x'], w['y'], w['x'] + w['w'], w['y'] + w['h']], w, True
        for part in seq[1:]:
            nxt = [v for v in words if clean(v['text']) == part and abs(v['y'] - cur['y']) <= 8
                   and 0 <= v['x'] - (cur['x'] + cur['w']) <= 30]
            if not nxt:
                ok = False
                break
            cur = nxt[0]
            box = [min(box[0], cur['x']), min(box[1], cur['y']),
                   max(box[2], cur['x'] + cur['w']), max(box[3], cur['y'] + cur['h'])]
        if ok:
            c = ((box[0] + box[2]) // 2, (box[1] + box[3]) // 2)
            if not any(abs(c[0] - h[0]) <= 12 and abs(c[1] - h[1]) <= 12 for h in hits):
                hits.append(c)
    return hits


def session_free():
    from cs_screen_worker import session_free as worker_session_free
    return worker_session_free()


def transport_owner():
    from cs_screen_worker import transport_owner as worker_transport_owner
    return worker_transport_owner()


def queue_task_running(owner):
    from cs_screen_worker import queue_task_running as worker_queue_task_running
    return worker_queue_task_running(owner)


def lease_ok():
    return subprocess.run(['python3', SCRIPTS / 'ss_screen_lease.py', 'check', '--owner', OWNER,
                           '--mode', 'worker'], capture_output=True, timeout=30).returncode == 0


def direct_preflight():
    return run(['python3', SCRIPTS / 'ss_direct_preflight.py'], timeout=90)


def focus_window(folder):
    from cs_screen_worker import focus_default_profile
    return focus_default_profile(folder, INBOX, hands_fn=hands)


# ---------------------------------------------------------------- composite actions
class Ctx:
    def __init__(self, hub, args):
        self.hub, self.args = hub, args
        self.folder = EVIDENCE / hub
        self.folder.mkdir(parents=True, exist_ok=True)
        self.shots = []

    def shot(self, name):
        p = self.folder / f'{dt.datetime.now(dt.timezone.utc).strftime("%H%M%S")}-{name}.png'
        hands('shot', p)
        self.shots.append(str(p))
        return p


def copy_selection():
    """Ctrl+A / Ctrl+C read-back. None = nothing was copied (sentinel survived)."""
    nonce = 'cs-reply-sentinel-' + os.urandom(8).hex()
    clip_set(nonce)
    hands('key', 'ctrl+a')
    hands('key', 'ctrl+c')
    sleep(1.2)
    out = clip_get()
    return None if out == nonce or out == '' else norm_nl(out)


def neutral_point(ctx, shot):
    if ctx.args.neutral_at:
        return ctx.args.neutral_at
    hits = find_label(ocr_words(shot, HEADER_REGION), 'communication')
    if len(hits) != 1:
        raise Blocked('thread header not found on screen; pass --neutral-at X,Y')
    return (NEUTRAL_X, hits[0][1])


def page_text(ctx, shot):
    x, y = neutral_point(ctx, shot)
    hands('click', x, y)
    sleep(0.5)
    text = copy_selection()
    hands('click', x, y)  # clear the page selection
    if not text:
        raise Blocked('page text could not be copied')
    return text


def thread_identity(text, order, buyer):
    orders = sorted(set(ORDER_RE.findall(text)))
    m = re.search(r'([^\n]+?)\s*\W?\s*See all communication', text)
    header = m.group(1).strip() if m else ''
    problems = []
    if 'Salutem Solutions' not in text or 'United States' not in text:
        problems.append('account Salutem Solutions / United States not on page')
    if orders != [order]:
        problems.append(f'order ids on page {orders} != [{order}]')
    b, h = buyer.strip().casefold(), header.casefold()
    match = 'exact' if b and h == b else (
        'first-name' if b and h and h.split()[0] == b.split()[0] else '')
    if not match:
        problems.append(f'thread buyer {header!r} != {buyer!r}')
    return {'orders': orders, 'header': header, 'buyerMatch': match, 'problems': problems}


def open_thread(ctx, fm):
    """Search the order in the inbox and open its thread; returns (page text, identity)."""
    hands('key', 'ctrl+Home')
    sleep(2)
    top = ctx.shot('inbox')
    search_at = ctx.args.search_at
    if not search_at:
        # Zoom-independent: the placeholder label, else the pinned 100% position if it shows
        # the placeholder or a previous order number (verify re-runs the search).
        hits = find_label(ocr_words(top, SEARCH_REGION), 'Enter Order ID')
        box = ' '.join(w['text'] for w in ocr_words(top, SEARCH_BOX))
        if len(hits) == 1:
            search_at = hits[0]
        elif re.search(r'Order|Email|\d{3}-\d{7}', box):
            search_at = SEARCH_AT
        else:
            raise Blocked('order search field not found; pass --search-at X,Y')
    hands('click', *search_at)
    hands('key', 'ctrl+a')
    clip_set(fm['order_id'])
    hands('key', 'ctrl+v')
    hands('key', 'Return')
    sleep(8)
    results = ctx.shot('search')
    result_at = ctx.args.result_at
    if not result_at:
        # The single search result row carries the buyer name; fall back to the pinned row.
        first = (fm.get('buyer_name') or '').split()
        hits = find_label(ocr_words(results, LIST_REGION), first[0]) if first else []
        result_at = hits[0] if len(hits) == 1 else RESULT_AT
    hands('click', *result_at)
    sleep(4)
    thread = ctx.shot('thread')
    text = page_text(ctx, thread)
    ident = thread_identity(text, fm['order_id'], fm.get('buyer_name', ''))
    return text, ident, thread


# ---------------------------------------------------------------- steps
def guard_pre_send(st, phase, hub):
    if ever_clicked(hub):
        raise Refused('Send was already clicked for this task; only verify/report are allowed')
    if st['state'] in POST_FILL or st.get('reported'):
        raise Refused(f'state {st["state"]}: pre-send steps can no longer run')
    n = st['attempts'].get(phase, 0)
    if n >= MAX_PHASE_ATTEMPTS:
        raise Refused(f'{phase} already attempted {n} times')
    st['attempts'][phase] = n + 1
    save_state(st)


def require_done(st, *phases):
    missing = [p for p in phases if p not in st['done']]
    if missing:
        raise Refused('run first: ' + ', '.join(missing))


def mark_done(st, phase, state, **detail):
    # Re-running a phase invalidates everything after it.
    order = list(PRE_SEND)
    st['done'] = [p for p in st['done'] if order.index(p) < order.index(phase)] + [phase]
    st.pop('blockedPhase', None)
    record(st, state, phase=phase, **detail)


def step_preflight(ctx, st, fm):
    guard_pre_send(st, 'preflight', ctx.hub)
    st['mode'] = tighter(task_mode(fm), ctx.args.mode)
    st.update(orderId=fm['order_id'], bodySha256=fm['body_sha256'], claimedAt=fm.get('claimed_at', ''))
    if not lease_ok():
        raise Blocked(f'screen lease {OWNER} is not held (the queue claim takes it)')
    direct_preflight()
    found = transport_owner()
    if found not in (None, OWNER):
        if not found or queue_task_running(found):
            raise Blocked(f'RDP transport owned by {found or "unknown starter"}; no takeover')
        hands('down')  # orphan: we hold the exclusive lease, its starter holds none
    if transport_owner() != OWNER:
        # Only with no transport of ours: our own live xfreerdp would also show as Active.
        # An Active session then is the owner's own RDP — never taken over.
        (ctx.folder / 'quser.txt').write_text(session_free())
        hands('up')
        sleep(5)
    mark_done(st, 'preflight', 'preflight_ok', mode=st['mode'])
    return {'mode': st['mode']}


def step_focus(ctx, st, fm):
    guard_pre_send(st, 'focus', ctx.hub)
    require_done(st, 'preflight')
    shot = focus_window(ctx.folder)
    ctx.shots.append(str(shot))
    mark_done(st, 'focus', 'focused', shot=str(shot))
    return {}


def step_locate(ctx, st, fm):
    guard_pre_send(st, 'locate', ctx.hub)
    require_done(st, 'preflight', 'focus')
    text, ident, thread = open_thread(ctx, fm)
    (ctx.folder / 'locate-page.txt').write_text(text)
    if ident['problems']:
        raise Blocked('thread identity: ' + '; '.join(ident['problems']))
    mark_done(st, 'locate', 'located', identity=ident, shot=str(thread))
    return {'identity': ident}


def step_precheck(ctx, st, fm):
    guard_pre_send(st, 'precheck', ctx.hub)
    require_done(st, 'preflight', 'focus', 'locate')
    thread = ctx.shot('precheck')
    text = page_text(ctx, thread)
    (ctx.folder / 'precheck-page.txt').write_text(text)
    ident = thread_identity(text, fm['order_id'], fm.get('buyer_name', ''))
    if ident['problems']:
        raise Blocked('thread identity changed: ' + '; '.join(ident['problems']))
    body, page = norm_ws(fm['_body']), norm_ws(text)
    if body in page:
        st['done'].append('precheck')
        record(st, 'already_sent', phase='precheck', note='approved text already in the thread; nothing typed')
        return {'alreadySent': True, 'next': 'verify'}
    if body[:120] in page:
        raise Blocked('the start of the approved text is already in the thread; owner must check')
    if 'Processing Response' in text:
        raise Blocked('a reply is still processing in this thread')
    if not ctx.args.thread_reviewed:
        raise Blocked('pass --thread-reviewed only after the thread screenshot shows the buyer message last')
    mark_done(st, 'precheck', 'prechecked', shot=str(thread))
    return {}


def locate_send(ctx, shot):
    if ctx.args.send_at:
        x, y = ctx.args.send_at
        crop = ocr_words(shot, (x - 26, y - 12, x + 26, y + 12))
        texts = [clean(w['text']) for w in crop]
        if 'Send' not in texts or any(t in ('Resolve', 'Report', 'Refund') for t in texts):
            raise Blocked(f'no Send label at {x},{y}')
        return (x, y)
    hits = find_label(ocr_words(shot, SEND_REGION), 'Send')
    if len(hits) != 1:
        raise Blocked(f'Send button not found exactly once ({len(hits)}); pass --send-at X,Y')
    x, y = hits[0]
    near = [clean(w['text']) for w in ocr_words(shot, (x - 26, y - 12, x + 26, y + 12))]
    if any(t in ('Resolve', 'Report', 'Refund') for t in near):
        raise Blocked('Send label is too close to another button')
    return hits[0]


def clear_field(field):
    hands('click', *field)
    hands('key', 'ctrl+a')
    hands('key', 'Delete')
    sleep(0.5)
    return copy_selection() is None


def step_fill(ctx, st, fm):
    if ever_clicked(ctx.hub):
        raise Refused('Send was already clicked for this task')
    if st['state'] != 'prechecked':
        raise Refused(f'fill needs state prechecked, not {st["state"]}')
    mode = tighter(st.get('mode', 'dry-run'), task_mode(fm), ctx.args.mode)
    before = ctx.shot('before-write')
    if ctx.args.write_at:
        wx, wy = ctx.args.write_at
        if not find_label(ocr_words(before, (wx - 70, wy - 14, wx + 70, wy + 14)), 'Write Message'):
            raise Blocked(f'no "Write Message" label at {wx},{wy}')
    else:
        hits = find_label(ocr_words(before, WRITE_REGION), 'Write Message')
        if not hits:
            # The editor button sits below the fold of the pinned layout: scroll the page once.
            hands('scroll', 5)
            sleep(1.5)
            before = ctx.shot('before-write-scrolled')
            hits = find_label(ocr_words(before, WRITE_REGION), 'Write Message')
        if len(hits) != 1:
            raise Blocked('"Write Message" not found exactly once; scroll or pass --write-at X,Y')
        wx, wy = hits[0]
    hands('click', wx, wy)
    sleep(3)
    editor = ctx.shot('editor')
    send_at = locate_send(ctx, editor)
    field = tuple(ctx.args.field_at or (send_at[0] + FIELD_FROM_SEND[0], send_at[1] + FIELD_FROM_SEND[1]))
    hands('click', *field)
    sleep(0.5)
    if copy_selection() is not None:
        raise Blocked('reply field is not empty or not focused; nothing was pasted')
    # From here text may exist in the reply field: durable before the paste.
    st.update(typed=True, fieldAt=list(field), sendAt=list(send_at))
    record(st, 'filling', phase='fill')
    clip_set(fm['_body'])
    hands('key', 'ctrl+v')
    sleep(1.5)
    back = copy_selection() or ''
    back_sha = sha256(norm_nl(back))
    want_sha = sha256(norm_nl(fm['_body']))
    filled = ctx.shot('filled')
    if back_sha != want_sha:
        cleared = clear_field(field)
        ctx.shot('field-cleared')
        record(st, 'fill_failed', phase='fill', readbackSha=back_sha, cleared=cleared)
        raise Blocked(f'clipboard read-back differs from the approved text; field cleared={cleared}')
    st['readbackSha'] = back_sha
    if mode == 'dry-run':
        record(st, 'filled', phase='fill', readbackSha=back_sha, shot=str(filled))
        cleared = clear_field(field)
        ctx.shot('dry-run-cleared')
        if not cleared:
            record(st, 'fill_failed', phase='fill', note='dry-run field not cleared')
            raise Blocked('dry-run: field could not be cleared; owner must clear it by hand')
        record(st, 'dry_run_complete', phase='fill', cleared=True)
        return {'mode': mode, 'readbackMatches': True, 'cleared': True, 'sendAt': list(send_at)}
    if mode == 'stop-before-send':
        record(st, 'held', phase='fill', readbackSha=back_sha, shot=str(filled),
               note='filled; Send is not clicked in stop-before-send mode')
        return {'mode': mode, 'readbackMatches': True, 'held': True, 'sendAt': list(send_at)}
    record(st, 'filled', phase='fill', readbackSha=back_sha, shot=str(filled))
    return {'mode': mode, 'readbackMatches': True, 'sendAt': list(send_at)}


# Independent review, 2026-11-29: open findings on thread identity, composer focus,
# click-target validation, claim binding and the send permit (see
# docs/wiki/customer-hub-vps-reply-executor-2026-11-29.md). Until they are closed this
# helper cannot click Send in any mode. Flip only together with that note.
SEND_ENABLED = False


def step_send(ctx, st, fm):
    if not SEND_ENABLED:
        raise Refused('send is disabled in this build: review findings of 2026-11-29 are open')
    if st.get('reported') or st.get('report'):
        raise Refused('this attempt was already reported to the hub; it can no longer send')
    if ever_clicked(ctx.hub) or st.get('sendClickedAt'):
        raise Refused('Send was already clicked for this task; never twice')
    mode = tighter(st.get('mode', 'dry-run'), task_mode(fm), ctx.args.mode)
    if mode != 'live':
        raise Refused(f'send is blocked in {mode} mode')
    if st['state'] != 'filled':
        raise Refused(f'send needs state filled, not {st["state"]}')
    want = sha256(norm_nl(fm['_body']))
    if st.get('readbackSha') != want or st.get('bodySha256') != fm['body_sha256']:
        raise Refused('filled text hash does not match the approved body')
    field = tuple(st['fieldAt'])
    hands('click', *field)
    sleep(0.5)
    back = copy_selection() or ''
    if sha256(norm_nl(back)) != want:
        record(st, 'fill_failed', phase='send', note='field changed before Send; not clicked')
        raise Blocked('reply field no longer holds the approved text; Send not clicked')
    shot = ctx.shot('before-send')
    send_at = locate_send(ctx, shot)
    if abs(send_at[0] - st['sendAt'][0]) > 15 or abs(send_at[1] - st['sendAt'][1]) > 15:
        raise Blocked('Send button moved since fill; Send not clicked')
    # Durable BEFORE the click: from here the result is at least UNKNOWN, never retried.
    st['sendClickedAt'] = now_iso()
    record(st, 'send_clicked', phase='send', sendAt=list(send_at))
    try:
        hands('click', *send_at)
    except Exception as error:
        record(st, 'send_clicked', phase='send', clickError=type(error).__name__)
        raise
    record(st, 'send_click_done', phase='send')
    sleep(4)
    ctx.shot('after-send')
    return {'clicked': True}


def step_verify(ctx, st, fm):
    if st['state'] not in ('send_clicked', 'send_click_done', 'already_sent', 'verified', 'verify_failed'):
        raise Refused(f'verify needs a clicked send or already_sent, not {st["state"]}')
    body = norm_ws(fm['_body'])
    reason = 'not checked'
    for i in range(4):
        hands('key', 'ctrl+r')
        sleep(12)
        text, ident, thread = open_thread(ctx, fm)
        (ctx.folder / f'verify-page-{i}.txt').write_text(text)
        page = norm_ws(text)
        processing = 'Processing Response' in text
        visible = body in page
        if ident['problems']:
            reason = 'identity: ' + '; '.join(ident['problems'])
        elif processing:
            reason = 'Processing Response still shown'
        elif not visible:
            reason = 'approved text not visible in the thread after reload'
        else:
            verification = {'source': 'seller_central_screen', 'method': 'clipboard_read', 'storeIndex': 1,
                            'orderId': fm['order_id'], 'bodySha256': fm['body_sha256'],
                            'observedAt': now_iso(), 'sellerMessageVisible': True,
                            'evidenceRef': str(thread), 'processingResponse': False, 'afterReload': True}
            if st.get('sendClickedAt'):
                # The hub closes the buyer's message at the time of OUR Send click, not at the
                # (later) observation, and wants to know the reply stands after the buyer's message:
                # precheck saw the buyer last with this text absent; now the text is there.
                verification['sentAt'] = st['sendClickedAt']
                verification['followsBuyerMessage'] = 'precheck' in st.get('done', [])
            st['verification'] = verification
            record(st, 'verified', phase='verify', occurrences=page.count(body))
            return {'verification': verification, 'occurrences': page.count(body)}
        if not processing:
            break
        sleep(20)
    record(st, 'verify_failed', phase='verify', reason=reason)
    raise Blocked('verify: ' + reason)


# ---------------------------------------------------------------- hub
def http_post(*a, **kw):
    import requests
    return requests.post(*a, **kw)


def hub_token():
    e = env_file(ROOT / '.secrets/cs_scan.env')
    return e.get('JACKIE_API_TOKEN') or e['SSCC_API_TOKEN']


def mcp_call(name, arguments):
    r = http_post(HUB, headers={'Authorization': 'Bearer ' + hub_token(), 'Content-Type': 'application/json',
                                'Accept': 'application/json, text/event-stream'},
                  json={'jsonrpc': '2.0', 'id': int(time.time() * 1000), 'method': 'tools/call',
                        'params': {'name': name, 'arguments': arguments}}, timeout=60)
    if r.status_code != 200:
        raise HubError(f'{name}: HTTP {r.status_code}')
    if 'text/event-stream' in (r.headers.get('content-type') or ''):
        data = [l[5:].strip() for l in r.text.splitlines() if l.startswith('data:')]
        x = json.loads(data[-1]) if data else {}
    else:
        x = r.json()
    if x.get('error'):
        raise HubError(f'{name}: {x["error"].get("message", "error")}'[:300])
    res = x.get('result') or {}
    text = ''.join(c.get('text', '') for c in res.get('content', []) if c.get('type') == 'text')
    if res.get('isError'):
        raise HubError(f'{name}: {text}'[:300])
    try:
        return json.loads(text)
    except ValueError:
        return text


def last_phase(st):
    return st.get('blockedPhase') or (st['done'][-1] if st['done'] else 'preflight')


def decide_outcome(st, fm):
    """(outcome, result, error) for cs_task_complete; outcome None = nothing to post (fixture)."""
    s = st['state']
    base = {'phase': last_phase(st), 'helperState': s, 'mode': st.get('mode'), 'orderId': fm['order_id']}
    if st.get('sendClickedAt'):
        v = st.get('verification')
        if s == 'verified' and v:
            age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(v['observedAt'].replace('Z', '+00:00'))
            if age.total_seconds() <= VERIFY_FRESH_SECONDS:
                return 'DONE', {**base, 'phase': 'verify', 'sentVerification': v}, None
            return 'UNKNOWN', {**base, 'phase': 'verify'}, 'verification is older than 55 minutes'
        return 'UNKNOWN', {**base, 'phase': 'verify' if s == 'verify_failed' else 'send'}, \
            'Send was clicked but the message was not verified; owner must check the thread'
    if s == 'verified' and st.get('verification'):
        # Approved text was already in the thread before this run; nothing was clicked by us.
        return 'FAILED', {**base, 'phase': 'precheck', 'alreadyPresent': True,
                          'observed': st['verification']}, \
            'approved text was already present in the thread; executor sent nothing'
    if s == 'already_sent':
        return 'FAILED', {**base, 'phase': 'precheck', 'alreadyPresent': True}, \
            'approved text was already present in the thread; executor sent nothing'
    if s == 'held':
        return 'FAILED', {**base, 'phase': 'fill', 'held': True}, \
            'text filled and read back; Send intentionally not clicked (stop-before-send); owner decides'
    if s == 'dry_run_complete':
        return 'FAILED', {**base, 'phase': 'fill', 'dryRun': True}, 'dry run: text filled, read back and cleared'
    if st.get('typed') or s in ('filling', 'filled', 'fill_failed'):
        return 'FAILED', {**base, 'phase': 'fill'}, st.get('lastError') or 'reply field step failed; nothing sent'
    return 'NOT_ATTEMPTED', base, st.get('lastError') or 'stopped before typing; nothing typed or sent'


def finish_queue(ok, summary):
    p = task_path(STATE_HUB)
    try:
        status = parse_task(p).get('status')
    except (OSError, Blocked):
        return 'queue task missing'
    if status not in ('running', 'ready'):
        return f'queue task already {status}'
    r = subprocess.run(['python3', SCRIPTS / 'vps_queue.py', 'done' if ok else 'block', f'cs-{STATE_HUB}', summary],
                       capture_output=True, text=True, timeout=180)
    return (r.stdout or r.stderr).strip()[-300:]


STATE_HUB = ''


def step_report(ctx, st, fm):
    if st.get('reported'):
        done = st['reported'].get('outcome') == 'DONE'
        return {'reported': st['reported'], 'queue': finish_queue(done, 'already reported')}
    outcome, result, error = decide_outcome(st, fm)
    fixture = fm.get('hub_source') == 'fixture'
    st['report'] = {'outcome': outcome, 'attemptAt': now_iso(), 'fixture': fixture}
    save_state(st)
    if fixture:
        response = {'posted': False, 'reason': 'fixture task; hub not contacted'}
    else:
        try:
            response = complete(ctx.hub, outcome, result, error)
        except Exception as e:
            st['reportError'] = str(e)[:300] if isinstance(e, HubError) else type(e).__name__
            record(st, st['state'], phase='report', reportError=st['reportError'])
            raise Blocked('hub completion failed: ' + st['reportError'])
    st['reported'] = {'outcome': outcome, 'at': now_iso(), 'response': response}
    record(st, st['state'], phase='report', outcome=outcome)
    ok = outcome == 'DONE' or (fixture and st['state'] == 'dry_run_complete')
    summary = f'{outcome} {fm["order_id"]} state={st["state"]}' + (f' — {error}' if error else '')
    return {'outcome': outcome, 'result': result, 'error': error, 'hub': response,
            'queue': finish_queue(ok, summary)}


STEPS = {'preflight': step_preflight, 'focus': step_focus, 'locate': step_locate, 'precheck': step_precheck,
         'fill': step_fill, 'send': step_send, 'verify': step_verify, 'report': step_report}


def point(text):
    x, _, y = text.partition(',')
    return (int(x), int(y))


def parse_args(argv):
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('hub_task_id')
    p.add_argument('step', choices=[*STEPS, 'shot', 'scroll', 'status'])
    p.add_argument('n', nargs='?', type=int, default=3, help='scroll clicks (scroll only)')
    p.add_argument('--dry-run', dest='mode', action='store_const', const='dry-run', default='live',
                   help='never send; fill then clear the field')
    p.add_argument('--stop-before-send', dest='mode', action='store_const', const='stop-before-send')
    p.add_argument('--thread-reviewed', action='store_true',
                   help='precheck: the thread screenshot shows the buyer message last')
    a = p.parse_args(argv)
    # Review 2026-11-29: caller-supplied click points are gone. A wrong point passed to `fill`
    # could land on Send before anything was recorded — a dry run that sends. Every click
    # target must be found and checked by this helper on the current screenshot.
    for name in ('search_at', 'result_at', 'neutral_at', 'write_at', 'field_at', 'send_at'):
        setattr(a, name, None)
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', a.hub_task_id):
        p.error('invalid hub task id')
    return a


def main(argv=None):
    global OWNER, STATE_HUB
    os.umask(0o077)
    args = parse_args(sys.argv[1:] if argv is None else argv)
    hub = args.hub_task_id
    OWNER, STATE_HUB = owner_for(hub), hub
    out = {'hubTaskId': hub, 'step': args.step}
    code = 0
    try:
        with locked(hub):
            st = load_state(hub)
            if args.step == 'status':
                out.update(ok=True, state=st['state'], everClicked=ever_clicked(hub), journal=st)
                print(json.dumps(out, ensure_ascii=False, indent=1))
                return 0
            fm = load_task(hub)
            ctx = Ctx(hub, args)
            if args.step == 'shot':
                ctx.shot('look')
                detail = {}
            elif args.step == 'scroll':
                hands('scroll', max(1, min(args.n, 15)))
                ctx.shot('scrolled')
                detail = {}
            else:
                try:
                    try:
                        detail = STEPS[args.step](ctx, st, fm)
                    except (ValueError, OSError, subprocess.SubprocessError) as e:
                        # Worker helpers signal unsafe screens with ValueError; tools fail with
                        # subprocess errors. Both are a safe stop unless Send was already clicked.
                        msg = str(e) if isinstance(e, ValueError) else type(e).__name__
                        raise Blocked(f'{args.step}: {msg}') from e
                except Blocked as e:
                    st = load_state(hub) if args.step not in PRE_SEND else st
                    if args.step in PRE_SEND and st['state'] not in POST_FILL:
                        st['blockedPhase'] = args.step
                        st['lastError'] = str(e)
                        record(st, 'blocked', phase=args.step, reason=str(e))
                    else:
                        st['lastError'] = str(e)
                        save_state(st)
                    raise
            out.update(ok=True, state=st['state'], shots=ctx.shots, **detail)
    except Blocked as e:
        out.update(ok=False, blocked=str(e))
        code = 2
    except Refused as e:
        out.update(ok=False, refused=str(e))
        code = 3
    except (ValueError, OSError, subprocess.SubprocessError) as e:
        out.update(ok=False, error=type(e).__name__ + ': ' + str(e)[:200])
        code = 2
    st = load_state(hub)
    out.setdefault('state', st['state'])
    if args.step == 'send' and st.get('sendClickedAt') and code not in (0, 3):
        out['unknown'] = 'Send may have been clicked; run verify, never send again'
        code = 4
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return code


if __name__ == '__main__':
    raise SystemExit(main())
