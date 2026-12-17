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
import { amazonSafe } from "../src/lib/adjustments/recovery/grounds";

async function main() {
  const dry = process.argv.includes("--dry-run");
  const jobs = await prisma.adjustmentJob.findMany({ where: { status: { in: ["READY", "REVIEW"] }, body: { not: null }, type: { notIn: ["HARVEST_AUDIT", "VERIFY_PAYMENTS"] } } });
  let changed = 0;
  for (const j of jobs) {
    const body = amazonSafe(j.body!);
    const subject = j.subject ? amazonSafe(j.subject) : j.subject;
    const steps = j.stepsTaken ? amazonSafe(j.stepsTaken) : j.stepsTaken;
    const toReady = j.status === "REVIEW";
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
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
