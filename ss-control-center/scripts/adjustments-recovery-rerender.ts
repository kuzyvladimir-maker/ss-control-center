/**
 * Перерисовать тексты открытых заданий возврата штрафов под правило amazonSafe
 * (только ASCII, перенос строки не склеивает предложения) и пересчитать sha256.
 * Задания REVIEW возвращаются в READY в режиме stop-before-submit: исправленный
 * текст должен пройти ещё одну проверку скриншотом до боевой отправки.
 *
 *   node --env-file=.env --import tsx scripts/adjustments-recovery-rerender.ts [--dry-run]
 */
import { createHash } from "node:crypto";
import { prisma } from "../src/lib/prisma";
import { amazonSafe, GROUNDS, measureChanged } from "../src/lib/adjustments/recovery/grounds";
import { cancelJob } from "../src/lib/adjustments/recovery/jobs";

async function main() {
  const dry = process.argv.includes("--dry-run");
  const jobs = await prisma.adjustmentJob.findMany({ where: { status: { in: ["READY", "REVIEW"] }, body: { not: null }, type: { notIn: ["HARVEST_AUDIT", "VERIFY_PAYMENTS"] } } });
  let changed = 0;
  for (const j of jobs) {
    const body = amazonSafe(j.body!);
    const subject = j.subject ? amazonSafe(j.subject) : j.subject;
    const steps = j.stepsTaken ? amazonSafe(j.stepsTaken) : j.stepsTaken;
    const toReady = j.status === "REVIEW" && body !== j.body;
    if (body === j.body && subject === j.subject && steps === j.stepsTaken && !toReady) continue;
    changed++;
    console.log(`${j.id} ${j.type} ${j.status}${toReady ? " → READY" : ""}${body !== j.body ? " текст" : ""}`);
    if (dry) continue;
    await prisma.adjustmentJob.update({
      where: { id: j.id },
      data: {
        body,
        subject,
        stepsTaken: steps,
        bodySha256: createHash("sha256").update(body).digest("hex"),
        ...(toReady ? { status: "READY", mode: "STOP_BEFORE_SUBMIT", resultNote: `${j.resultNote ?? ""}\nтекст переведён в ASCII (тире и переносы терялись при наборе) — нужна ещё одна проверка формы`.trim() } : {}),
      },
    });
  }
  console.log(`итого: ${changed} из ${jobs.length}${dry ? " (dry-run)" : ""}`);

  // Проверка доводов по данным: «замер не изменился» при выросшем замере → отмена,
  // решатель поставит те же строки с подходящим доводом.
  const noChange = new Set(Object.values(GROUNDS).flat().filter((g) => g.requiresNoChange).map((g) => g.key));
  const open = await prisma.adjustmentJob.findMany({ where: { status: { in: ["READY", "REVIEW"] }, groundKey: { in: [...noChange] } } });
  for (const j of open) {
    const txs = JSON.parse(j.transactions) as string[];
    const pens = await prisma.adjustmentLedgerPenalty.findMany({ where: { storeId: j.storeId, transactionId: { in: txs } } });
    const bad = pens.filter((p) => measureChanged(p.declared, p.audited) !== false);
    if (!bad.length) continue;
    console.log(`✗ ${j.id} ${j.groundKey}: ${bad.length} строк с выросшим/неизвестным замером → отмена`);
    if (!dry) await cancelJob(j.id, `довод ${j.groundKey} противоречит замеру (${bad.map((p) => p.orderId).join(", ")})`);
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
