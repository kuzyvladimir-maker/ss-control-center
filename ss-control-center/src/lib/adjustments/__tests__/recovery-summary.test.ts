/**
 * Сверка переноса дашборда «Возвраты Amazon» с Python-оригиналом Джеки.
 *
 * Вместо закреплённых чисел старого снимка (422 строки в
 * test_live_salutem_known_values) запускаем оба расчёта на одном и том же
 * снимке реестра 15.12.2026 и требуем совпадения до цента. Так тест не
 * устаревает, когда реестр растёт: меняется снимок — меняются обе стороны.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseLedgerFiles, toCents, caseList } from "../recovery/ledger";
import { buildRecoverySummary, statusFamily } from "../recovery/summary";

const HANDOFF = resolve(__dirname, "../../../../../docs/adjustments-handoff-2026-12-15");
const SNAP = join(HANDOFF, "data/salutem");
const PY = join(HANDOFF, "penalty-dashboard");
const NOW = new Date("2026-12-15T18:00:00Z");

function snapshotLedger() {
  const read = (f: string) => ({
    text: readFileSync(join(SNAP, f), "utf8"),
    mtimeUtc: statSync(join(SNAP, f)).mtime.toISOString(),
  });
  return parseLedgerFiles("salutem", { penalties: read("penalties.csv"), credits: read("credits.csv"), queue: read("queue.csv") }, { now: NOW });
}

test("toCents follows Python Decimal rules", () => {
  assert.equal(toCents("6.41"), 641);
  assert.equal(toCents(" 17.5 "), 1750);
  assert.equal(toCents("3"), 300);
  assert.equal(toCents("-0.07"), -7);
  assert.throws(() => toCents("6.410"));
  assert.throws(() => toCents(""));
  assert.throws(() => toCents("abc"));
});

test("statusFamily uses the first token only", () => {
  assert.equal(statusFamily("FILED_2026-10-07_22422031321"), "FILED");
  assert.equal(statusFamily("APPROVAL_NOT_VERIFIED_CREDIT"), "OTHER");
  assert.equal(statusFamily("DENIED_EMAIL_2026-12-09_x; REFILE_PENDING"), "DENIED");
  assert.equal(statusFamily(""), "OTHER");
  assert.deepEqual(caseList("a|b;a| c"), ["a", "b", "c"]);
});

test("snapshot 15.12: 560 rows, $3,492.84, unique transactions", { skip: !existsSync(SNAP) }, () => {
  const L = snapshotLedger();
  const s = buildRecoverySummary({ salutem: { ...L, sources: L.sources } }, { now: NOW });
  const t = s.stores.salutem.totals;
  assert.equal(t.accrued_tx_count, 560);
  assert.equal(t.accrued_cents, 349284);
  // Подтверждённые кредиты ⊇ привязанные; без привязки виден отдельно.
  assert.ok((t.unlinked_credit_cents ?? 0) <= (t.confirmed_credited_cents ?? 0));
  // Нарастающий итог сходится с итогом.
  const last = s.cumulative_chart.points.at(-1);
  assert.equal(last?.cumulative_cents, t.confirmed_credited_cents);
});

function pythonSummary(): Record<string, unknown> | null {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
  } catch {
    return null;
  }
  // dashboard_data ждёт data_root/cases/<store>/{penalties,credits,queue}.csv
  const root = mkdtempSync(join(tmpdir(), "adj-parity-"));
  mkdirSync(join(root, "cases/salutem"), { recursive: true });
  for (const f of ["penalties.csv", "credits.csv", "queue.csv"]) symlinkSync(join(SNAP, f), join(root, "cases/salutem", f));
  const script = `
import json, sys
from datetime import datetime, timezone
sys.path.insert(0, ${JSON.stringify(PY)})
import dashboard_data as dd
s = dd.build_summary(${JSON.stringify(root)}, approvals_path=${JSON.stringify(join(root, "none.csv"))},
    now=datetime(2026,12,15,18,0,tzinfo=timezone.utc))
st = s["stores"]["salutem"]
print(json.dumps({"totals": s["totals"], "store_totals": st["totals"], "by_case": st["by_case"],
  "by_status": st["by_status"], "by_class": st["by_class"], "by_carrier": st["by_carrier"],
  "scope": st["scope"], "unassigned": st["unassigned_case"], "cumulative": s["cumulative_chart"],
  "chart": s["chart"], "tx_evidence": [[t["transaction_id"], t["evidence"], t["confirmed_credited_cents"]] for t in st["transactions"]],
  "credit_evidence": [[c["transaction_id"], c["evidence"]] for c in st["credits"]],
  "warning_codes": sorted({w["code"] for w in s["warnings"]})}))
`;
  const out = execFileSync("python3", ["-I", "-c", script], { encoding: "utf8", maxBuffer: 64 << 20 });
  return JSON.parse(out);
}

test("parity with Python dashboard_data.build_summary to the cent", { skip: !existsSync(join(PY, "dashboard_data.py")) }, () => {
  const py = pythonSummary();
  if (!py) return;
  const L = snapshotLedger();
  const ts = buildRecoverySummary({ salutem: L }, { now: NOW });
  const st = ts.stores.salutem;
  const strip = (t: Record<string, unknown>) => {
    const { approved_credit_match: _drop, ...rest } = t as Record<string, unknown>;
    void _drop;
    return rest;
  };
  assert.deepEqual(st.totals, strip(py.store_totals as Record<string, unknown>));
  assert.deepEqual(ts.totals, py.totals);
  assert.deepEqual(st.by_case, py.by_case);
  assert.deepEqual(st.by_status, py.by_status);
  assert.deepEqual(st.by_class, py.by_class);
  assert.deepEqual(st.by_carrier, py.by_carrier);
  assert.deepEqual(st.scope, py.scope);
  assert.deepEqual(st.unassigned_case, py.unassigned);
  assert.deepEqual(ts.cumulative_chart, py.cumulative);
  assert.deepEqual(ts.chart, py.chart);
  assert.deepEqual(
    st.transactions.map((t) => [t.transaction_id, t.evidence, t.confirmed_credited_cents]),
    py.tx_evidence
  );
  assert.deepEqual(st.credits.map((c) => [c.transaction_id, c.evidence]), py.credit_evidence);
  const codes = [...new Set(ts.warnings.map((w) => w.code))].sort();
  assert.deepEqual(codes, py.warning_codes);
});
