#!/usr/bin/env python3
"""Owner reminder: who waits for a reply.

Owner, 2026-11-29: mail is the signal. The hub builds the queue and the text
(src/lib/customer-hub/inbox-watch.ts, openThreads().digestRu); this script only
prints it. When the source is stale the hub's text already says "НЕ ПРОВЕРЕНО"
and still lists the buyers it knows are waiting — those are never dropped.
Only a stale source with nothing to show is reported as a failed check, never
as an all-clear.
"""
import os

FAILED = 'Очередь Customer Service не удалось проверить; список ожидающих ответа не сформирован.'


def render(data):
    if not isinstance(data, dict) or data.get('source') not in ('amazon_mail', 'hub_ingest'):
        return FAILED
    text = data.get('digestRu')
    if not isinstance(text, str) or not text.strip() or not isinstance(data.get('stale'), bool):
        return FAILED
    if data['stale'] and text.strip() == 'NO_REPLY':
        return FAILED
    return text.strip()


def main():
    import requests
    from cs_screen_worker import ROOT, env_file
    env = {**env_file(ROOT / '.secrets/cs_scan.env'), **os.environ}
    token = env.get('JACKIE_API_TOKEN') or env['SSCC_API_TOKEN']
    try:
        response = requests.get('https://salutemsolutions.info/api/customer-hub/open-threads',
            headers={'Authorization': 'Bearer ' + token}, timeout=60)
        response.raise_for_status()
        print(render(response.json()))
    except (requests.RequestException, ValueError):
        print(FAILED)


if __name__ == '__main__':
    main()
