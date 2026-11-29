#!/usr/bin/env python3
"""Relay of the command center's notes to the owner. No model, no agent turn.

Owner, 2026-11-29: Customer Service notifications come from the command center
itself. The hub decides what to say (GET /api/customer-hub/owner-notes: one
note per ready card, and the reminder digest at 9/13/17/21 Eastern); this
script posts each text unchanged into the Customer Hub topic and tells the hub
what was delivered. It exists because the hub's own Telegram bot token is
invalid; once that is fixed the hub posts by itself and this finds nothing.

Run from cron every 2 minutes. Never talks to a buyer, never calls an agent.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path('/root/.openclaw/workspace')
HUB = 'https://salutemsolutions.info/api/customer-hub/owner-notes'
CHAT = '-1003924739153'   # project group «GitHub · ss-control-center»
THREAD = '42'             # topic Customer Hub


def env_file(path):
    result = {}
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if line.startswith('export '): line = line[7:]
        if '=' in line and not line.startswith('#'):
            key, value = line.split('=', 1)
            result[key] = value.strip().strip('"\'')
    return result


def post_to_topic(text, run=subprocess.run):
    """One message, posted as is. Returns the Telegram message id, or raises."""
    r = run(['openclaw', 'message', 'send', '--channel', 'telegram', '--target', CHAT, '--thread-id', THREAD,
             '--message', text, '--json'], capture_output=True, text=True, timeout=90)
    if r.returncode:
        raise RuntimeError('openclaw message send failed')
    try:
        data = json.loads(r.stdout[r.stdout.index('{'):])
    except ValueError:
        return 'relay'
    for holder in (data, data.get('result') or {}, data.get('payload') or {}, (data.get('result') or {}).get('payload') or {}):
        for key in ('messageId', 'message_id'):
            if isinstance(holder, dict) and holder.get(key):
                return str(holder[key])
    return 'relay'


def main(get=None, post=None, send=post_to_topic):
    import requests
    credentials = env_file(ROOT / '.secrets/cs_scan.env')
    token = credentials.get('JACKIE_API_TOKEN') or credentials['SSCC_API_TOKEN']
    headers = {'Authorization': 'Bearer ' + token}
    get = get or (lambda: requests.get(HUB, headers=headers, timeout=60))
    post = post or (lambda body: requests.post(HUB, headers=headers, json=body, timeout=60))
    response = get()
    response.raise_for_status()
    owed = response.json()
    sent, digest_key = [], None
    for note in owed.get('notes') or []:
        if not note.get('cardId') or not str(note.get('text') or '').strip():
            continue
        try:
            sent.append({'cardId': note['cardId'], 'telegramMessageId': send(note['text'])})
        except Exception as error:  # the card stays owed and is retried on the next run
            print(json.dumps({'note': note['cardId'], 'error': type(error).__name__}))
    digest = owed.get('digest')
    if digest and str(digest.get('text') or '').strip():
        try:
            send(digest['text'])
            digest_key = digest.get('key')
        except Exception as error:
            print(json.dumps({'digest': 'failed', 'error': type(error).__name__}))
    if sent or digest_key:
        ack = post({'sent': sent, **({'digestKey': digest_key} if digest_key else {})})
        ack.raise_for_status()
        print(json.dumps({'notes': len(sent), 'digest': bool(digest_key), 'ack': ack.json()}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    os.umask(0o077)
    sys.exit(main())
