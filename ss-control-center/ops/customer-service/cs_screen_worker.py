#!/usr/bin/env python3
"""Read-only SS screen collector. No DOM/CDP, buyer text entry, or send controls.
Defaults to the existing OCR reader. CS_SCREEN_READER=uia enables Windows UI Automation.

Transport ownership (2026-11-29): the RDP unit carries SS_SCREEN_OWNER of whoever ran
`ss_hands.sh up`. Holding the exclusive lease, the worker stops its own leftover or an
orphan (starter is not a running queue task, so it holds no lease) and continues;
otherwise it refuses AND releases the lease. Chrome focus: the Default (Amazon) profile
window is brought to the front through Win+R `chrome --profile-directory=Default <URL>`
and proven by the frame colour plus the account switcher OCR. Credentials are never typed.
"""
import datetime as dt
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from zoneinfo import ZoneInfo

ROOT = Path('/root/.openclaw/workspace')
SCRIPTS = ROOT / 'scripts'
STATE = ROOT / 'data/customer-hub-screen/worker'
OWNER = 'cs-screen-worker'
URL = 'https://sellercentral.amazon.com/messaging/inbox?fi=responseNeeded'
QUEUE = ROOT / 'memory/vps_queue/tasks'
RDP_UNIT = 'ss-hands-rdp.service'
ACCOUNT_BOX = (190,120,380,160)
FOCUS_ACCOUNT_BOX = (100,110,520,170)  # covers left-shifted Seller Central nav and 75%-100% page zoom
PAGE_ZOOM_STEPS_DOWN = 3  # Chrome zoom steps below the default: 100% -> 90% -> 80% -> 75%
URL_BAR_BOX = (150,48,830,78)
TAB_OPENED = False  # this process opened a Seller Central tab through the Run dialog
RUN_DIALOG_BOX = (0,380,700,728)
ZOOM_CHANGED = False  # this process zoomed the Seller Central site out (UIA row fit); restore before closing
UIA_ZOOM_OUT_MAX = 4  # Chrome zoom steps below the calibrated 75%: 67 -> 50 -> 33 -> 25


def run(args, **kw):
    return subprocess.run([str(a) for a in args], capture_output=True, text=True, timeout=kw.pop('timeout',40), check=True, **kw).stdout


def hands(*args):
    return run([SCRIPTS/'ss_hands.sh', *args], env={**os.environ, 'SS_SCREEN_OWNER': OWNER})


def stamp():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def env_file(path):
    return {k.strip(): v.strip().strip('\"\x27') for line in Path(path).read_text().splitlines()
            if '=' in line and not line.lstrip().startswith('#') for k,v in [line.split('=',1)]}


def winrm_session():
    import winrm
    e=env_file(ROOT/'.secrets/ss_vps.env')
    return winrm.Session('http://'+e['SS_VPS_TAILSCALE_IP']+':5985/wsman',
                    auth=(e['SS_VPS_USER'],e['SS_VPS_PASS']),transport='ntlm', message_encryption='always', operation_timeout_sec=15,read_timeout_sec=20)


def session_free(session=None):
    r=(session if session is not None else winrm_session()).run_cmd('quser')
    text=r.std_out.decode(errors='replace')
    if r.status_code or 'USERNAME' not in text or re.search(r'\bActive\b',text,re.I):
        raise ValueError('Windows session active or quser unavailable; no takeover')
    return text


def transport_owner():
    """None when the RDP unit is inactive, else its SS_SCREEN_OWNER ('' when absent)."""
    import shlex
    out=subprocess.run(['systemctl','show','-p','ActiveState','-p','Environment',RDP_UNIT],capture_output=True,text=True,timeout=30).stdout
    props=dict(l.partition('=')[::2] for l in out.splitlines())
    if props.get('ActiveState')!='active': return None
    try: env=shlex.split(props.get('Environment',''))
    except ValueError: return ''
    return next((e.split('=',1)[1] for e in env if e.startswith('SS_SCREEN_OWNER=')),'')


def queue_task_running(owner):
    if not owner.startswith('vpsq-'): return False
    task=QUEUE/(owner[5:]+'.md')
    try: return re.search(r'^status:\s*running\b',task.read_text(),re.M) is not None
    except OSError: return False


def transport_decision(owner):
    """What the lease holder may do with an active transport: stop (ours/orphan) or refuse."""
    if owner is None: return 'none'
    if owner==OWNER: return 'stop-own'
    if not owner: return 'refuse'  # provenance unknown: never assume
    # We hold the exclusive lease, so the starter holds none; only a running queue task
    # can still legitimately be mid-work on it.
    return 'refuse' if queue_task_running(owner) else 'stop-orphan'


def frame_profile(path):
    """Chrome frame colour of the foreground window: Default = blue, Profile 1 (TikTok) = pink."""
    from PIL import Image
    im=Image.open(path).convert('RGB')
    px=[im.getpixel((x,y)) for x in range(1000,1240,8) for y in (2,3,4)]
    r=sum(p[0] for p in px)/len(px); b=sum(p[2] for p in px)/len(px)
    return 'default' if b-r>=20 else 'tiktok' if r-b>=10 else 'unknown'


def focus_default_profile(folder, url=URL, hands_fn=None, attempts=3, *, normalize_zoom=True):
    """Bring the Default (Amazon) Chrome window to the front on `url`; never types credentials."""
    hands_fn=hands_fn or hands; last='no attempt'; frame='unknown'; opened=False
    for i in range(attempts):
        if frame!='default' or not opened:
            hands_fn('key','super+r');time.sleep(2)
            probe=folder/f'focus-run-{i}.png';hands_fn('shot',probe)
            run_text=ocr(probe,RUN_DIALOG_BOX)
            if not run_text.strip():
                time.sleep(2);hands_fn('shot',probe);run_text=ocr(probe,RUN_DIALOG_BOX)
            # Type only into a proven Run dialog; otherwise text could land in a page field.
            if re.search(r'name of a program',run_text,re.I):
                hands_fn('key','ctrl+a','BackSpace')
                hands_fn('type','chrome --profile-directory=Default '+url);hands_fn('key','Return');time.sleep(12)
                opened=True;globals()['TAB_OPENED']=True
            else:
                hands_fn('key','alt+Tab');time.sleep(2)
        else:
            time.sleep(5)  # our Default tab is already in front: let it load, no new tab
        # Every OCR box and click point here and in cs_reply_exec.py was calibrated on the
        # page as it was until 23.11: Chrome page zoom 75% (the address bar showed the zoom
        # icon; the metrics card was 220 px wide against 294 px at 100%). On 29.11 the page
        # was back at Chrome's default 100% and no cycle could read it. Set the zoom
        # explicitly each time instead of trusting it: reset to the default, then three
        # steps down (100 -> 90 -> 80 -> 75).
        if normalize_zoom:
            hands_fn('key','ctrl+0');time.sleep(1)
            for _ in range(PAGE_ZOOM_STEPS_DOWN): hands_fn('key','ctrl+minus');time.sleep(1)
            time.sleep(1)
        shot=folder/f'focus-{i}.png';hands_fn('shot',shot)
        frame=frame_profile(shot);account=ocr(shot,FOCUS_ACCOUNT_BOX)
        if frame=='default' and 'Salutem Solutions' in account and 'United States' in account:
            bar=ocr(shot,URL_BAR_BOX,7).replace(' ','') if not opened and 'messaging/inbox' in url else ''
            if opened or ('messaging/inbox' in url and 'messaging/inbox' in bar): return shot
            last=f'frame={frame}, url={bar.strip()[:60]!r}'
            continue
        last=f'frame={frame}, account={account.strip()[:60]!r}'
        if frame=='default' and re.search(r'\bSign[ -]?in\b',ocr(shot,(500,140,870,320)),re.I):
            raise ValueError('Default profile shows Amazon sign-in; owner must sign in, credentials are never typed')
    raise ValueError('Default Chrome profile not focused: '+last)


def own_tab_in_front(shot):
    """The front window is the Default profile and its address bar shows the messaging inbox."""
    return frame_profile(shot)=='default' and re.search(r'messaging/inbox',ocr(shot,URL_BAR_BOX,7).replace(' ','')) is not None


TAB_STRIP_GAP = (1180,6,1240,34)  # empty drag area of Chrome's tab strip, between '+' and the window buttons


def tab_strip_gap_empty(path):
    """No tab reaches into the drag area: every pixel there is the plain frame colour."""
    from PIL import Image
    with Image.open(path) as image:
        lo,hi=zip(*image.convert('RGB').crop(TAB_STRIP_GAP).getextrema())
    return max(h-l for l,h in zip(lo,hi))<=12


def activate_own_window(folder, label):
    """Return a screenshot proving our tab is in front of an ACTIVE Default window, or None.
    A connected UIA read starts the reader task, whose hidden console takes the foreground:
    Chrome is left inactive (live 2026-11-29, frame colour 'unknown'), and keys would go nowhere.
    Re-activate it with one click on the empty drag area of its own tab strip — browser frame,
    not the page — only while that area is provably empty and the address bar still shows the
    inbox; then prove our tab is in front again."""
    shot=folder/f'{label}.png';hands('shot',shot)
    if own_tab_in_front(shot): return shot
    if frame_profile(shot)=='tiktok' or not tab_strip_gap_empty(shot): return None
    if not re.search(r'messaging/inbox',ocr(shot,URL_BAR_BOX,7).replace(' ','')): return None
    gx0,gy0,gx1,gy1=TAB_STRIP_GAP
    hands('click',str((gx0+gx1)//2),str((gy0+gy1)//2));time.sleep(1)
    shot=folder/f'{label}-active.png';hands('shot',shot)
    return shot if own_tab_in_front(shot) else None


def restore_page_zoom():
    """Put Seller Central back at the zoom every OCR box is calibrated for (75%), the same keys
    focus_default_profile(normalize_zoom=True) sends. Chrome keeps zoom per site, so the level
    holds for the operator's other Seller Central tabs after our tab closes."""
    global ZOOM_CHANGED
    hands('key','ctrl+0');time.sleep(1)
    for _ in range(PAGE_ZOOM_STEPS_DOWN): hands('key','ctrl+minus');time.sleep(1)
    ZOOM_CHANGED=False


def close_own_tab(shot=None, folder=None):
    """Close the Seller Central tab this process opened — only when it is provably the tab
    in front (Default profile frame, messaging inbox in the address bar). A failed cycle
    used to leave its tab behind: twelve had piled up by 29.11. A zoom this process changed
    is restored first, while the tab is still proven ours."""
    global TAB_OPENED
    if not TAB_OPENED: return False
    try:
        if shot is None:
            shot=activate_own_window(folder,'tab-close')
        if shot is not None and own_tab_in_front(shot):
            if ZOOM_CHANGED: restore_page_zoom()
            hands('key','ctrl+w');TAB_OPENED=False;return True
    except (ValueError,subprocess.SubprocessError,OSError):
        pass
    return False


def ocr(path, box, psm=6):
    from PIL import Image
    im=Image.open(path); im=im.crop(box); im=im.resize((im.width*3,im.height*3))
    tmp=path.with_name(path.stem+'-crop.png');im.save(tmp)
    text=run(['tesseract',tmp,'stdout','--psm',str(psm)])
    tmp.unlink()
    return text


def parse_metrics(account, text):
    if 'Salutem Solutions' not in account or 'United States' not in account:
        raise ValueError('Account identity unreadable')
    needed=re.search(r'Response needed\s+(\d+)\b',text)
    unresolved=re.search(r'Reported unresolved\s+(\d+)\b',text)
    if not needed or not unresolved:
        raise ValueError('Independent queue metrics unreadable')
    return int(needed[1]),int(unresolved[1])


def parse_sla(text):
    if re.search(r'\bOver\s+SLA\b',text,re.I): return True
    # Only classify Amazon's explicit Due badge, not its duration. OCR h->b in hrs
    # cannot change the SLA flag; deadline remains unknown and raw OCR is retained.
    if re.search(r'\bDue\s*:\s*\d+\b',text,re.I): return False
    return None


def parse_thread(buyer, order, sla, alternate_sla=''):
    name=buyer.split('See all communication')[0].strip()
    name=re.sub(r'[^\w .\-\u0080-\uffff]+$','',name).strip()
    name=re.sub(r'\s+[©®Oo]$','',name).strip()
    orders=re.findall(r'\b\d{3}-\d{7}-\d{7}\b',order)
    if len(set(orders))!=1 or not name or len(name)>80: raise ValueError('Thread identity unreadable')
    readings=[v for v in [parse_sla(sla),parse_sla(alternate_sla)] if v is not None]
    overdue=readings[0] if readings and all(v==readings[0] for v in readings) else None
    return {'order':orders[0],'buyer':name,'deadline':None,'overSla':overdue}


def aggregate_sla(threads, expected):
    if len(threads)!=expected or any(t['overSla'] is None for t in threads): return None
    return sum(t['overSla'] for t in threads)


def collect(folder):
    reader = os.environ.get('CS_SCREEN_READER', 'ocr')
    if reader == 'uia':
        return collect_uia(folder)
    if reader != 'ocr':
        raise ValueError('Invalid CS_SCREEN_READER')
    # Navigation only. A fixed browser address cannot execute a buyer action.
    focus_default_profile(folder)
    hands('click','1020','265');hands('key','ctrl+Home');time.sleep(2)
    shot=folder/'queue.png';hands('shot',shot)
    account=ocr(shot,(190,120,380,160));metric_text=ocr(shot,(15,315,245,405))
    count,unresolved=parse_metrics(account,metric_text)
    # In this pinned 1366x768 layout only 3 complete rows fit. Never publish a partial list.
    if count>3: raise ValueError('Visible queue capacity exceeded; full-list screen reader required')
    threads=[];errors=[];readings=[]
    if count==0:
        empty=ocr(shot,(135,415,1100,720))
        if not re.search(r'(no messages|no conversations|all caught up)',empty,re.I):
            raise ValueError('Zero queue not corroborated by empty-list screen')
    else:
        # Read actual date-line positions from screen OCR, not fixed guesses about row heights.
        from PIL import Image
        im=Image.open(shot).crop((135,450,360,728));im.resize((675,834)).save(folder/'list.png')
        tsv=run(['tesseract',folder/'list.png','stdout','--psm','6','tsv'])
        import csv,io
        rows=list(csv.DictReader(io.StringIO(tsv),delimiter='\t'))
        ys=sorted({450+int(r['top'])//3 for r in rows if re.fullmatch(r'20\d\d',r.get('text',''))})
        if len(ys)!=count: raise ValueError('Visible thread count does not match Response needed')
        for i,y in enumerate(ys):
            hands('click','240',str(y+25));time.sleep(3)
            p=folder/f'thread-{i}.png';hands('shot',p)
            # Header/order panel coordinates remain stable; Amazon text length changes order Y.
            bottom=min(ys[i+1]-2 if i+1<len(ys) else 728,y+100)
            try:
                raw={'row':i,'buyer':ocr(p,(368,420,650,450)),'order':ocr(p,(1110,545,1330,625)),
                     'slaHeader':ocr(p,(1000,450,1100,478)), 'slaList':ocr(p,(140,y+20,355,bottom))}
                readings.append(raw)
                thread=parse_thread(raw['buyer'],raw['order'],raw['slaHeader'],raw['slaList'])
                if any(t['order']==thread['order'] for t in threads): raise ValueError('Duplicate screen thread identity')
                threads.append(thread)
                if thread['overSla'] is None: errors.append({'row':i,'field':'sla','reason':'SLA unreadable or conflicting badges'})
            except (ValueError,subprocess.SubprocessError,OSError) as error:
                errors.append({'row':i,'field':'identity','reason':str(error) if isinstance(error,ValueError) else 'Thread OCR '+type(error).__name__})
    (folder/'thread-readings.json').write_text(json.dumps(readings,ensure_ascii=False,indent=2))
    # Re-read metrics after traversal to reject a queue changing mid-scan.
    hands('key','ctrl+r');time.sleep(10)
    final=folder/'queue-confirm.png';hands('shot',final)
    again=parse_metrics(ocr(final,(190,120,380,160)),ocr(final,(15,315,245,405)))
    if again!=(count,unresolved): raise ValueError('Queue changed during read; retry next cycle')
    # Close only the tab this cycle opened, and only while it is proven to be ours.
    close_own_tab(final)
    return save_snapshot(folder, count, unresolved, threads, errors)


def save_snapshot(folder, count, unresolved, threads, errors):
    payload={'source':'seller_central_screen','method':'screen_read','storeIndex':1,'account':'Salutem Solutions',
             'observedAt':stamp(),'evidenceRef':str(folder),'collector':'cs-screen-worker',
             'metrics':{'unread':None,'responseNeeded':count,'overSla':aggregate_sla(threads,count),'reportedUnresolved':unresolved},'threads':threads,'threadErrors':errors}
    (folder/'snapshot.json').write_text(json.dumps(payload,indent=2));return payload


def start_uia_rdp():
    session_free()
    hands('up')
    time.sleep(5)
    if transport_owner() != OWNER:
        raise ValueError('UIA RDP transport unavailable')


def stop_uia_rdp():
    if transport_owner() != OWNER:
        raise ValueError('UIA lost its RDP transport')
    hands('down')
    if transport_owner() is not None:
        raise ValueError('UIA could not disconnect its RDP transport')


UIA_TASKBAR_TOP = 728  # Windows taskbar (clock, tray badges) occupies y 728-767 of the 1366x768 desktop
UIA_SCREEN_JITTER = 24  # px: largest isolated animated spot tolerated on reconnect
UIA_SCREEN_MAX_CHANGED = 600  # px: total changed pixels tolerated on reconnect


def screen_change_clusters(points, gap=4):
    """Group changed pixels that lie within `gap` px of each other; return each group's bbox."""
    remaining = set(points)
    boxes = []
    while remaining:
        stack = [remaining.pop()]
        x0 = x1 = stack[0][0]; y0 = y1 = stack[0][1]
        while stack:
            x, y = stack.pop()
            x0, x1, y0, y1 = min(x0, x), max(x1, x), min(y0, y), max(y1, y)
            near = [q for q in remaining if abs(q[0] - x) <= gap and abs(q[1] - y) <= gap]
            for q in near:
                remaining.discard(q)
            stack.extend(near)
        boxes.append((x0, y0, x1 + 1, y1 + 1))
    return boxes


def verify_uia_screen(before, current):
    from PIL import Image, ImageChops
    with Image.open(before) as previous, Image.open(current) as now:
        if previous.size != (1366, 768) or now.size != previous.size:
            raise ValueError('UIA RDP screen dimensions changed')
        # The taskbar clock changes every minute, and a row cycle (reads + reconnect) takes
        # about 25 s: compare everything above the taskbar, which holds the whole Chrome window.
        box = (0, 0, 1366, UIA_TASKBAR_TOP)
        mask = ImageChops.difference(previous.convert('RGB').crop(box), now.convert('RGB').crop(box)).convert('L')
    changed = sum(mask.histogram()[1:])
    if not changed:
        return
    # Seller Central animates an indicator dot (next to 'Manage automated responses'; live
    # 2026-11-29 a 10x10 box at 1189,185, ~70 px) and a few edge pixels flicker. Tolerate small,
    # isolated spots only: a row swap, scroll, dialog or navigation changes far more, and the
    # disconnected read after every click proves the row identities and the active row anyway.
    if changed > UIA_SCREEN_MAX_CHANGED:
        raise ValueError('UIA screen changed during RDP reconnect')
    width = mask.size[0]
    points = [(i % width, i // width) for i, v in enumerate(mask.tobytes()) if v]
    if any(x1 - x0 > UIA_SCREEN_JITTER or y1 - y0 > UIA_SCREEN_JITTER for x0, y0, x1, y1 in screen_change_clusters(points)):
        raise ValueError('UIA screen changed during RDP reconnect')


def wait_for_reconnected_screen(before, current):
    # RDP sometimes paints the browser frame before it paints the page.
    # Every sample must match the original image before we can use a row's coordinates.
    for attempt in range(5):
        if attempt:
            time.sleep(2)
            if transport_owner() != OWNER:
                raise ValueError('UIA lost its RDP transport')
        hands('shot', current)
        try:
            verify_uia_screen(before, current)
            return
        except ValueError as exc:
            if str(exc) != 'UIA screen changed during RDP reconnect' or attempt == 4:
                raise


def uia_row_identity(row):
    return tuple(row[key] for key in ('buyer', 'date', 'preview', 'overSla'))


def uia_click_point(row):
    rect = row['rect']
    if rect['offscreen'] or not rect['centerHitsRow']:
        raise ValueError('UIA row center is outside its visible hit target')
    x = math.floor(rect['x'] + rect['width'] / 2)
    y = math.floor(rect['y'] + rect['height'] / 2)
    if not (0 <= x < 1366 and 0 <= y < 768):
        raise ValueError('UIA row center is outside the RDP screen')
    return str(x), str(y)


def verify_uia_inbox(inbox):
    page = inbox['pagination']
    if page['page'] != 1 or page['hasPrevious'] or page['hasNext']:
        raise ValueError('UIA pagination requires navigation beyond allowed row clicks')
    rows = inbox['rows']
    if len(rows) != inbox['counters']['responseNeeded']:
        raise ValueError('UIA row count does not match Response needed')
    identities = [uia_row_identity(row) for row in rows]
    if len(set(identities)) != len(rows) or sum(row['active'] for row in rows) > 1:
        raise ValueError('UIA inbox row identity is ambiguous')
    return inbox['counters'], identities


def uia_rows_clickable(inbox):
    """Every row the collector must click has its centre on its own visible hit target."""
    return all(row['active'] or (not row['rect']['offscreen'] and row['rect']['centerHitsRow']) for row in inbox['rows'])


def wake_uia_page(folder=None):
    """Chrome builds a page's accessibility tree on first request. Ask under our own RDP
    connection; the reads that count happen after the disconnect.

    The same connected reads measure the row geometry. At the calibrated 75% zoom the case list
    shows about two and a half rows (live 2026-11-29: rows 4-5 of 5 offscreen, row 3 clipped), and
    a row that is not on screen cannot be clicked. So zoom the browser out one step at a time
    (Chrome's own Ctrl+minus accelerator: no page control, nothing on Amazon changes) until every
    row's centre hits it, at most UIA_ZOOM_OUT_MAX steps. close_own_tab restores 75%.
    Only outcome classes and counts are kept (no page text)."""
    from cs_uia_reader import read_inbox
    global ZOOM_CHANGED
    attempts = []
    retried = False
    while True:
        try:
            inbox = read_inbox(own_rdp=True)
            outcome = 'read'
        except ValueError as error:
            inbox = None
            outcome = str(error) if str(error).startswith('UIA refused: ') else 'failed'
        fits = inbox is not None and uia_rows_clickable(inbox)
        steps = sum(a['zoomOut'] for a in attempts)
        attempts.append({'outcome': outcome, 'zoomOut': 0, 'zoomOutTotal': steps,
                         'rows': None if inbox is None else len(inbox['rows']), 'clickable': fits})
        if inbox is None:
            if retried: break
            retried = True  # The first request may only have built the tree: ask once more.
            continue
        if fits or steps >= UIA_ZOOM_OUT_MAX: break
        # Keys go only to our proven, active tab.
        if folder is None or activate_own_window(folder, f'uia-zoom-{steps}') is None: break
        ZOOM_CHANGED = True
        hands('key', 'ctrl+minus'); time.sleep(2)
        attempts[-1]['zoomOut'] = 1
    if folder is not None:
        (folder/'uia-wake.json').write_text(json.dumps({'outcome': attempts[-1]['outcome'], 'attempts': attempts, 'at': stamp()}))
    return attempts[-1]['outcome']


def collect_uia(folder):
    from cs_uia_reader import read_inbox, read_thread
    thread_orders = set()
    threads = []
    connected = True
    try:
        before = focus_default_profile(folder, normalize_zoom=False)
        if not TAB_OPENED:
            raise ValueError('UIA inbox tab was not opened by this run')
        wake_uia_page(folder)
        if ZOOM_CHANGED:
            # New baseline for the reconnect screen comparison, taken with Chrome active again:
            # a reconnected desktop shows it active (live 2026-11-29).
            before = activate_own_window(folder, 'uia-zoomed')
            if before is None:
                raise ValueError('UIA could not re-activate its own tab after zooming')
        stop_uia_rdp()
        connected = False
        inbox = read_inbox()
        counters, identities = verify_uia_inbox(inbox)
        for row in inbox['rows']:
            if not row['active']:
                uia_click_point(row)  # Prove initial coverage before clicking any row.
        for i, identity in enumerate(identities):
            row = inbox['rows'][i]
            if not row['active']:
                x, y = uia_click_point(row)
                start_uia_rdp()
                connected = True
                current = folder/f'uia-reconnected-{i}.png'
                wait_for_reconnected_screen(before, current)
                hands('click', x, y)
                time.sleep(3)
                before = folder/f'uia-after-row-{i}.png'
                hands('shot', before)
                stop_uia_rdp()
                connected = False
                inbox = read_inbox()
                if verify_uia_inbox(inbox) != (counters, identities):
                    raise ValueError('UIA queue changed during traversal')
            if not inbox['rows'][i]['active']:
                raise ValueError('UIA clicked row did not become active')
            thread = read_thread()
            if thread['buyer'] != identity[0]:
                raise ValueError('UIA thread buyer does not match the inbox row')
            if thread['order'] in thread_orders:
                raise ValueError('Duplicate UIA order')
            inbox = read_inbox()
            if verify_uia_inbox(inbox) != (counters, identities) or not inbox['rows'][i]['active']:
                raise ValueError('UIA queue or active row changed during thread read')
            thread_orders.add(thread['order'])
            threads.append({'order':thread['order'], 'buyer':thread['buyer'], 'deadline':None, 'overSla':row['overSla']})
    finally:
        read_failed = sys.exc_info()[0] is not None
        try:
            if TAB_OPENED and not connected:
                if transport_owner() is not None:
                    raise ValueError('UIA transport changed before tab close')
                start_uia_rdp()  # Recheck quser before reconnecting to close our tab.
            if TAB_OPENED and not close_own_tab(folder=folder):
                raise ValueError('UIA could not verify and close its own tab')
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            if not read_failed:
                raise
            (folder/'uia-cleanup.json').write_text(json.dumps({'state':'unconfirmed', 'error':type(error).__name__}))
    return save_snapshot(folder, counters['responseNeeded'], counters['reportedUnresolved'], threads, [])



def post(payload, endpoint="screen-inbox"):
    import requests
    e=env_file(ROOT/'.secrets/cs_scan.env'); token=e.get('JACKIE_API_TOKEN') or e['SSCC_API_TOKEN']
    r=requests.post('https://salutemsolutions.info/api/customer-hub/'+endpoint,headers={'Authorization':'Bearer '+token},json=payload,timeout=60)
    if r.status_code!=200: raise ValueError('Hub snapshot API rejected publication HTTP '+str(r.status_code))
    data=r.json()
    if endpoint=='screen-inbox' and payload.get('state')!='unknown' and (data.get('state')!='fresh' or data.get('lastScanAt')!=payload['observedAt']): raise ValueError('Hub did not confirm current snapshot')
    return data


def notify_once(key,text,seconds=None):
    import fcntl
    ledger=STATE/'notifications.json'
    def read(): return json.loads(ledger.read_text()) if ledger.exists() else {}
    def save(x):
        tmp=ledger.with_suffix('.tmp');tmp.write_text(json.dumps(x));tmp.replace(ledger)
    with (STATE/'notifications.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        old=read();prior=old.get(key)
        if prior and (seconds is None or time.time()-prior['at']<seconds): return
        # Reserve before external send; ambiguous delivery must be inspected, never replayed.
        old[key]={'at':time.time(),'status':'pending'};save(old)
        with (STATE/'notification-attempts.jsonl').open('a') as audit: audit.write(json.dumps({'key':key,'at':stamp(),'state':'pending'})+'\n')
    result=run(['openclaw','message','send','--channel','telegram','--target','-1003924739153','--thread-id','42','--message',text,'--json'],timeout=120)
    receipt=json.loads(result)
    if not receipt.get('messageId'): raise ValueError('Telegram delivery receipt missing; notification remains pending')
    with (STATE/'notifications.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        old=read();old[key]['status']='sent';old[key]['receipt']=receipt;save(old)
        with (STATE/'notification-attempts.jsonl').open('a') as audit: audit.write(json.dumps({'key':key,'at':stamp(),'state':'sent','messageId':receipt['messageId']})+'\n')
    return receipt['messageId']


def notify_failure(reason,folder):
    """A failed screen read is recorded, not announced. Since 2026-11-29 the screen is only a
    cross-check of the mail-driven queue: the hub already shows 'screen not checked', and a
    Telegram note about it every two hours was noise in the owner's topic."""
    result={'state':'recorded','reason':reason}
    (folder/'notification.json').write_text(json.dumps(result,ensure_ascii=False,indent=2))


def arrival_keys(orders, previous):
    """A re-opened thread gets a new episode, while repeat reads do not re-publish."""
    result={k:{**v,'active':k in orders} for k,v in previous.items()}
    keys={}
    for order in orders:
        old=previous.get(order,{})
        episode=old.get('episode',0)+(0 if old.get('active') else 1)
        result[order]={'episode':episode,'active':True}
        keys[order]='arrival:'+order+((':'+str(episode)) if episode>1 else '')
    return keys,result


def post_review_cards(payload, keys, folder):
    """Hand every visible thread to the command center as a screen-review card.
    The hub stores it idempotently by requestId and announces ready cards to the owner itself
    (owner, 2026-11-29: Jackie and the collectors are out of the card chain; the hub's
    cs_card_published tool now refuses every call). So nothing is sent to Telegram from here:
    the old collector-side note + receipt failed the first full UIA cycle after a successful
    snapshot (live 2026-11-29) and would have announced each card twice."""
    for t in payload['threads']:
        key=keys[t['order']]
        card=post({'requestId':key,'order':t['order'],'buyer':t['buyer'],
            'observedAt':payload['observedAt'],'evidenceRef':payload['evidenceRef'],
            'clientText':'Новое обращение в Response needed; текст требует полного чтения.',
            'facts':[{'what':'Покупатель','value':t['buyer']},{'what':'Over SLA','value':'Не проверено' if t['overSla'] is None else 'Да' if t['overSla'] else 'Нет'}],
            'decisionRu':'Прочитать полную ветку и подготовить ответ для одобрения.',
            'missing':['Текст обращения, факты заказа и доставки ещё не разобраны.']},'screen-review')
        (folder/('card-'+t['order']+'.json')).write_text(json.dumps(card,ensure_ascii=False))


def main():
    from vps_queue_priority import yield_to_customer_replies

    if yield_to_customer_replies():
        print('Screen check deferred for an approved customer reply', flush=True)
        return 0
    os.umask(0o077);STATE.mkdir(parents=True,exist_ok=True)
    folder=STATE/dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ');folder.mkdir()
    acquired=False; started=False; uia=False; phase='lease'
    globals()['TAB_OPENED']=False; globals()['ZOOM_CHANGED']=False
    try:
        run(['python3',SCRIPTS/'ss_screen_lease.py','acquire','--owner',OWNER,'--mode','worker','--seconds','900']);acquired=True
        phase='direct preflight'
        preflight=run(['python3',SCRIPTS/'ss_direct_preflight.py']);(folder/'preflight.json').write_text(preflight)
        phase='transport ownership'
        uia = os.environ.get('CS_SCREEN_READER') == 'uia'
        if uia:
            session_free()  # Also check before taking down a leftover transport.
        found=transport_owner();decision=transport_decision(found)
        if decision!='none': (folder/'transport.json').write_text(json.dumps({'owner':found,'decision':decision,'at':stamp()}))
        if decision=='refuse':
            raise ValueError('RDP transport owned by '+(found or 'unknown starter')+'; lease released, no takeover')
        if decision.startswith('stop'):
            hands('down')
            if transport_owner() is not None: raise ValueError('Leftover RDP transport did not stop')
        phase='Windows session ownership'
        (folder/'quser.txt').write_text(session_free())
        phase='RDP startup'
        if uia:
            started=True
            start_uia_rdp()
        else:
            hands('up');started=True;time.sleep(5)
        phase='screen read'
        payload=collect(folder);phase='snapshot publication';api=post(payload);(folder/'api.json').write_text(json.dumps(api,indent=2))
        phase='owner card publication'
        if payload.get('threadErrors'): notify_failure('screen read: '+ '; '.join(sorted({e['reason'] for e in payload['threadErrors']})),folder)
        episodes=STATE/'episodes.json'
        previous=json.loads(episodes.read_text()) if episodes.exists() else {}
        visible=[t['order'] for t in payload['threads']]
        if any(e['field']=='identity' for e in payload.get('threadErrors',[])): visible+= [k for k,v in previous.items() if v.get('active') and k not in visible]
        keys,updated=arrival_keys(visible,previous)
        tmp=episodes.with_suffix('.tmp');tmp.write_text(json.dumps(updated));tmp.replace(episodes)
        post_review_cards(payload,keys,folder)
        state='partial' if payload.get('threadErrors') else 'ok'
        (folder/'result.json').write_text(json.dumps({'state':state,'at':stamp(),'observedAt':payload['observedAt']}))
        print(json.dumps({'state':state,'evidence':str(folder),'observedAt':payload['observedAt']}))
    except Exception as error:
        reason=phase+': '+(str(error) if isinstance(error,ValueError) else type(error).__name__)
        failure={'source':'seller_central_screen','storeIndex':1,'state':'unknown','observedAt':stamp(),'reason':reason}
        (folder/'failure.json').write_text(json.dumps(failure))
        try: (folder/'api-failure.json').write_text(json.dumps(post(failure)))
        except Exception: reason+='; failure publication unavailable'
        notify_failure(reason,folder)
        print(json.dumps({'state':'unknown','reason':reason,'evidence':str(folder)}))
        return 1
    finally:
        if acquired:
            try:
                if started and (not uia or transport_owner()==OWNER):
                    close_own_tab(folder=folder)  # no-op unless our tab is still open and in front
                    hands('down')
            except Exception as error: print(json.dumps({'transportDown':type(error).__name__}),flush=True)
            # Keep the lease only for our OWN still-live transport (next cycle stops it);
            # never sit on a lease for a transport we do not own.
            if transport_owner()!=OWNER: run(['python3',SCRIPTS/'ss_screen_lease.py','release','--owner',OWNER])
    return 0
if __name__=='__main__': raise SystemExit(main())
