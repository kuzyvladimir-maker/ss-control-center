/**
 * Разбор строки статуса реестра Джеки в поля.
 *
 * Пример: «DENIED_EMAIL_2026-12-09_24087084041; REFILE_PENDING; NO_NEW_CASE_SENT».
 * Токены разделены «;» или «|», каждый начинается со слова-состояния, затем
 * идут дата и номер кейса. Последний токен со словом-состоянием — текущее
 * состояние строки; CREDITED в любом месте — окончательное.
 */

export type RowState = "NOT_FILED" | "IN_WORK" | "DENIED" | "APPROVED" | "CREDITED" | "SKIPPED" | "UNKNOWN";

/** Состояние кейса Amazon. */
export type CaseStatus =
  | "AWAITING"
  | "ESCALATED"
  | "DENIED"
  | "AUTO_CLOSED"
  | "APPROVED"
  | "CREDITED"
  | "PARTIAL"
  | "SUPERSEDED";

const WORD_STATE: Record<string, RowState> = {
  NEW: "NOT_FILED",
  NEEDS: "NOT_FILED",
  UNSENT: "NOT_FILED",
  FILED: "IN_WORK",
  REFILED: "IN_WORK",
  SENT: "IN_WORK",
  SUBMITTED: "IN_WORK",
  PENDING: "IN_WORK",
  NEWCASE: "IN_WORK",
  REQUESTED: "IN_WORK",
  REPLIED: "IN_WORK",
  ESCALATED: "IN_WORK",
  INTERNAL: "IN_WORK",
  FOLLOWUP: "IN_WORK",
  REREVIEW: "IN_WORK",
  ADDED: "IN_WORK",
  DENIED: "DENIED",
  REJECTED: "DENIED",
  CLOSED: "DENIED",
  APPROVAL: "APPROVED",
  APPROVED: "APPROVED",
  CREDITED: "CREDITED",
  SKIPPED: "SKIPPED",
};

export interface StatusToken {
  raw: string;
  word: string;
  state: RowState | null;
  caseId: string | null;
  date: string | null;
}

export interface ParsedStatus {
  state: RowState;
  tokens: StatusToken[];
  lastCaseId: string | null;
  lastDate: string | null;
  nextFollowUp: string | null;
  checkBy: string | null;
  refilePending: boolean;
  autoClosed: boolean;
}

const CASE_RE = /(?:^|[_\s#])(2\d{10})(?=$|[_\s.,;)])/;

function tokenDate(raw: string): string | null {
  const iso = /(20\d{2})-(\d{2})-(\d{2})/.exec(raw);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const compact = /(?:^|_)(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])(?=$|_)/.exec(raw);
  return compact ? `${compact[1]}-${compact[2]}-${compact[3]}` : null;
}

export function parseStatus(statusRaw: string | null | undefined): ParsedStatus {
  const raw = (statusRaw ?? "").trim();
  const tokens: StatusToken[] = raw
    .split(/\s*[;|]\s*/)
    .filter(Boolean)
    .map((t) => {
      const word = t.split(/[_\s(]/, 1)[0].toUpperCase();
      // «NEXT_FU_…», «CHECK_BY_…» и т.п. внутри токена — не новое состояние.
      return { raw: t, word, state: WORD_STATE[word] ?? null, caseId: CASE_RE.exec(t)?.[1] ?? null, date: tokenDate(t.replace(/(NEXT_FU|CHECK_BY)_20\d{2}-\d{2}-\d{2}/g, "")) };
    });
  let state: RowState = "UNKNOWN";
  for (const t of tokens) if (t.state) state = t.state;
  if (tokens.some((t) => t.state === "CREDITED")) state = "CREDITED";
  if (!raw) state = "NOT_FILED";
  const withCase = tokens.filter((t) => t.caseId);
  const withDate = tokens.filter((t) => t.date);
  return {
    state,
    tokens,
    lastCaseId: withCase.at(-1)?.caseId ?? null,
    lastDate: withDate.at(-1)?.date ?? null,
    nextFollowUp: /NEXT_FU_(20\d{2}-\d{2}-\d{2})/.exec(raw)?.[1] ?? null,
    checkBy: /CHECK_BY_(20\d{2}-\d{2}-\d{2})/.exec(raw)?.[1] ?? null,
    refilePending: /REFILE_PENDING|REOPEN_OR_REFILE/.test(raw),
    autoClosed: /CLOSED_NO_RESPONSE|AUTO_?CLOSED/.test(raw),
  };
}

/** Статус конкретного кейса по токену, где он упомянут. */
export function caseStatusOfToken(t: StatusToken): CaseStatus {
  switch (t.word) {
    case "DENIED":
    case "REJECTED":
      return "DENIED";
    case "CLOSED":
      return /NO_RESPONSE|AUTO/.test(t.raw) ? "AUTO_CLOSED" : "DENIED";
    case "APPROVAL":
    case "APPROVED":
      return "APPROVED";
    case "CREDITED":
      return "CREDITED";
    case "ESCALATED":
    case "INTERNAL":
    case "REREVIEW":
      return "ESCALATED";
    default:
      return "AWAITING";
  }
}

export function caseStatusOfRowState(s: RowState): CaseStatus {
  switch (s) {
    case "DENIED":
      return "DENIED";
    case "APPROVED":
      return "APPROVED";
    case "CREDITED":
      return "CREDITED";
    default:
      return "AWAITING";
  }
}

/** Слова токена, которые означают подачу (дата подачи кейса). */
export const FILING_WORDS = new Set(["FILED", "REFILED", "SENT", "SUBMITTED", "NEWCASE", "ADDED"]);
/** Слова токена, которые означают ответ Amazon. */
export const REPLY_WORDS = new Set(["DENIED", "REJECTED", "CLOSED", "APPROVAL", "APPROVED", "REQUESTED", "ESCALATED", "INTERNAL", "CREDITED"]);
