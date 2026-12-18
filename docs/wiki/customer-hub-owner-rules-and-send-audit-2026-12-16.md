---
title: Customer Hub — owner corrections in context, send audit (2026-12-16)
type: fix + audit
source: General thread, owner request 2026-12-16 (case Bill, 112-1100526-5749839)
privacy: internal (no customer PII)
status: done (send of Bill's reply pending a free VPS screen)
updated: 2026-12-16
---

# Customer Hub: corrections saved as rules, and why replies seemed not to send

Owner (2026-12-16): «то, что я там делаю какой-то опрув или корректировки, оно
время от времени работает или не работает… я нажимаю кнопку Approve and send,
но они не уходят в Seller Central клиентам».

## Checked on the live case

- Rework with the box "Also save this feedback now as a rule" checked = action
  `wrong` → `CsOwnerRule` kind `correction` (goes to every future case) plus a
  rebuilt card. Case 112-1100526-5749839: v2 card says the product is kept in
  the refrigerator and shipped chilled, as asked. Approved 18:07 ET, SEND task
  queued (auto).

## Fix 1 — corrections carry their case

12 active general rules; several are about one case only ("данный товар —
охлаждёнка", "ежевика закончилась, положили виноград"), with no product named.
Without context the writer could make frozen orders "chilled".
`message-analyzer.ts` now renders each rule with the order and product it was
said about, and instructs that "this product / this order" corrections apply
only to the same product or situation. Rule texts are unchanged.

## Audit — sends since 2026-11-29 (20 approved replies)

| Outcome | Count |
|---|---|
| Sender clicked Send, Amazon confirmation 2–5 min later (`responseSentVia = VPS_AGENT`) | 19 |
| Paste did not land (`phase fill`, field empty, tab closed), nothing sent, no auto-retry; owner closed it by hand 10 h later (111-2110079-5013859) | 1 |

Why it looked "not sent":
- The sender's own `verify` step fails since 04.12 (`UIA refused: message_layout`),
  so attempts report `UNKNOWN`; the mail confirmation then closes the task with
  the label "Already answered via SELLER_CENTRAL". **Fix 2** (`answered.ts`):
  such a task is now labelled "Sent by the VPS sender; Amazon confirmed it at …".
- Waits: the sender types only when the Salutem VPS screen is free (lease held by
  other VPS-queue tasks). One wait reached 17 h.
- A failed paste is not retried automatically (hub requires `paste_verified` for
  the technical retry). Not changed: it is part of the no-double-send guard; a
  change needs the owner's word.

Open follow-ups: verify step `message_layout` refusal; owner decision on
auto-retry after a paste that never landed.

Related: [[customer-hub-send-recovery-2026-11-30]],
[[customer-hub-vps-reply-executor-2026-11-29]], [[customer-hub]]. The clipboard's real
cause and the automatic repeat that replaced the position above:
[[customer-hub-send-line-audit-2026-12-18]].

## Bill's reply, 2026-12-16 evening

- 18:07 ET approved (auto). 18:07–18:29 sender logged `screen_busy`: the Salutem
  screen lease was held by VPS-queue task `048-shipping-templates-freight-readonly`,
  dead since 17:21 (no process, RDP unit failed) but still `status: running`, so
  `vps_queue.py reap` would not release the expired lease. Jackie closed it with
  `block` on request. **Gap:** a dead `running` task blocks every buyer reply
  until someone closes it by hand.
- 18:29–18:32 attempt: `phase fill`, `readback_hash_mismatch`, field cleared, nothing
  sent — same as 15.12. Not text length (1200 chars pasted fine on 09.12).
- Fix (`ops/customer-service/cs_reply_uia.py`, deployed to the server, backup
  `cs_reply_uia.py.bak-20261216`): read-back retried up to 6× (0.5 s apart), exact
  hash still required before Send; on mismatch `readbackDiag` (lengths, first
  differing spot, our reply text only) goes into the task result.
- Next: owner re-approves; if it fails again, `readbackDiag` names the cause.

## Root cause found and fixed (2026-12-16, 18:51–19:03 ET)

`readbackDiag` on the next attempt showed the composer held **another task's
text**: `Hello Seller Support, We dispute the carrier…` (1126 chars). The sender
puts the reply into the X clipboard (`xclip`) and presses Ctrl+V on the Windows
VPS; the RDP client (`ss_hands.sh`, `+clipboard`) did not move the new text to
Windows, which kept a stale clipboard. Proven: X clipboard read back equal to the
reply, Windows still pasted the old text on all three rounds.

Fix in `cs_reply_uia.py` (deployed, 136 tests pass):
- `prepare_paste` reads the X clipboard back (`clipboard_not_set` otherwise) and
  waits 1.5 s for RDP.
- On a wrong read-back the field is cleared, proven empty, and the approved text is
  **typed** (`ss_hands.sh type`, 200-char pieces, line breaks as Shift+Enter —
  never a submit). Up to 3 rounds; Send still needs the exact hash.

Bill's reply (requeued three times on the owner's 18:07 approval, each failed
attempt proven nothing-sent): typed round matched, Send 19:03:04 ET, Amazon
confirmation 19:03:21, `responseSentVia = VPS_AGENT`.

Still open: the post-send `verify` step cannot read the thread
(`sent_text_not_read_back` / `UIA refused: message_layout`), so attempts report
`UNKNOWN` and Amazon's mail settles them; the Windows clipboard lock on the
Salutem VPS (source: a dispute-appeal task) is not cleared; a dead `running`
VPS-queue task still blocks the screen until closed by hand.
