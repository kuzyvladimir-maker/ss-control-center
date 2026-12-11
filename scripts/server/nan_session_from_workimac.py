#!/usr/bin/env python3
"""Restore the NAN Shopify admin session for the rate/label service from the
work iMac's Chrome (owner decision 2026-12-11).

Why: the service's own browser profile (browser-profiles/nan-macbook) cannot log
in from scratch - the NAN admin account is protected by the owner's passkey.
Staff stay logged in to NAN Shopify in Chrome on the work iMac (Profile 16), so
when the service session dies we take a fresh one from there:

  1. on the work iMac, copy that profile's Cookies to a private temp dir and
     start a separate, invisible Chrome on the copy via `open` (GUI session, so
     Chrome decrypts its own cookies; we never read the keychain);
  2. tunnel its DevTools port to the server, read the Shopify cookies;
  3. load them into the service profile (egress = work iMac SOCKS :1083);
  4. run nan_admin_buy.py --refresh-session  ->  REFRESH_OK;
  5. always stop the temp Chrome and delete the copy.

Cookie values are never printed. Run:  nan_session_from_workimac.py [--if-flag]
  --if-flag  only act when the service raised the session-expired flag
             (cron guard); on success the flag is cleared and topic 135 told.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time

WS = "/root/.openclaw/workspace"
sys.path.insert(0, f"{WS}/scripts")

IMAC = "amazon@100.113.255.9"
PROFILE_DIR = "Profile 16"  # the work-iMac Chrome profile logged in to NAN admin
REMOTE_PORT = 9333
LOCAL_PORT = 19333
FLAG = f"{WS}/data/nan_rates_session_expired.flag"
LOCK = "/tmp/nan_rates.lock"
SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", IMAC]

START = f"""
set -euo pipefail
SRC="$HOME/Library/Application Support/Google/Chrome"
DST=$(mktemp -d /tmp/nanchrome.XXXXXX)
chmod 700 "$DST"; mkdir -p "$DST/Default"
cp "$SRC/Local State" "$DST/Local State"
cp "$SRC/{PROFILE_DIR}/Preferences" "$DST/Default/Preferences"
cp "$SRC/{PROFILE_DIR}/Cookies" "$DST/Default/Cookies"
open -n -g -a "Google Chrome" --args --user-data-dir="$DST" --profile-directory=Default \\
  --remote-debugging-port={REMOTE_PORT} --remote-debugging-address=127.0.0.1 \\
  --headless=new --no-first-run --no-default-browser-check about:blank
for i in $(seq 1 25); do
  curl -s -m 2 http://127.0.0.1:{REMOTE_PORT}/json/version >/dev/null && {{ echo "DST=$DST"; exit 0; }}
  sleep 1
done
echo "DST=$DST"; echo CDP_NOT_UP; exit 1
"""


def stop_remote(dst: str | None) -> None:
    cmd = "for p in $(pgrep -f 'user-data-dir=/tmp/nanchrom[e]'); do kill $p; done; sleep 2"
    if dst and dst.startswith("/tmp/nanchrome."):
        cmd += f"; rm -rf '{dst}'"
    subprocess.run(SSH + [cmd], capture_output=True, timeout=60)


def notify(text: str) -> None:
    subprocess.run(["python3", f"{WS}/scripts/cj.py", "send", "ss-control-center", "135", text],
                   timeout=30, check=False)


def take_cookies() -> list[dict]:
    from playwright.sync_api import sync_playwright
    import nan_admin_buy as B
    with sync_playwright() as p:
        br = p.chromium.connect_over_cdp(f"http://127.0.0.1:{LOCAL_PORT}")
        ctx = br.contexts[0]
        pg = ctx.new_page()
        pg.goto(f"https://admin.shopify.com/store/{B.STORE}/orders", wait_until="domcontentloaded", timeout=60000)
        pg.wait_for_timeout(7000)
        ok = "admin.shopify.com/store" in pg.url and "log in" not in pg.title().lower()
        cookies = [c for c in ctx.cookies() if "shopify" in c.get("domain", "")]
        pg.close()
        if not ok:
            raise RuntimeError("work-iMac Chrome is not logged in to NAN Shopify admin")
        return cookies


def load_into_service(cookies: list[dict]) -> None:
    from playwright.sync_api import sync_playwright
    import nan_admin_buy as B
    with sync_playwright() as p:
        ctx = B.launch_ctx(p)
        ctx.add_cookies(cookies)
        ctx.close()


def main() -> int:
    if "--if-flag" in sys.argv and not os.path.exists(FLAG):
        return 0
    dst = None
    tunnel = None
    try:
        r = subprocess.run(SSH + ["/bin/bash", "-s"], input=START, capture_output=True, text=True, timeout=90)
        for line in r.stdout.splitlines():
            if line.startswith("DST="):
                dst = line[4:].strip()
        if r.returncode != 0:
            raise RuntimeError(f"temp Chrome did not start: {r.stdout[-200:]} {r.stderr[-200:]}")
        tunnel = subprocess.Popen(["ssh", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-N",
                                   "-L", f"127.0.0.1:{LOCAL_PORT}:127.0.0.1:{REMOTE_PORT}", IMAC])
        time.sleep(3)
        cookies = take_cookies()
        print(f"took {len(cookies)} Shopify cookies from the work iMac")
        import fcntl
        with open(LOCK, "w") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            try:
                load_into_service(cookies)
                ref = subprocess.run(["xvfb-run", "-a", "python3", f"{WS}/scripts/nan_admin_buy.py", "--refresh-session"],
                                     capture_output=True, text=True, timeout=200)
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
        if "REFRESH_OK" not in (ref.stdout or ""):
            raise RuntimeError("refresh-session did not return REFRESH_OK")
        print("REFRESH_OK")
        failed_marker = f"{WS}/data/nan_session_restore_failed.flag"
        if os.path.exists(failed_marker):
            os.remove(failed_marker)
        if os.path.exists(FLAG):
            os.remove(FLAG)
            notify("✅ NAN Shopify: сессия сервиса тарифов восстановлена автоматически из Chrome на рабочем iMac.")
        return 0
    except Exception as e:  # noqa: BLE001
        print(f"FAILED: {e}", file=sys.stderr)
        if "--if-flag" in sys.argv:
            marker = f"{WS}/data/nan_session_restore_failed.flag"
            if not os.path.exists(marker):
                open(marker, "w").write(time.strftime("%Y-%m-%dT%H:%M:%S"))
                notify(f"⚠️ NAN Shopify: не удалось восстановить сессию из Chrome на рабочем iMac ({str(e)[:160]}). "
                       "Проверьте, что iMac включён и в Chrome открыт вход в админку NAN.")
        return 1
    finally:
        if tunnel:
            tunnel.terminate()
        stop_remote(dst)


if __name__ == "__main__":
    sys.exit(main())
