/**
 * Ручной прогон конвейера возврата штрафов из локальной папки с CSV
 * (снимок реестра) — для первичной загрузки и проверки. В обычной работе
 * реестр приходит сам раз в час через /api/adjustments/ledger-sync.
 *
 *   node --env-file=.env --import tsx scripts/adjustments-recovery-sync.ts <dir> [--no-engine]
 *
 * <dir> содержит penalties.csv, credits.csv, queue.csv (и, если есть,
 * <name>.mtime с unix-временем изменения файла на сервере).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ingestLedger, rebuildModel, runEngine } from "../src/lib/adjustments/recovery/sync";
import { buildDashboard } from "../src/lib/adjustments/recovery/dashboard";

async function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: adjustments-recovery-sync.ts <dir> [--no-engine]");
  const read = (name: string) => {
    const p = join(dir, `${name}.csv`);
    if (!existsSync(p)) return { text: null, mtimeUtc: null };
    const m = join(dir, `${name}.mtime`);
    const mtime = existsSync(m) ? new Date(Number(readFileSync(m, "utf8").trim()) * 1000) : statSync(p).mtime;
    return { text: readFileSync(p, "utf8"), mtimeUtc: mtime.toISOString() };
  };
  const now = new Date();
  const ingest = await ingestLedger("store1", { penalties: read("penalties"), credits: read("credits"), queue: read("queue") }, now);
  console.log("ingest", JSON.stringify({ penalties: ingest.penalties, credits: ingest.credits, queue: ingest.queue }));
  const rebuild = await rebuildModel("store1", now);
  console.log("model", JSON.stringify({ cases: rebuild.cases, lines: rebuild.lines, allocations: rebuild.allocations }));
  if (!process.argv.includes("--no-engine")) console.log("engine", JSON.stringify(await runEngine("store1", now, rebuild.model)));
  const d = await buildDashboard("store1", { snapshot: true });
  console.log("money", JSON.stringify(d.money));
  console.log("pipeline", JSON.stringify(d.pipeline.map((p) => [p.key, p.count, p.cents])));
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
