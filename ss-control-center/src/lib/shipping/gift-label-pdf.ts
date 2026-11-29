/**
 * Printable 4x6 in gift note label for frozen orders.
 *
 * One page, 288x432 pt, black vector line art and text only (no raster, no
 * gray), so it prints cleanly on 203 / 300 DPI thermal printers.
 *
 * Text contract (storefront: note <= 250, from <= 80, both optional):
 *   - words are printed as received: no rewriting, no truncation, no ellipsis;
 *   - only invisible differences are normalised (outer / repeated spaces, line
 *     ending style, zero-width characters, Unicode space variants);
 *   - an empty note gives a card headed "A gift for you" (our text, reported
 *     separately from the customer's);
 *   - Latin (incl. Vietnamese), Greek, Cyrillic and common symbols use embedded
 *     fonts; emoji print in black and white;
 *   - an emoji the font does not know is left out and listed in
 *     plan.omittedEmoji (the storefront tells buyers emoji are not printed);
 *   - any other unprintable character (Chinese, Japanese, Korean, Arabic,
 *     Hebrew, Thai, Indic, ...) or text that cannot fit on one page throws a
 *     GiftLabelError. Letters are never dropped silently.
 *
 * Fonts travel inside the module (see ./gift-fonts), so nothing is read from
 * disk or the network at run time. Server-side only (uses node:zlib).
 *
 * Privacy: the note is never written to PDF metadata or into error messages.
 * Output is deterministic: the same input produces the same bytes.
 */
import fontkit from "@pdf-lib/fontkit";
import { gunzipSync } from "node:zlib";
import {
  LineCapStyle,
  PDFDocument,
  grayscale,
  type PDFFont,
  type PDFPage,
} from "pdf-lib";
import { GIFT_FONT_DATA } from "./gift-fonts/gift-font-data";

export const GIFT_LABEL_WIDTH = 288;
export const GIFT_LABEL_HEIGHT = 432;
export const GIFT_LABEL_FOOTER =
  "Still Frozen · Frozen Gift — Please place in freezer right away.";
/** Printed instead of a note when the buyer left it empty. */
export const GIFT_LABEL_DEFAULT_HEADLINE = "A gift for you";

/**
 * Safety limits, deliberately above the storefront's 250 / 80 (edited orders,
 * CRLF line ends). Real fit on the page is checked separately.
 */
export const GIFT_NOTE_MAX_CHARS = 1500;
export const GIFT_FROM_MAX_CHARS = 200;

export type GiftTheme = "holiday" | "birthday" | "thanks-care" | "generic";

export type GiftLabelErrorCode = "UNSUPPORTED_CHARACTERS" | "TEXT_TOO_LONG";

export type GiftLabelField = "giftNote" | "from";

export class GiftLabelError extends Error {
  readonly code: GiftLabelErrorCode;
  readonly field: GiftLabelField;
  /** "U+1F384" style list, only for UNSUPPORTED_CHARACTERS. */
  readonly codePoints: string[];

  constructor(
    code: GiftLabelErrorCode,
    field: GiftLabelField,
    message: string,
    codePoints: string[] = [],
  ) {
    super(message);
    this.name = "GiftLabelError";
    this.code = code;
    this.field = field;
    this.codePoints = codePoints;
  }
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

/** Checked top to bottom, first match wins. Phrases are matched as whole words. */
const THEME_KEYWORDS: ReadonlyArray<[GiftTheme, readonly string[]]> = [
  [
    "birthday",
    ["birthday", "birth day", "bday", "b day", "cumpleanos", "днем рождения", "день рождения", "anniversaire"],
  ],
  [
    "holiday",
    [
      "christmas",
      "xmas",
      "x mas",
      "new year",
      "new years",
      "happy holidays",
      "happy holiday",
      "holiday season",
      "season s greetings",
      "seasons greetings",
      "navidad",
      "ano nuevo",
      "рождеством",
      "новым годом",
      "joyeux noel",
    ],
  ],
  [
    "thanks-care",
    [
      "thank",
      "thanks",
      "thank you",
      "thankful",
      "grateful",
      "appreciate",
      "appreciation",
      "get well",
      "feel better",
      "speedy recovery",
      "thinking of you",
      "take care",
      "care package",
      "sympathy",
      "condolences",
      "sorry for your loss",
      "gracias",
      "спасибо",
      "выздоравливай",
      "merci",
    ],
  ],
];

export function detectGiftTheme(giftNote: string): GiftTheme {
  const words = ` ${giftNote
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
  for (const [theme, keywords] of THEME_KEYWORDS) {
    if (keywords.some((k) => words.includes(` ${k} `))) return theme;
  }
  return "generic";
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

export type GiftFontName = keyof typeof GIFT_FONT_DATA;
export type GiftTextFace = Exclude<GiftFontName, "emoji">;

interface LoadedFont {
  bytes: Uint8Array;
  font: ReturnType<typeof fontkit.create>;
  codePoints: ReadonlySet<number>;
  /** Advance in em units of a character (text) or cluster (emoji). */
  advances: Map<string, number>;
}

const loadedFonts = new Map<GiftFontName, LoadedFont>();

function loadFont(name: GiftFontName): LoadedFont {
  let loaded = loadedFonts.get(name);
  if (!loaded) {
    const bytes = gunzipSync(Buffer.from(GIFT_FONT_DATA[name], "base64"));
    const font = fontkit.create(bytes);
    loaded = { bytes, font, codePoints: new Set(font.characterSet), advances: new Map() };
    loadedFonts.set(name, loaded);
  }
  return loaded;
}

/** Emoji are wider and taller than letters; this keeps them in the line. */
const EMOJI_SCALE = 0.86;
/** Used for a character that the requested face happens not to have. */
const FALLBACK_FACES: readonly GiftTextFace[] = ["serifBold", "sans"];

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
/** User-perceived characters: an emoji sequence or letter + accents is one. */
const graphemes = (text: string) => Array.from(segmenter.segment(text), (g) => g.segment);

const covers = (name: GiftFontName, text: string) => {
  const { codePoints } = loadFont(name);
  return Array.from(text).every((ch) => codePoints.has(ch.codePointAt(0)!));
};

const textFaceFor = (face: GiftTextFace, cluster: string): GiftTextFace | undefined =>
  covers(face, cluster) ? face : FALLBACK_FACES.find((f) => covers(f, cluster));

/** True when the emoji font draws the whole cluster as one visible picture. */
function emojiPrints(cluster: string): boolean {
  const { glyphs } = loadFont("emoji").font.layout(cluster);
  return glyphs.length === 1 && glyphs[0].id !== 0 && glyphs[0].path.toSVG() !== "";
}

interface Run {
  text: string;
  font: GiftFontName;
  /** Width at size 1. */
  width: number;
}

function advance(name: GiftFontName, unit: string): number {
  const loaded = loadFont(name);
  let value = loaded.advances.get(unit);
  if (value === undefined) {
    // Nominal glyph advances: what pdf-lib's drawText() actually applies.
    const units = loaded.font.layout(unit).glyphs.reduce((sum, g) => sum + g.advanceWidth, 0);
    value = (units / loaded.font.unitsPerEm) * (name === "emoji" ? EMOJI_SCALE : 1);
    loaded.advances.set(unit, value);
  }
  return value;
}

/** Splits a line into stretches of one font; every emoji is its own stretch. */
function toRuns(face: GiftTextFace, text: string): Run[] {
  const runs: Run[] = [];
  for (const cluster of graphemes(text)) {
    const textFace = textFaceFor(face, cluster);
    if (!textFace) {
      runs.push({ text: cluster, font: "emoji", width: advance("emoji", cluster) });
      continue;
    }
    let width = 0;
    for (const ch of cluster) width += advance(textFace, ch);
    const last = runs[runs.length - 1];
    if (last?.font === textFace) {
      last.text += cluster;
      last.width += width;
    } else {
      runs.push({ text: cluster, font: textFace, width });
    }
  }
  return runs;
}

/** Printed width of a line: no kerning or ligatures, same as on paper. */
export function printedWidth(face: GiftTextFace, text: string, size: number): number {
  return toRuns(face, text).reduce((sum, run) => sum + run.width, 0) * size;
}

// ---------------------------------------------------------------------------
// Text preparation
// ---------------------------------------------------------------------------

const toCodePointLabel = (cp: number) =>
  `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;

/** Control characters and bidi embeddings / overrides are always rejected. */
const FORBIDDEN = new RegExp("[\\p{Cc}\\u202a-\\u202e]", "u");
const EMOJI = new RegExp("\\p{Extended_Pictographic}|\\p{Regional_Indicator}|\\u20e3", "u");
/** Text / emoji presentation selectors: no meaning on a black and white print. */
const PRESENTATION = /[\ufe0e\ufe0f]/g;
/** Joiners, variation selectors and tag characters print nothing by themselves. */
const INVISIBLE = new RegExp("[\\ufe00-\\ufe0f\\u200c\\u200d\\u{e0000}-\\u{e007f}]", "gu");
/** Same sign under another code, tried only if no font has the original. */
const SUBSTITUTES: Readonly<Record<string, string>> = {
  "\u2010": "-",
  "\u2011": "-",
  "\u2012": "\u2013",
  "\u2015": "\u2014",
  "\u02bc": "\u2019",
  "\u202f": "\u00a0",
};

function substitute(ch: string): string {
  const cp = ch.codePointAt(0)!;
  // Full-width ASCII, typed by East Asian keyboards.
  if (cp >= 0xff01 && cp <= 0xff5e) return String.fromCharCode(cp - 0xfee0);
  return SUBSTITUTES[ch] ?? ch;
}

type Resolved = { print: string } | { omit: string[] } | { unsupported: string[] };

/** Decides how one user-perceived character reaches the paper. */
function resolveCluster(cluster: string): Resolved {
  const labels = (text: string) => Array.from(text, (ch) => toCodePointLabel(ch.codePointAt(0)!));
  if (cluster === "\n") return { print: cluster };
  if (FORBIDDEN.test(cluster)) {
    return { unsupported: labels(cluster).filter((_, i) => FORBIDDEN.test(Array.from(cluster)[i])) };
  }
  const plain = cluster.replace(PRESENTATION, "");
  if (!plain) return { print: "" };
  if (textFaceFor("serifBold", plain) || emojiPrints(plain)) return { print: plain };
  if (EMOJI.test(plain)) return { omit: labels(cluster) };

  const mapped = Array.from(plain.replace(INVISIBLE, ""), substitute).join("");
  if (!mapped || textFaceFor("serifBold", mapped)) return { print: mapped };
  return {
    unsupported: labels(mapped).filter((_, i) => !textFaceFor("serifBold", Array.from(mapped)[i])),
  };
}

export interface GiftOmission {
  field: GiftLabelField;
  /** Code points of one emoji that was not printed. */
  codePoints: string[];
}

/** Normalises invisible differences only. Visible characters stay as they are. */
function prepareText(
  raw: string,
  field: GiftLabelField,
  maxChars: number,
): { text: string; omitted: GiftOmission[] } {
  // Cheap guard before any regex / layout work on hostile input.
  if (raw.length > maxChars * 4) throw tooLong(field);
  const unified = raw
    // Composed form, so "e" + combining accent prints as one letter.
    .normalize("NFC")
    .replace(/\r\n?|[\u000b\u000c\u0085\u2028\u2029]/g, "\n")
    // Zero-width characters, soft hyphens and direction marks print nothing.
    .replace(/[\u00ad\u200b\u200e\u200f\u2060\u2066-\u2069\ufeff]/g, "")
    .replace(/[\t\u1680\u2000-\u200a\u205f\u3000]/g, " ");
  if (unified.trim().length > maxChars) throw tooLong(field);

  const omitted: GiftOmission[] = [];
  const unsupported = new Set<string>();
  let printable = "";
  for (const cluster of graphemes(unified)) {
    const result = resolveCluster(cluster);
    if ("print" in result) printable += result.print;
    else if ("omit" in result) omitted.push({ field, codePoints: result.omit });
    else result.unsupported.forEach((label) => unsupported.add(label));
  }
  if (unsupported.size) {
    const list = Array.from(unsupported);
    throw new GiftLabelError(
      "UNSUPPORTED_CHARACTERS",
      field,
      `Gift label ${field} contains characters that cannot be printed: ${list.join(", ")}`,
      list,
    );
  }
  const text = printable
    .replace(/ {2,}/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^[ \n]+|[ \n]+$/g, "");
  // \S also treats a text made only of non-breaking spaces as empty.
  return { text: /\S/.test(text) ? text : "", omitted };
}

function tooLong(field: GiftLabelField): GiftLabelError {
  return new GiftLabelError(
    "TEXT_TOO_LONG",
    field,
    `Gift label ${field} is too long to print legibly on one 4x6 label`,
  );
}

// ---------------------------------------------------------------------------
// Line breaking
// ---------------------------------------------------------------------------

type Measure = (text: string) => number;

/**
 * Splits only words that are wider than a whole line (long links, unbroken
 * strings). Prefers to cut after punctuation; never inserts characters.
 * `glued` marks pieces that join the previous one without a space.
 */
interface Word {
  text: string;
  glued: boolean;
}

function toWords(paragraph: string, measure: Measure, maxWidth: number): Word[] {
  const words: Word[] = [];
  for (const raw of paragraph.split(" ")) {
    let rest = graphemes(raw);
    let glued = false;
    while (measure(rest.join("")) > maxWidth) {
      let fit = 1;
      while (fit < rest.length && measure(rest.slice(0, fit + 1).join("")) <= maxWidth) {
        fit += 1;
      }
      let cut = fit;
      for (let i = fit; i > fit / 2; i -= 1) {
        if ("-/_.?&=,;:\u2013\u2014".includes(rest[i - 1])) {
          cut = i;
          break;
        }
      }
      words.push({ text: rest.slice(0, cut).join(""), glued });
      rest = rest.slice(cut);
      glued = true;
    }
    words.push({ text: rest.join(""), glued });
  }
  return words;
}

const joinWords = (words: Word[], from: number, to: number) => {
  let line = words[from].text;
  for (let i = from + 1; i < to; i += 1) {
    line += (words[i].glued ? "" : " ") + words[i].text;
  }
  return line;
};

/** How awkward it is to start a new line before words[index]. */
function breakPenalty(words: Word[], index: number): number {
  const before = words[index - 1].text;
  const after = words[index].text;
  // A finished sentence is the natural place to break, a clause is next best.
  let penalty = /[.!?\u2026]$/.test(before) ? 0 : /[,;:\u2013\u2014]$/.test(before) ? 0.03 : 0.09;
  // "Pat &" / "Sam" and "Pat" / "& Sam" both read badly.
  if (/^(&|and|\+)$/i.test(before)) penalty += 0.5;
  if (/^(&|\+)$/.test(after)) penalty += 0.3;
  // A line should not start with a lone dash.
  if (/^[-\u2013\u2014]$/.test(after)) penalty += 0.5;
  // A dangling article or preposition at the end of a line.
  if (/^(a|an|the|to|of|my|our|your)$/i.test(before)) penalty += 0.12;
  return penalty;
}

interface Wrapped {
  lines: string[];
  /** Lower is better balanced; only comparable for the same text. */
  cost: number;
}

/**
 * Balanced wrap of one paragraph: the fewest possible lines, then the most even
 * and natural breaks among all layouts with that line count.
 */
function wrapParagraph(paragraph: string, measure: Measure, maxWidth: number): Wrapped {
  const words = toWords(paragraph, measure, maxWidth);
  const n = words.length;

  const space = measure(" ");
  const gap = (i: number) => (words[i].glued ? 0 : space);
  // Prefix sums make the width of any word range a constant-time lookup.
  const sums = [0];
  words.forEach((w, i) => sums.push(sums[i] + gap(i) + measure(w.text)));
  const rangeWidth = (from: number, to: number) => sums[to] - sums[from] - gap(from);
  // Summed widths can differ from a direct measurement in the last float digit.
  const limit = maxWidth + 1e-6;

  let lineCount = 1;
  for (let start = 0, i = 1; i < n; i += 1) {
    if (rangeWidth(start, i + 1) > limit) {
      start = i;
      lineCount += 1;
    }
  }
  if (lineCount === 1) return { lines: [joinWords(words, 0, n)], cost: 0 };

  const target = Math.min(maxWidth, rangeWidth(0, n) / lineCount);
  // cost[k][i]: best cost of placing the first i words on k lines.
  const cost = Array.from({ length: lineCount + 1 }, () =>
    new Array<number>(n + 1).fill(Infinity),
  );
  const prev = Array.from({ length: lineCount + 1 }, () => new Array<number>(n + 1).fill(-1));
  cost[0][0] = 0;
  for (let k = 1; k <= lineCount; k += 1) {
    for (let end = 1; end <= n; end += 1) {
      for (let start = end - 1; start >= 0; start -= 1) {
        const width = rangeWidth(start, end);
        if (width > limit) break;
        if (cost[k - 1][start] === Infinity) continue;
        const slack = (target - width) / maxWidth;
        const value =
          cost[k - 1][start] + slack * slack + (start > 0 ? breakPenalty(words, start) : 0);
        if (value < cost[k][end]) {
          cost[k][end] = value;
          prev[k][end] = start;
        }
      }
    }
  }

  const lines: string[] = [];
  for (let k = lineCount, end = n; k > 0; k -= 1) {
    const start = prev[k][end];
    lines.unshift(joinWords(words, start, end));
    end = start;
  }
  return { lines, cost: cost[lineCount][n] };
}

/** Wraps text that may contain explicit line breaks. "" is a blank line. */
function wrapText(text: string, measure: Measure, maxWidth: number): Wrapped {
  const parts = text
    .split("\n")
    .map((p) => (p === "" ? { lines: [""], cost: 0 } : wrapParagraph(p, measure, maxWidth)));
  return {
    lines: parts.flatMap((p) => p.lines),
    cost: parts.reduce((sum, p) => sum + p.cost, 0),
  };
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

const CENTER = GIFT_LABEL_WIDTH / 2;
/** Text column: 24 pt from each paper edge. */
const TEXT_WIDTH = 240;
const CONTENT_TOP = 411;
/** Lowest baseline area available to the note and signature. */
const CONTENT_BOTTOM = 80;
const LINE_HEIGHT = 1.2;
const MIN_FONT_SIZE = 10.5;
/** A note may shrink by up to this share if that gives clearly better breaks. */
const SIZE_FLEX = 0.15;
const FROM_GAP = 12;
const FOOTER_FACE: GiftTextFace = "sansBold";

/**
 * Tried in order. Longer messages trade decoration for text space, and switch
 * to Arimo, whose even strokes survive thermal printing at small sizes.
 */
const TIERS = [
  { art: "large", artHeight: 106, note: "serifBold", sign: "serifBoldItalic", max: 34, min: 19, from: 17 },
  { art: "compact", artHeight: 54, note: "serifBold", sign: "serifBoldItalic", max: 21, min: 15, from: 14 },
  { art: "none", artHeight: 8, note: "sans", sign: "sans", max: 15, min: MIN_FONT_SIZE, from: 12 },
] as const;

export type GiftArtSize = (typeof TIERS)[number]["art"];

export interface GiftLabelPlan {
  theme: GiftTheme;
  art: GiftArtSize;
  noteFontSize: number;
  /** Wrapped customer note; "" marks a blank line. Empty without a note. */
  noteLines: string[];
  /** Our default headline, only when there is no customer note. */
  headlineLines: string[];
  fromFontSize: number;
  /** Wrapped signature including the "From:" prefix; empty without a sender. */
  fromLines: string[];
  footerFontSize: number;
  footerLines: string[];
  /** True if typed line breaks had to be joined to fit the text on the page. */
  reflowed: boolean;
  /** Emoji left off the label because the font cannot draw them. */
  omittedEmoji: GiftOmission[];
}

interface InternalPlan extends GiftLabelPlan {
  tier: (typeof TIERS)[number];
}

function fitSignature(
  signature: string,
  face: GiftTextFace,
  preferred: number,
): { size: number; lines: string[] } | null {
  if (!signature) return { size: preferred, lines: [] };
  // 80 of the widest characters need six lines at the smallest size.
  for (const maxLines of [1, 3, 6]) {
    for (let size = preferred; size >= MIN_FONT_SIZE; size -= 0.5) {
      const measure: Measure = (t) => printedWidth(face, t, size);
      // A sender name is never cut mid-word unless it is wider than a line.
      if (size > MIN_FONT_SIZE && signature.split(" ").some((w) => measure(w) > TEXT_WIDTH)) {
        continue;
      }
      const { lines } = wrapText(signature, measure, TEXT_WIDTH);
      if (lines.length <= maxLines) return { size, lines };
    }
  }
  return null;
}

/** Best size and wrap for the note inside one tier, or null if it does not fit. */
function fitNote(
  note: string,
  face: GiftTextFace,
  tier: (typeof TIERS)[number],
  room: number,
): { size: number; lines: string[] } | null {
  const words = note.split(/[ \n]/);
  let best: { size: number; lines: string[]; score: number } | null = null;
  let largest = 0;
  for (let size: number = tier.max; size >= tier.min; size -= 0.5) {
    if (largest && size < largest * (1 - SIZE_FLEX)) break;
    const measure: Measure = (t) => printedWidth(face, t, size);
    // Words are cut only in the plainest tier, and only those (long links etc.)
    // that could not fit on a line even at the smallest size.
    const mustShrink = words.some(
      (w) =>
        measure(w) > TEXT_WIDTH &&
        !(tier.art === "none" && printedWidth(face, w, MIN_FONT_SIZE) > TEXT_WIDTH),
    );
    if (mustShrink) continue;
    const { lines, cost } = wrapText(note, measure, TEXT_WIDTH);
    if (lines.length * size * LINE_HEIGHT > room) continue;
    largest ||= size;
    const score = cost + (largest - size) / largest;
    if (!best || score < best.score) best = { size, lines, score };
  }
  return best;
}

const signatureHeight = (sig: { size: number; lines: string[] }) =>
  sig.lines.length ? FROM_GAP + sig.lines.length * sig.size * LINE_HEIGHT : 0;

function planFooter() {
  // The wording is fixed; only the break position is chosen here.
  const split = GIFT_LABEL_FOOTER.indexOf("Please");
  const footerLines = [
    GIFT_LABEL_FOOTER.slice(0, split).trim(),
    GIFT_LABEL_FOOTER.slice(split),
  ];
  const widest = Math.max(...footerLines.map((l) => printedWidth(FOOTER_FACE, l, 1)));
  const footerFontSize = Math.min(13.5, Math.floor((TEXT_WIDTH / widest) * 4) / 4);
  return { footerLines, footerFontSize };
}

export interface GiftLabelInput {
  giftNote?: string | null;
  from?: string | null;
}

function buildPlan({ giftNote, from }: GiftLabelInput): InternalPlan {
  const note = prepareText(giftNote ?? "", "giftNote", GIFT_NOTE_MAX_CHARS);
  const sender = prepareText(from ?? "", "from", GIFT_FROM_MAX_CHARS);
  const name = sender.text.replace(/\n+/g, " ");
  const signature = !name ? "" : /^from\s*:/i.test(name) ? name : `From: ${name}`;
  const body = note.text || GIFT_LABEL_DEFAULT_HEADLINE;
  // Typed line breaks are kept unless that is the only thing stopping the fit.
  const variants = body.includes("\n") ? [body, body.replace(/\n+/g, " ")] : [body];

  let signatureFits = false;
  for (const [variant, text] of variants.entries()) {
    for (const tier of TIERS) {
      const sig = fitSignature(signature, tier.sign, tier.from);
      if (!sig) continue;
      signatureFits = true;
      const room = CONTENT_TOP - tier.artHeight - CONTENT_BOTTOM - signatureHeight(sig);
      const fitted = fitNote(text, tier.note, tier, room);
      if (!fitted) continue;
      return {
        tier,
        theme: detectGiftTheme(note.text + " " + sender.text),
        art: tier.art,
        noteFontSize: fitted.size,
        noteLines: note.text ? fitted.lines : [],
        headlineLines: note.text ? [] : fitted.lines,
        fromFontSize: sig.size,
        fromLines: sig.lines,
        ...planFooter(),
        reflowed: variant > 0,
        omittedEmoji: [...note.omitted, ...sender.omitted],
      };
    }
  }
  throw tooLong(signatureFits ? "giftNote" : "from");
}

// ---------------------------------------------------------------------------
// Vector line art
// ---------------------------------------------------------------------------

const BLACK = grayscale(0);

/**
 * Draws in a local frame centred on (cx, cy) with y pointing DOWN, matching
 * SVG path coordinates. Strokes only; width never goes below 1 pt (~3 dots at
 * 203 DPI).
 */
function pen(page: PDFPage, cx: number, cy: number) {
  const stroke = (width: number) => Math.max(1, width);
  const path = (d: string, width = 1.5) =>
    page.drawSvgPath(d, {
      x: cx,
      y: cy,
      borderColor: BLACK,
      borderWidth: stroke(width),
      borderLineCap: LineCapStyle.Round,
    });
  const line = (x1: number, y1: number, x2: number, y2: number, width = 1.5) =>
    page.drawLine({
      start: { x: cx + x1, y: cy - y1 },
      end: { x: cx + x2, y: cy - y2 },
      thickness: stroke(width),
      color: BLACK,
      lineCap: LineCapStyle.Round,
    });
  const circle = (x: number, y: number, r: number, width = 1.5) =>
    page.drawEllipse({
      x: cx + x,
      y: cy - y,
      xScale: r,
      yScale: r,
      borderColor: BLACK,
      borderWidth: stroke(width),
    });
  /** Eight-ray sparkle / firework with alternating ray length. */
  const burst = (x: number, y: number, r: number, width = 1.25) => {
    for (let i = 0; i < 8; i += 1) {
      const a = (Math.PI * i) / 4;
      const outer = i % 2 === 0 ? r : r * 0.65;
      line(
        x + Math.cos(a) * r * 0.28,
        y + Math.sin(a) * r * 0.28,
        x + Math.cos(a) * outer,
        y + Math.sin(a) * outer,
        width,
      );
    }
  };
  const snowflake = (x: number, y: number, r: number, width = 1.1) => {
    for (let i = 0; i < 6; i += 1) {
      const a = (Math.PI * i) / 3 - Math.PI / 2;
      const ex = x + Math.cos(a) * r;
      const ey = y + Math.sin(a) * r;
      line(x, y, ex, ey, width);
      const bx = x + Math.cos(a) * r * 0.6;
      const by = y + Math.sin(a) * r * 0.6;
      for (const side of [-1, 1]) {
        const b = a + (side * Math.PI) / 4;
        line(bx, by, bx + Math.cos(b) * r * 0.32, by + Math.sin(b) * r * 0.32, width);
      }
    }
  };
  return { path, line, circle, burst, snowflake };
}

type Pen = ReturnType<typeof pen>;

/** Artwork fits a box of 232 x 92 centred on the origin. */
const ART: Record<GiftTheme, (p: Pen) => void> = {
  holiday(p) {
    // Star, three-tier tree with garlands, trunk.
    p.path("M 0 -46 L 3 -39 L 10 -38 L 5 -33 L 6.5 -26 L 0 -30 L -6.5 -26 L -5 -33 L -10 -38 L -3 -39 Z");
    p.path(
      "M 0 -26 L 18 -4 L 9 -4 L 28 17 L 16 17 L 38 37 L -38 37 L -16 17 L -28 17 L -9 -4 L -18 -4 Z",
      1.75,
    );
    p.path("M -6 37 L -6 46 L 6 46 L 6 37");
    p.path("M -9 -4 Q 1 5 13 -9", 1.1);
    p.path("M -16 17 Q 2 28 22 10", 1.1);
    // Smaller pine on each side.
    for (const s of [-1, 1]) {
      p.path(
        `M ${s * 60} -2 L ${s * 72} 16 L ${s * 66} 16 L ${s * 80} 37 L ${s * 40} 37 L ${s * 54} 16 L ${s * 48} 16 Z`,
      );
      p.line(s * 60, 37, s * 60, 46);
      p.burst(s * 98, -22, 15);
      p.snowflake(s * 58, -30, 9);
      p.snowflake(s * 102, 24, 7);
    }
    p.line(-92, 46, 92, 46);
  },

  birthday(p) {
    // Two-tier cake on a plate.
    p.path("M -50 40 L -50 16 Q -50 11 -45 11 L 45 11 Q 50 11 50 16 L 50 40", 1.75);
    p.path("M -50 21 Q -41.7 31 -33.3 21 Q -25 31 -16.7 21 Q -8.3 31 0 21 Q 8.3 31 16.7 21 Q 25 31 33.3 21 Q 41.7 31 50 21", 1.25);
    p.path("M -33 11 L -33 -7 Q -33 -11 -29 -11 L 29 -11 Q 33 -11 33 -7 L 33 11", 1.75);
    p.path("M -33 -3 Q -22 6 -11 -3 Q 0 6 11 -3 Q 22 6 33 -3", 1.25);
    p.line(-62, 41, 62, 41, 1.75);
    for (const x of [-18, 0, 18]) {
      p.path(`M ${x - 2.5} -11 L ${x - 2.5} -26 L ${x + 2.5} -26 L ${x + 2.5} -11`, 1.1);
      p.path(`M ${x} -43 C ${x + 7} -36 ${x + 5} -30 ${x} -30 C ${x - 5} -30 ${x - 7} -36 ${x} -43 Z`, 1.1);
    }
    // Balloons.
    for (const s of [-1, 1]) {
      p.circle(s * 88, -22, 17);
      p.path(`M ${s * 88} -5 L ${s * 85} 0 L ${s * 91} 0 Z`, 1.1);
      p.path(`M ${s * 88} 0 C ${s * 96} 12 ${s * 74} 22 ${s * 84} 40`, 1.1);
      p.burst(s * 55, -28, 9);
    }
  },

  "thanks-care"(p) {
    // Double heart.
    p.path("M 0 38 C -52 6 -46 -36 -20 -36 C -9 -36 -2 -29 0 -21 C 2 -29 9 -36 20 -36 C 46 -36 52 6 0 38 Z", 1.75);
    p.path("M 0 25 C -34 3 -31 -25 -17 -25 C -7 -25 -2 -18 0 -9 C 2 -18 7 -25 17 -25 C 31 -25 34 3 0 25 Z", 1.1);
    // Leaf sprigs.
    for (const s of [-1, 1]) {
      p.path(`M ${s * 42} 34 C ${s * 66} 32 ${s * 92} 14 ${s * 104} -20`);
      for (const [x, y] of [
        [61, 29],
        [78, 19],
        [93, 3],
      ]) {
        p.path(`M ${s * x} ${y} C ${s * (x - 4)} ${y - 14} ${s * (x + 2)} ${y - 21} ${s * (x + 7)} ${y - 23} C ${s * (x + 11)} ${y - 15} ${s * (x + 9)} ${y - 7} ${s * x} ${y} Z`, 1.1);
        p.path(`M ${s * x} ${y} C ${s * (x + 10)} ${y + 8} ${s * (x + 18)} ${y + 6} ${s * (x + 21)} ${y + 2} C ${s * (x + 14)} ${y - 4} ${s * (x + 6)} ${y - 4} ${s * x} ${y} Z`, 1.1);
      }
      p.burst(s * 62, -27, 9);
    }
  },

  generic(p) {
    // Gift box with lid, ribbon and bow.
    p.path("M -38 -5 L -38 42 L 38 42 L 38 -5", 1.75);
    p.path("M -45 -19 L 45 -19 L 45 -5 L -45 -5 Z", 1.75);
    for (const x of [-7, 7]) p.line(x, -19, x, 42);
    p.path("M -3 -20 C -16 -46 -42 -40 -31 -27 C -25 -20 -12 -20 -3 -20 Z");
    p.path("M 3 -20 C 16 -46 42 -40 31 -27 C 25 -20 12 -20 3 -20 Z");
    for (const s of [-1, 1]) {
      p.burst(s * 72, -16, 15);
      p.burst(s * 97, 18, 10);
      p.burst(s * 62, 28, 7);
    }
  },
};

/** Small one-line ornament used when there is no room for the full artwork. */
const COMPACT_ACCENT: Record<GiftTheme, (p: Pen) => void> = {
  holiday: (p) => p.snowflake(0, 0, 19, 1.4),
  birthday(p) {
    p.path("M -17 17 L -17 2 L 17 2 L 17 17 Z");
    p.path("M -17 7 Q -11 14 -6 7 Q 0 14 6 7 Q 11 14 17 7", 1.1);
    p.line(0, 2, 0, -7);
    p.path("M 0 -19 C 6 -13 4 -9 0 -9 C -4 -9 -6 -13 0 -19 Z", 1.1);
  },
  "thanks-care": (p) =>
    p.path("M 0 18 C -28 1 -25 -19 -11 -19 C -5 -19 -1 -15 0 -10 C 1 -15 5 -19 11 -19 C 25 -19 28 1 0 18 Z"),
  generic: (p) => p.burst(0, 0, 19, 1.4),
};

function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  return `M ${x + r} ${y} L ${x + w - r} ${y} Q ${x + w} ${y} ${x + w} ${y + r} L ${x + w} ${y + h - r} Q ${x + w} ${y + h} ${x + w - r} ${y + h} L ${x + r} ${y + h} Q ${x} ${y + h} ${x} ${y + h - r} L ${x} ${y + r} Q ${x} ${y} ${x + r} ${y} Z`;
}

function drawDecoration(page: PDFPage, plan: Pick<InternalPlan, "theme" | "art">) {
  // Frame, 10 pt inside the paper edge to stay clear of unprintable margins.
  const frame = pen(page, 0, GIFT_LABEL_HEIGHT);
  frame.path(roundedRect(10, 10, GIFT_LABEL_WIDTH - 20, GIFT_LABEL_HEIGHT - 20, 12), 1.75);
  frame.path(roundedRect(15, 15, GIFT_LABEL_WIDTH - 30, GIFT_LABEL_HEIGHT - 30, 8), 1);

  if (plan.art === "large") {
    ART[plan.theme](pen(page, CENTER, CONTENT_TOP - 50));
  } else if (plan.art === "compact") {
    const accent = pen(page, CENTER, CONTENT_TOP - 24);
    COMPACT_ACCENT[plan.theme](accent);
    for (const s of [-1, 1]) {
      accent.line(s * 34, 0, s * 92, 0, 1.25);
      accent.burst(s * 106, 0, 8);
    }
  }

  // Footer separator with a snowflake: marks the frozen-handling block.
  const rule = pen(page, CENTER, 66);
  rule.snowflake(0, 0, 9);
  for (const s of [-1, 1]) {
    rule.line(s * 16, -1.75, s * 118, -1.75, 1.25);
    rule.line(s * 16, 1.75, s * 118, 1.75, 1.25);
  }
}

/** Add the same vector artwork to text shaped by Pango for international scripts. */
export async function decorateShapedGiftPage(bytes: Uint8Array, theme: GiftTheme) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const [page] = doc.getPages();
  if (doc.getPageCount() !== 1 || page.getWidth() !== GIFT_LABEL_WIDTH || page.getHeight() !== GIFT_LABEL_HEIGHT) {
    throw new Error("Unexpected international gift page size");
  }
  drawDecoration(page, { theme, art: "compact" });
  return doc.save();
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

type Fonts = ReadonlyMap<GiftFontName, PDFFont>;

/** Embeds only the fonts this label really uses. */
async function embedFonts(doc: PDFDocument, plan: InternalPlan): Promise<Fonts> {
  doc.registerFontkit(fontkit);
  const used = new Set<GiftFontName>();
  const collect = (face: GiftTextFace, lines: string[]) =>
    lines.forEach((line) => toRuns(face, line).forEach((run) => used.add(run.font)));
  collect(plan.tier.note, [...plan.noteLines, ...plan.headlineLines]);
  collect(plan.tier.sign, plan.fromLines);
  collect(FOOTER_FACE, plan.footerLines);

  const fonts = new Map<GiftFontName, PDFFont>();
  // Fixed order keeps the output byte-for-byte reproducible.
  for (const name of Object.keys(GIFT_FONT_DATA) as GiftFontName[]) {
    // Whole font, not a pdf-lib subset: subsetting can silently lose glyphs.
    if (used.has(name)) fonts.set(name, await doc.embedFont(loadFont(name).bytes));
  }
  return fonts;
}

function drawCentered(
  page: PDFPage,
  fonts: Fonts,
  face: GiftTextFace,
  text: string,
  size: number,
  y: number,
) {
  let x = CENTER - printedWidth(face, text, size) / 2;
  for (const run of toRuns(face, text)) {
    page.drawText(run.text, {
      x,
      y,
      size: run.font === "emoji" ? size * EMOJI_SCALE : size,
      font: fonts.get(run.font)!,
      color: BLACK,
    });
    x += run.width * size;
  }
}

/**
 * The layout createGiftLabelPdf() will use, without rendering. Useful for
 * validating a message up front; throws the same GiftLabelError and reports
 * omitted emoji.
 */
export async function planGiftLabel(input: GiftLabelInput): Promise<GiftLabelPlan> {
  const plan: Partial<InternalPlan> = buildPlan(input);
  delete plan.tier;
  return plan as GiftLabelPlan;
}

export async function createGiftLabelPdf(input: GiftLabelInput): Promise<Uint8Array> {
  const plan = buildPlan(input);
  // updateMetadata: false keeps timestamps out, so output is reproducible.
  const doc = await PDFDocument.create({ updateMetadata: false });
  const fonts = await embedFonts(doc, plan);
  doc.setTitle("Gift note label");

  const page = doc.addPage([GIFT_LABEL_WIDTH, GIFT_LABEL_HEIGHT]);
  drawDecoration(page, plan);

  // Note and signature are centred together between the artwork and footer.
  const noteLineHeight = plan.noteFontSize * LINE_HEIGHT;
  const fromLineHeight = plan.fromFontSize * LINE_HEIGHT;
  const mainLines = plan.noteLines.length ? plan.noteLines : plan.headlineLines;
  const blockHeight =
    mainLines.length * noteLineHeight +
    signatureHeight({ size: plan.fromFontSize, lines: plan.fromLines });
  const areaTop = CONTENT_TOP - plan.tier.artHeight;
  let top = areaTop - (areaTop - CONTENT_BOTTOM - blockHeight) / 2;

  for (const line of mainLines) {
    // 0.9 em from the top of the line box to the baseline.
    drawCentered(page, fonts, plan.tier.note, line, plan.noteFontSize, top - plan.noteFontSize * 0.9);
    top -= noteLineHeight;
  }
  if (plan.fromLines.length) {
    pen(page, CENTER, top - FROM_GAP / 2).line(-22, 0, 22, 0, 1);
    top -= FROM_GAP;
    for (const line of plan.fromLines) {
      drawCentered(page, fonts, plan.tier.sign, line, plan.fromFontSize, top - plan.fromFontSize * 0.9);
      top -= fromLineHeight;
    }
  }

  let footerY = 42;
  for (const line of plan.footerLines) {
    drawCentered(page, fonts, FOOTER_FACE, line, plan.footerFontSize, footerY);
    footerY -= plan.footerFontSize * 1.3;
  }

  return doc.save();
}
