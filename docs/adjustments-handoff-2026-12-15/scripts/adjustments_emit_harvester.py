#!/usr/bin/env python3
"""Собирает JS-харвестер (одна строка) для консоли Chrome на VPS Salutem.

Механизм тот же, что нашёл предыдущий прогон (adjustments_audit_scrape.ts):
  /payments/api/events-view?...fiqlFiltersString=(orderId==<ID>)  -> rowIdentifier = financialEventId
  /payments/api/event-details?financialEventId=<ID>

usage: adjustments_emit_harvester.py <start> <count> [out.js]
       берёт срез группы `rest` из order_batches.json, пропуская уже собранные в raw_rest.json
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BATCHES = ROOT / "data/adjustments/order_batches.json"
RAW_REST = ROOT / "data/adjustments/raw_rest.json"

JS = """
window.__RES = {}; window.__ERR = []; window.__P = 'init';
window.__harvest = async function (orders) {
  let n = 0;
  for (const oid of orders) {
    n++;
    try {
      const vr = await fetch('/payments/api/events-view?limit=50&offset=1&accountType=ALL&fiqlFiltersString=(orderId%3D%3D' + oid + ')&sortType=DESC', { credentials: 'include', headers: { accept: 'application/json' } });
      if (vr.status !== 200) { window.__ERR.push([oid, 'view', vr.status]); continue; }
      const vj = await vr.json();
      const rows = (vj.tableRows || []).map(function (tr) { const o = { id: tr.rowIdentifier }; (tr.tableCells || []).forEach(function (c) { o[c.columnIdentifier] = c.value; }); return o; });
      const amt = function (v) { if (!v) return null; if (v.currency) return v.currency.amount; if (v.linkBody && v.linkBody.currency) return v.linkBody.currency.amount; return null; };
      const summary = rows.map(function (o) { return { id: o.id, dateMs: o.POSTED_DATE ? o.POSTED_DATE.dateEpochMillis : null, type: o.TRANSACTION_TYPE ? o.TRANSACTION_TYPE.textContent : null, desc: o.DESCRIPTION ? o.DESCRIPTION.textContent : null, total: amt(o.TOTAL) }; });
      const picks = summary.filter(function (o) { return /Shipping services/i.test(o.type || '') && /Adjustment/i.test(o.desc || ''); });
      const det = {};
      for (const p of picks) {
        await new Promise(function (r) { setTimeout(r, 250); });
        const dr = await fetch('/payments/api/event-details?financialEventId=' + encodeURIComponent(p.id), { credentials: 'include', headers: { accept: 'application/json' } });
        det[p.id] = dr.status === 200 ? await dr.json() : { __status: dr.status };
      }
      window.__RES[oid] = { rows: summary, details: det };
    } catch (e) { window.__ERR.push([oid, '' + e]); }
    window.__P = n + '/' + orders.length + ' ok=' + Object.keys(window.__RES).length + ' err=' + window.__ERR.length;
    await new Promise(function (r) { setTimeout(r, 300); });
  }
  window.__P = 'DONE ' + Object.keys(window.__RES).length + '/' + orders.length + ' err=' + window.__ERR.length;
};
window.__harvest(__ORDERS__);
"""


def pending():
    rest = json.loads(BATCHES.read_text())["rest"]
    done = set(json.loads(RAW_REST.read_text())) if RAW_REST.exists() else set()
    return [o for o in rest if o not in done]


def main():
    count = int(sys.argv[1]) if len(sys.argv) > 1 else 50
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("/tmp/harvest.js")
    todo = pending()[:count]
    out.write_text(" ".join(JS.replace("__ORDERS__", json.dumps(todo)).split("\n")))
    print("pending=%d chunk=%d -> %s" % (len(pending()), len(todo), out))


if __name__ == "__main__":
    main()
