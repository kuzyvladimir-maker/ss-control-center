/**
 * Реестр штрафов Buy Shipping: строки, разбор CSV и деньги в центах.
 *
 * Правила финансового контракта (penalty-dashboard/SPEC.md Джеки, перенесено
 * 16.12.2026):
 *   • деньги — только целые центы; «неизвестно» = null и никогда не 0;
 *   • сумма с точностью больше двух знаков — некорректная строка, а не округление;
 *   • транзакции дедуплицируются по transactionId, побеждает первая.
 *
 * Модуль чистый (без базы), его используют мост, тесты и сверка с Python.
 */

export interface PenaltyRow {
  transactionId: string;
  postedUtc: string | null;
  dateEt: string | null;
  orderId: string | null;
  amountCents: number;
  labelPaidCents: number | null;
  carrierChargeCents: number | null;
  carrier: string | null;
  tracking: string | null;
  declared: string | null;
  audited: string | null;
  cls: string | null;
  disputable: string | null;
  reason: string | null;
  precedent: string | null;
  caseIds: string | null; // «a|b|c»
  statusRaw: string | null;
  creditTx: string | null;
  creditDate: string | null;
  firstSeenEt: string | null;
  source: string | null;
}

export interface CreditRow {
  transactionId: string;
  postedUtc: string | null;
  dateEt: string | null;
  amountCents: number;
  kind: string | null;
  matchedOrder: string | null;
  matchedIn: string | null;
  firstSeenEt: string | null;
}

export interface QueueRow {
  rowNo: number;
  orderId: string | null;
  date: string | null;
  carrier: string | null;
  cls: string | null;
  amountCents: number | null;
  tracking: string | null;
  declared: string | null;
  audited: string | null;
  storeName: string | null;
  vps: string | null;
  caseIds: string | null;
  statusRaw: string | null;
}

export type SourceStatus = "ok" | "partial" | "missing" | "error";

export interface SourceInfo {
  id: string;
  status: SourceStatus;
  rows: number;
  badRows: number;
  mtimeUtc: string | null;
  ageHours: number | null;
  stale: boolean | null;
  error: string | null;
  optional?: boolean;
  paused?: boolean;
}

/** «6.41» → 641. Больше двух знаков после точки или мусор — ошибка (как Decimal в Python). */
export function toCents(value: unknown): number {
  const s = String(value ?? "").trim();
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) throw new Error("invalid amount");
  const frac = m[3] ?? "";
  // Python: Decimal('6.410') имеет exponent -3 → «invalid precision».
  if (frac.length > 2) throw new Error("invalid precision");
  const cents = Number(m[2] || "0") * 100 + Number((frac + "00").slice(0, 2));
  return m[1] === "-" ? -cents : cents;
}

export function toCentsOrNull(value: unknown): number | null {
  const s = String(value ?? "").trim();
  if (!s) return null;
  try {
    return toCents(s);
  } catch {
    return null;
  }
}

const nz = (v: string | undefined | null) => {
  const s = (v ?? "").trim();
  return s === "" ? null : s;
};

/** Минимальный RFC 4180: кавычки, запятые и переводы строк внутри полей. */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      out.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    out.push(row);
  }
  return out;
}

interface ParsedTable {
  header: string[];
  records: Array<{ values: Record<string, string>; extra: boolean; short: boolean }>;
}

function table(text: string): ParsedTable {
  const rows = parseCsv(text);
  const header = rows[0] ?? [];
  const records = [];
  for (const r of rows.slice(1)) {
    // csv.DictReader пропускает полностью пустые строки.
    if (r.length === 1 && r[0] === "") continue;
    const values: Record<string, string> = {};
    header.forEach((h, i) => {
      if (i < r.length) values[h] = r[i];
    });
    records.push({ values, extra: r.length > header.length, short: r.length < header.length });
  }
  return { header, records };
}

export const PEN_REQUIRED = ["transaction_id", "amount_usd", "case_id", "status", "order_id", "carrier", "class", "posted_utc", "credit_tx"];
export const CREDIT_REQUIRED = ["transaction_id", "amount_usd", "kind", "matched_order", "matched_in"];
export const QUEUE_REQUIRED = ["order_id", "case_id", "amount_usd", "status", "class", "store"];

export interface RawSource {
  text: string | null; // null — файла нет
  mtimeUtc?: string | null;
}

function sourceShell(id: string, src: RawSource, now: Date, staleHours: number): SourceInfo {
  const info: SourceInfo = {
    id,
    status: "missing",
    rows: 0,
    badRows: 0,
    mtimeUtc: src.mtimeUtc ?? null,
    ageHours: null,
    stale: null,
    error: null,
  };
  if (src.mtimeUtc) {
    const t = new Date(src.mtimeUtc).getTime();
    if (!Number.isNaN(t)) {
      info.ageHours = Math.round(((now.getTime() - t) / 3600_000) * 100) / 100;
      info.stale = info.ageHours > staleHours;
    }
  }
  return info;
}

/**
 * Разбор файла-источника с той же логикой «плохих строк», что в
 * dashboard_data._source: лишние колонки, короткая строка, пустой ключ,
 * некорректная сумма — строка отбрасывается и считается в badRows.
 */
function readSource<T>(
  id: string,
  src: RawSource,
  required: string[],
  map: (v: Record<string, string>, rowNo: number) => T,
  opts: { now: Date; staleHours: number; money: boolean; keyed: boolean }
): { rows: T[]; info: SourceInfo } {
  const info = sourceShell(id, src, opts.now, opts.staleHours);
  if (src.text == null) {
    info.error = "Источник отсутствует";
    return { rows: [], info };
  }
  const t = table(src.text);
  const missing = required.filter((k) => !t.header.includes(k));
  if (missing.length) {
    info.status = "error";
    info.error = "Отсутствуют обязательные колонки: " + [...missing].sort().join(", ");
    return { rows: [], info };
  }
  const rows: T[] = [];
  let rowNo = 0;
  for (const rec of t.records) {
    info.rows++;
    rowNo++;
    const v = rec.values;
    const bad =
      rec.extra ||
      rec.short && required.some((k) => v[k] === undefined) ||
      !(v.transaction_id || v.case_id || v.order_id) ||
      (opts.keyed && !(v.transaction_id ?? "").trim());
    if (bad) {
      info.badRows++;
      continue;
    }
    if (opts.money) {
      try {
        toCents(v.amount_usd);
      } catch {
        info.badRows++;
        continue;
      }
    }
    rows.push(map(v, rowNo));
  }
  info.status = info.badRows ? "partial" : "ok";
  return { rows, info };
}

export interface LedgerFiles {
  penalties: RawSource;
  credits: RawSource;
  queue: RawSource;
}

export interface ParsedLedger {
  penalties: PenaltyRow[];
  credits: CreditRow[];
  queue: QueueRow[];
  sources: SourceInfo[];
}

export function parseLedgerFiles(
  store: string,
  files: LedgerFiles,
  opts: { now?: Date; staleHours?: number } = {}
): ParsedLedger {
  const now = opts.now ?? new Date();
  const staleHours = opts.staleHours ?? 48;
  const pen = readSource(
    `${store}/penalties.csv`,
    files.penalties,
    PEN_REQUIRED,
    (v): PenaltyRow => ({
      transactionId: v.transaction_id.trim(),
      postedUtc: nz(v.posted_utc),
      dateEt: nz(v.date_et),
      orderId: nz(v.order_id),
      amountCents: toCents(v.amount_usd),
      labelPaidCents: toCentsOrNull(v.label_paid_usd),
      carrierChargeCents: toCentsOrNull(v.carrier_charge_usd),
      carrier: nz(v.carrier),
      tracking: nz(v.tracking),
      declared: nz(v.declared),
      audited: nz(v.audited),
      cls: nz(v.class),
      disputable: nz(v.disputable),
      reason: nz(v.reason),
      precedent: nz(v.precedent),
      caseIds: nz(v.case_id),
      statusRaw: nz(v.status),
      creditTx: nz(v.credit_tx),
      creditDate: nz(v.credit_date),
      firstSeenEt: nz(v.first_seen_et),
      source: nz(v.source),
    }),
    { now, staleHours, money: true, keyed: true }
  );
  const cr = readSource(
    `${store}/credits.csv`,
    files.credits,
    CREDIT_REQUIRED,
    (v): CreditRow => ({
      transactionId: v.transaction_id.trim(),
      postedUtc: nz(v.posted_utc),
      dateEt: nz(v.date_et),
      amountCents: toCents(v.amount_usd),
      kind: nz(v.kind),
      matchedOrder: nz(v.matched_order),
      matchedIn: nz(v.matched_in),
      firstSeenEt: nz(v.first_seen_et),
    }),
    { now, staleHours, money: true, keyed: true }
  );
  const q = readSource(
    `${store}/queue.csv`,
    files.queue,
    QUEUE_REQUIRED,
    (v, rowNo): QueueRow => ({
      rowNo,
      orderId: nz(v.order_id),
      date: nz(v.date),
      carrier: nz(v.carrier),
      cls: nz(v.class),
      amountCents: toCentsOrNull(v.amount_usd),
      tracking: nz(v.tracking),
      declared: nz(v.declared),
      audited: nz(v.audited),
      storeName: nz(v.store),
      vps: nz(v.vps),
      caseIds: nz(v.case_id),
      statusRaw: nz(v.status),
    }),
    { now, staleHours, money: false, keyed: false }
  );
  return { penalties: pen.rows, credits: cr.rows, queue: q.rows, sources: [pen.info, cr.info, q.info] };
}

/** Список кейсов строки: «a|b;c» → [a, b, c] без повторов, порядок сохраняется. */
export function caseList(value: string | null | undefined): string[] {
  const out: string[] = [];
  for (const x of (value ?? "").split(/[|;]/)) {
    const s = x.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Внутренний id аккаунта ↔ имя папки реестра Джеки. */
export const STORE_FOLDER: Record<string, string> = { store1: "salutem", store3: "amzcommerce" };
export const FOLDER_STORE: Record<string, string> = { salutem: "store1", amzcommerce: "store3" };
