#!/usr/bin/env python3
"""Owner reminder: who waits for a reply.

Owner, 2026-11-29: mail is the signal. The hub builds the queue and the text
(src/lib/customer-hub/inbox-watch.ts, openThreads().digestRu); this script only
prints it. An unknown or stale state is said out loud, never shown as "empty".
"""
import os

FAILED = 'Очередь Customer Service не удалось проверить; список ожидающих ответа не сформирован.'


def render(data):
    if not isinstance(data, dict) or data.get('source') not in ('amazon_mail', 'hub_ingest'):
        return FAILED
    text = data.get('digestRu')
    if data.get('stale') is not False or not isinstance(text, str) or not text.strip():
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
