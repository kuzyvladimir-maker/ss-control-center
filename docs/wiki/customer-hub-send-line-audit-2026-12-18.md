---
title: Customer Hub — why approved replies did not go out, the whole send line (2026-12-18)
type: audit + fix
source: thread «🎧 Customer Hub», owner request 2026-12-18 (case Karl, 113-7560041-8788206)
privacy: internal (no customer PII beyond a first name and an order number)
status: fixed and deployed; three follow-ups open (see the end)
updated: 2026-12-18
---

# Customer Hub: the send line from "Approve and send" to Seller Central

Owner (2026-12-18): «найди причину, почему сообщения, которые я отправляю в нашем
командном центре… не уходят. Уже это в который раз происходит. Найди вот эту линию,
как это у нас теоретически настроено, посмотри, как это практически реализовано и
посмотри, где у нас дыры и что надо исправить, чтобы это работало стабильно.
Возможно, ты предложишь какую-то альтернативную линию… После моего очередного
апрува оно чтобы улетало.»

What follows from it (my reading, not his words): an approved reply must reach the
buyer without a second press; a failure that provably sent nothing is repeated by
the system; what still cannot be sent is told to him at once.

## The line as designed

1. **Approve and send** on the case screen → `CsTask` (kind SEND, QUEUED,
   `sendMode: auto`, approved in his browser session).
2. `cs-reply-sender.timer` on OpenClawHelper (every minute, plus a wake file on
   approval) runs `cs_reply_uia_runner.py`: one task per run, nearest deadline first.
3. The sender takes the **Salutem** screen lease (`ss_screen_lease.py`), brings up
   RDP (`ss_hands.sh`), opens the inbox, proves buyer + order + the last buyer
   message through the UI Automation reader, opens the reply field.
4. The approved text goes into the field; it is read back and must hash equal.
5. The hub issues a 30-second permit; **one** Send click.
6. The sender tries to read the sent message back; Amazon's "Your e-mail to …"
   confirmation closes the case (mail check is triggered right after the click).

## The line in practice — every approved reply since 2026-11-29

25 approvals (counted at 10:30 ET on 18.12). 1 was replaced by a newer buyer message
before sending. Of the other 24: 23 sent by the sender and confirmed by Amazon, 1
closed by the owner by hand after a failed attempt (15.12). The last two were
approved at 10:22:29 and 10:22:45 ET on 18.12, after the clipboard repair: Send at
10:24:16 and 10:27:33 (one reply per run), Amazon's confirmation at 10:24:38 and
10:29:02, paste verified on the first try both times. When nothing is in the way, approval → Amazon's
confirmation takes **2–4 minutes** (five of five on 07–09.12).

| When (ET) | What the owner saw | Real cause | Status |
|---|---|---|---|
| 29.11 | five replies "approved", none sent | sender built, not scheduled; wording read as "sent" | fixed 29.11 |
| 04–05.12 | reply waited 17 h | another VPS-queue task held the screen lease | open (see below) |
| 09.12 | "UIA refused: counters", had to press again | reader did not know the "+N" counter layout | fixed 09.12 |
| 15.12 | not sent, closed by hand | VPS clipboard carried another task's text | fixed 18.12 |
| 16.12 | sent after 56 min and three attempts | same clipboard; plus a dead queue task holding the screen 22 min | clipboard fixed 18.12; lease open |
| 18.12 | "Auto-send did not go through… CalledProcessError" | same clipboard, then the typing fallback broke on a line starting with "- " | fixed 18.12 |

## Root causes found on 2026-12-18

1. **`rdpclip.exe` on the Salutem VPS hung** (running since the session logon of
   10.12). It is the Windows half of the RDP clipboard. Reproduced live: the X
   clipboard on the server held the test text, the Windows clipboard kept an old
   text of another task (sequence number unchanged, no owner). After
   `rdpclip.exe` was restarted inside the interactive session the same test text
   arrived at once. Every send since 10.12 that needed a paste failed on this.
2. **The typing fallback** (`ss_hands.sh type`) ran `xdotool type --delay 40 "$1"`.
   A line of the reply that starts with a dash ("- the outer shipping box") was
   read as an option: exit 1 → `CalledProcessError` → FAILED.
3. **No repeat without the owner.** The hub repeated an attempt only when the text
   had been read back correctly and something broke afterwards. A text that did
   not land at all — the exact failure of 15, 16 and 18.12 — ended FAILED and
   waited for "Try auto-send again".
4. **Nobody was told.** A failed send was visible only on the case screen.

Karl's reply: requeued on the owner's 08:46 approval after the clipboard helper
was restarted; pasted and verified on the first try, Send 10:07:34 ET, Amazon's
confirmation 10:07:44, case closed.

## What changed

- `ops/customer-service/ss_hands.sh`: `xdotool type --delay 40 -- "$1"`.
- `ops/customer-service/cs_reply_uia.py`, `Reply.prepare`: three ways of entering
  the text, each next one only after the field is proven empty again —
  **paste → restart the clipboard helper and paste → type**. The helper restart
  is one WinRM call (`RDPCLIP_RESTART`): stop `rdpclip.exe` of the one interactive
  session, start it through a one-off Interactive task of that session's user,
  remove the task in `finally`, count the helper in that session only. Typing is
  used only for plain ASCII text, and `Reply.typing_check` looks at the field
  before every keyboard step: this conversation in front, the field focused and
  holding exactly what was typed so far — keys that land anywhere else stop
  after one piece (`type_progress_mismatch`). A clipboard that cannot even be
  loaded (`xclip` timeout) skips to the next way instead of ending the attempt. The exact hash of the read-back text is still
  the only way on to Send. A failing screen step is now named
  (`hands_failed:type`), and `fillTrace` / `readbackDiag` are kept even when the
  attempt breaks half-way.
- `src/lib/customer-hub/cs-tasks.ts`, `completeTask`: a FAILED report of phase
  `fill` where the text never matched, the field is proven empty, the tab is
  closed, no cleanup error and **no Send permit was issued for the claim** is
  put back in the queue on the same approval — at most `MAX_FILL_ATTEMPTS = 4`
  attempts in all, only for screen / text-entry errors (`FILL_RETRY_ERRORS`),
  never for a verdict about the conversation (buyer wrote again, thread changed,
  seller already answered). This replaces the 16.12 position "a failed paste is
  not retried without the owner's word": his word of 18.12 is quoted above.
- `src/lib/customer-hub/owner-notify.ts`, `pendingSendAlerts`: one plain note to
  the Customer Hub topic, through the existing relay, when an automatic send
  ended FAILED/BLOCKED after the repeats, when a pressed Send has no Amazon
  confirmation after 20 min, or when an approved reply has waited 45 min for the
  screen. One Setting row per delivered note (`cs_send_alert_v2:<id>`), dropped
  after four days; nothing from before 18.12 15:00 UTC is reported. A reply the
  sender holds at that moment (CLAIMED) is never reported, and the waiting note
  tells the owner **not** to answer by hand while the case is on automatic
  sending — the sender may press Send the same minute. "The agent pressed Send"
  is said only when the click itself is on record.
- `ops/customer-service/cs_reply_uia_runner.py`, `newer_approval_replaces_claim`:
  a fresh "Try auto-send again" replaces an old local claim also when the text
  never landed (field proven empty, tab closed, no permit) — before, a lost
  acknowledgement of such a failure left the new approval unclaimed.

Independent review (Codex, GPT-6.2 Sol, read-only, 18.12): 1 P0, 5 P1, 2 P2 — all
eight fixed before the deploy; the findings are the bullets above marked by the
words "never reported", "every keyboard step", "one Setting row", "skips to the
next way", "that session only", "on record".

Deployed 18.12: sender and runner copied to the server at 10:27 ET (backups
`*.bak-20261218`, tests run there first: 160 passed); the helper restart was run
live on Salutem through `Desktop.restart_clipboard_helper()` under the screen
lease — the test text then arrived in the Windows clipboard. Hub part: commit
`fd9d9ec5d`.

Unchanged on purpose: one Send click per claim; an UNKNOWN result is never
repeated; the permit; the reader (read-only, no Invoke/SetValue).

## Still open

1. **The screen is shared.** The sender waits while any other VPS-queue task holds
   the Salutem lease; a queue task that died while `running` keeps the lease until
   someone closes it by hand (`vps_queue.py reap` skips `running`). 436 of the
   sender's 25 364 runs since 01.12 ended `screen_busy`. The new 45-minute note
   makes such a wait visible; the release rule belongs to the VPS queue (Jackie).
2. **The post-send read-back** still fails (`UIA refused: message_layout` /
   `sent_text_not_read_back`), so every send is reported UNKNOWN and Amazon's mail
   settles it — 23 of 23 so far, within seconds to five minutes.
3. **Why `rdpclip.exe` hung** is not known (it started at the 10.12 logon). The
   sender now repairs it by itself; the cause may come back.
4. **A note can be delivered twice** if two relay runs overlap (the relay asks,
   posts, then acknowledges). The relay is one cron job every two minutes; a
   double note is noise, not a double send.

## An alternative line — for the owner to choose

- **A. Keep this line** with today's repairs. No decision needed.
- **B. Take RDP out of sending** — a small agent on the Salutem VPS itself that
  puts the text into the reply field and presses Send through UI Automation, in
  the disconnected session the reader already uses. No clipboard, no keyboard
  over RDP, the screen is needed for seconds instead of 3–4 minutes. Needs a
  supervised trial without sending (it is not proven that Seller Central's field
  accepts a value set this way) and a review like every other piece of this line.
- **C. Reply by email** to the buyer's encrypted `@marketplace.amazon.com` address
  from the seller's authorised address. Amazon lists this as an approved channel
  next to Seller Central ([Seller Central help: Buyer-Seller Messaging Service](https://sellercentral.amazon.com/gp/help/external/200389080),
  [Communication guidelines](https://sellercentral.amazon.com/help/hub/reference/external/G1701));
  a message from an address that is not authorised is rejected. No screen at
  all. It contradicts his standing rule "replies only through Seller Central on
  the account's VPS" — his decision. Not verified: whether such a reply counts
  for the 24-hour response metric exactly like a Seller Central one.
- Not an option: the SP-API Messaging API. Amazon's documentation says it
  "cannot be used to respond to messages from buyers"
  ([Messaging API v1 use case guide](https://developer-docs.amazon.com/sp-api/docs/messaging-api-v1-use-case-guide)).

Related: [[customer-hub-owner-rules-and-send-audit-2026-12-16]],
[[customer-hub-send-recovery-2026-11-30]], [[customer-hub-vps-send]],
[[customer-hub-mail-queue-2026-11-29]], [[customer-hub]].
