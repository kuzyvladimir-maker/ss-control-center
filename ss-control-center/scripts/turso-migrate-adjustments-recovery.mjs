// Turso migration: возврат штрафов Buy Shipping — реестр, кейсы, кредиты,
// задания VPS и почасовые снимки (16.12.2026).
//
// Только добавление: CREATE TABLE / CREATE INDEX. Существующие таблицы не
// трогаются. SQL берётся из prisma/migrations/20261216180000_adjustments_recovery
// и переписывается в IF NOT EXISTS, поэтому повторный прогон безопасен.
//
//   node scripts/turso-migrate-adjustments-recovery.mjs
//   node scripts/turso-migrate-adjustments-recovery.mjs --dry-run

import { createClient } from "@libsql/client";
import { readFileSync } from "node:fs";

function clean(v) {
  if (!v) return v;
  return v.trim().replace(/^['"]|['"]$/g, "");
}

function loadEnvFile(path = ".env") {
  const out = {};
  try {
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (m) out[m[1]] = clean(m[2]);
    }
  } catch {
    // нет файла — переменные уже в окружении
  }
  return out;
}

const fileEnv = loadEnvFile();
const url = clean(process.env.TURSO_DATABASE_URL) || fileEnv.TURSO_DATABASE_URL;
const authToken = clean(process.env.TURSO_AUTH_TOKEN) || fileEnv.TURSO_AUTH_TOKEN;
const dryRun = process.argv.includes("--dry-run");
if (!url || !authToken) {
  console.error("Missing TURSO_DATABASE_URL / TURSO_AUTH_TOKEN");
  process.exit(1);
}

const sql = readFileSync(
  new URL("../prisma/migrations/20261216180000_adjustments_recovery/migration.sql", import.meta.url),
  "utf8"
);
const statements = sql
  .split(/;\s*\n/)
  .map((s) => s.replace(/^--.*$/gm, "").trim())
  .filter(Boolean)
  .map((s) =>
    s
      .replace(/^CREATE TABLE "/, 'CREATE TABLE IF NOT EXISTS "')
      .replace(/^CREATE UNIQUE INDEX "/, 'CREATE UNIQUE INDEX IF NOT EXISTS "')
      .replace(/^CREATE INDEX "/, 'CREATE INDEX IF NOT EXISTS "')
  );

const client = createClient({ url, authToken });
console.log(`→ Target: ${url.split("@")[1] || url}; statements: ${statements.length}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function exec(stmt, attempts = 5) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await client.execute({ sql: stmt });
    } catch (e) {
      const transient = String(e?.message || "").includes("502") || e?.code === "SERVER_ERROR";
      if (!transient || i === attempts) throw e;
      await sleep(1000 * 2 ** (i - 1));
    }
  }
}

for (const stmt of statements) {
  const head = stmt.split("\n")[0];
  if (!/^CREATE (TABLE|UNIQUE INDEX|INDEX) IF NOT EXISTS/.test(head)) {
    throw new Error(`неожиданный оператор (разрешены только CREATE): ${head}`);
  }
  if (dryRun) {
    console.log(`[dry-run] ${head}`);
    continue;
  }
  await exec(stmt);
  await sleep(200);
  console.log(`✓ ${head}`);
}

// Колонки, добавленные позже (17.12.2026): ADD COLUMN только если её нет.
const LATER_COLUMNS = [["AdjustmentJob", "stepsTaken", "TEXT"]];
for (const [table, col, type] of LATER_COLUMNS) {
  const info = await exec(`PRAGMA table_info("${table}")`);
  if (info.rows.some((r) => String(r.name) === col)) {
    console.log(`· ${table}.${col} — уже есть`);
    continue;
  }
  const stmt = `ALTER TABLE "${table}" ADD COLUMN "${col}" ${type}`;
  if (dryRun) console.log(`[dry-run] ${stmt}`);
  else {
    await exec(stmt);
    console.log(`+ ${table}.${col}`);
  }
}

if (!dryRun) {
  const t = await exec(
    `SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'AdjustmentLedger%' OR name IN ('AdjustmentCase','AdjustmentCaseLine','AdjustmentCaseEvent','AdjustmentCreditAllocation','AdjustmentJob','AdjustmentKpiSnapshot'))`
  );
  console.log(`✓ таблиц на месте: ${t.rows.length}/10`);
}
client.close();
