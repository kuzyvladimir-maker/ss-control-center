// Synthetic notes only: never paste a real customer's gift message here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import fontkit from "@pdf-lib/fontkit";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import {
  GIFT_FROM_MAX_CHARS,
  GIFT_LABEL_DEFAULT_HEADLINE,
  GIFT_LABEL_FOOTER,
  GIFT_NOTE_MAX_CHARS,
  GiftLabelError,
  createGiftLabelPdf,
  detectGiftTheme,
  planGiftLabel,
  type GiftLabelErrorCode,
  type GiftLabelInput,
} from "../gift-label-pdf";
import { GIFT_FONT_DATA } from "../gift-fonts/gift-font-data";

/** Fonts parsed independently of the generator, to measure what it drew. */
const fontFiles = new Map(
  Object.values(GIFT_FONT_DATA).map((data) => {
    const font = fontkit.create(gunzipSync(Buffer.from(data, "base64")));
    return [font.postscriptName!, font] as const;
  }),
);
const EMOJI_FONT = "NotoEmoji-Regular";

interface Line {
  text: string;
  fonts: string[];
  y: number;
  left: number;
  right: number;
  size: number;
}

const streamText = (stream: unknown) =>
  Buffer.from(decodePDFRawStream(stream as PDFRawStream).decode()).toString("latin1");

/** Glyph id -> characters, from the ToUnicode map a PDF reader uses. */
function toUnicodeMap(cmap: string) {
  const map = new Map<number, string>();
  for (const [, glyph, utf16] of cmap.matchAll(/^<([0-9A-F]{4})> <([0-9A-F]*)>$/gim)) {
    const units = utf16.match(/.{4}/g)?.map((h) => parseInt(h, 16)) ?? [];
    map.set(parseInt(glyph, 16), String.fromCharCode(...units));
  }
  return map;
}

async function readLabel(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = doc.getPage(0);
  const contents = page.node.Contents();
  assert.ok(contents);
  const content = (
    contents instanceof PDFArray
      ? contents.asArray().map((ref) => doc.context.lookup(ref))
      : [contents]
  )
    .map(streamText)
    .join("\n");

  const resources = page.node.Resources()!.lookup(PDFName.of("Font"), PDFDict);
  const fontInfo = new Map<string, { base: string; unicode: Map<number, string> }>();
  for (const [key] of resources.entries()) {
    const dict = resources.lookup(key, PDFDict);
    // pdf-lib appends "-<digits>" to the PostScript name.
    const base = dict.lookup(PDFName.of("BaseFont"))!.toString().slice(1).replace(/-\d+$/, "");
    const unicode = toUnicodeMap(streamText(dict.lookup(PDFName.of("ToUnicode"))));
    fontInfo.set(key.toString().slice(1), { base, unicode });
  }

  const pattern =
    /\/(\S+) ([\d.]+) Tf\s+[\d.]+ TL\s+1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm\s+<([0-9A-Fa-f]*)> Tj/g;
  const lines: Line[] = [];
  let runs = 0;
  for (const [, key, size, x, y, hex] of content.matchAll(pattern)) {
    runs += 1;
    const info = fontInfo.get(key)!;
    const font = fontFiles.get(info.base);
    assert.ok(font, `unknown font ${info.base}`);
    const glyphs = hex.match(/.{4}/g)!.map((h) => parseInt(h, 16));
    // Glyph 0 is the "missing character" box: it must never be printed.
    assert.ok(!glyphs.includes(0), "missing glyph on the label");
    const width =
      (glyphs.reduce((sum, id) => sum + font.getGlyph(id).advanceWidth, 0) / font.unitsPerEm) *
      Number(size);
    // Joined emoji have no ToUnicode entry; U+FFFC marks the picture.
    const text = glyphs.map((id) => info.unicode.get(id) ?? "\ufffc").join("");
    const last = lines[lines.length - 1];
    if (last && last.y === Number(y)) {
      last.text += text;
      last.fonts.push(info.base);
      last.right = Number(x) + width;
      last.size = Math.max(last.size, Number(size));
    } else {
      lines.push({
        text,
        fonts: [info.base],
        y: Number(y),
        left: Number(x),
        right: Number(x) + width,
        size: Number(size),
      });
    }
  }
  // Every text operator must have been understood by the parser above.
  assert.equal(runs, content.match(/\bTj\b/g)?.length ?? 0);
  const embedded = new Set(Array.from(fontInfo.values(), (f) => f.base));
  return { doc, page, content, lines, embedded, text: lines.map((l) => l.text).join("\n") };
}

const words = (s: string) => s.split(/\s+/).filter(Boolean);
const squash = (s: string) => words(s).join(" ");
const codes = (s: string) => Array.from(s, (c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);

async function expectError(input: GiftLabelInput, code: GiftLabelErrorCode, field: "giftNote" | "from") {
  await assert.rejects(createGiftLabelPdf(input), (error: unknown) => {
    assert.ok(error instanceof GiftLabelError);
    assert.equal(error.code, code);
    assert.equal(error.field, field);
    return true;
  });
}

/** Text lines must stay inside the frame, centred, and clear of the footer. */
async function assertInside(input: GiftLabelInput) {
  const { lines, doc } = await readLabel(await createGiftLabelPdf(input));
  assert.equal(doc.getPageCount(), 1);
  for (const line of lines) {
    assert.ok(line.left >= 23.9 && line.right <= 264.1, `x overflow: ${line.text}`);
    assert.ok(Math.abs((line.left + line.right) / 2 - 144) < 0.1, `off centre: ${line.text}`);
    // 10.5 pt text; emoji are drawn at 0.86 of the line size.
    assert.ok(line.size >= 9, `unreadable size ${line.size}`);
    assert.ok(line.y - line.size * 0.25 >= 16, `below frame: ${line.text}`);
    assert.ok(line.y + line.size * 0.95 <= 416, `above frame: ${line.text}`);
  }
  const footerStart = lines.findIndex((l) => l.text.startsWith("Still"));
  assert.equal(footerStart, lines.length - 2);
  assert.equal(squash(lines.slice(footerStart).map((l) => l.text).join(" ")), GIFT_LABEL_FOOTER);
  for (const line of lines.slice(0, footerStart)) {
    assert.ok(line.y - line.size * 0.25 >= 74, `collides with footer: ${line.text}`);
  }
}

const SAMPLE = {
  giftNote: "Merry Christmas Happy New Year Enjoy. Love Robin & Casey ",
  from: "Robin and Casey ",
};

test("sample: one 4x6 page, verbatim note, signature and exact footer", async () => {
  const { doc, page, text } = await readLabel(await createGiftLabelPdf(SAMPLE));
  assert.equal(doc.getPageCount(), 1);
  assert.deepEqual(page.getSize(), { width: 288, height: 432 });
  assert.equal(
    squash(text),
    `Merry Christmas Happy New Year Enjoy. Love Robin & Casey From: Robin and Casey ${GIFT_LABEL_FOOTER}`,
  );
  assert.equal(
    GIFT_LABEL_FOOTER,
    "Still Frozen \u00b7 Frozen Gift \u2014 Please place in freezer right away.",
  );
});

test("sample: large balanced layout that keeps '&' with its names", async () => {
  const plan = await planGiftLabel(SAMPLE);
  assert.equal(plan.theme, "holiday");
  assert.equal(plan.art, "large");
  assert.equal(plan.noteFontSize, 32);
  assert.deepEqual(plan.noteLines, ["Merry Christmas", "Happy New Year", "Enjoy. Love", "Robin & Casey"]);
  assert.deepEqual(plan.headlineLines, []);
  assert.deepEqual(plan.fromLines, ["From: Robin and Casey"]);
  assert.equal(plan.reflowed, false);
  assert.deepEqual(plan.omittedEmoji, []);
});

test("breaks follow sentences when a slightly smaller size allows it", async () => {
  const plan = await planGiftLabel({
    giftNote: "Thinking of you. Get well soon \u2014 we miss you.",
    from: "Sam",
  });
  assert.deepEqual(plan.noteLines, ["Thinking of you.", "Get well soon \u2014", "we miss you."]);
});

test("only the fonts in use are embedded, each with its outlines", async () => {
  const plain = await readLabel(await createGiftLabelPdf(SAMPLE));
  assert.deepEqual(Array.from(plain.embedded).sort(), ["Arimo-Bold", "Tinos-Bold", "Tinos-BoldItalic"]);
  const emoji = await readLabel(await createGiftLabelPdf({ giftNote: "Yay \u{1F382}" }));
  assert.ok(emoji.embedded.has(EMOJI_FONT));
  for (const { doc, embedded } of [plain, emoji]) {
    const dump = doc.context.enumerateIndirectObjects().map(([, o]) => o.toString()).join("\n");
    assert.equal(dump.match(/\/FontFile2 /g)?.length, embedded.size);
    // No reliance on whatever fonts the printing computer has.
    assert.doesNotMatch(dump, /\/Subtype \/Type1/);
  }
});

test("vector black only, no images or active content", async () => {
  const { doc, content } = await readLabel(await createGiftLabelPdf(SAMPLE));
  const colors = content.match(/^.*\s(?:g|G|rg|RG|k|K|sc|SC|scn|SCN)$/gm) ?? [];
  assert.ok(colors.length > 0);
  for (const op of colors) assert.match(op, /^0 [gG]$/);
  // Hairlines disappear on 203 DPI thermal heads.
  const widths = Array.from(content.matchAll(/^([\d.]+) w$/gm), (m) => Number(m[1]));
  assert.ok(widths.length > 0);
  assert.ok(Math.min(...widths) >= 1, `stroke ${Math.min(...widths)}`);
  const dump = doc.context.enumerateIndirectObjects().map(([, o]) => o.toString()).join("\n");
  // pdf-lib writes empty /XObject and /Annots containers; they must stay empty.
  assert.doesNotMatch(
    dump,
    /\/Subtype \/Image|\/XObject <<\s*\/|\/Annots \[\s*\d|\/JavaScript|\/OpenAction|\/URI \(/,
  );
});

test("output is deterministic and metadata never contains the note", async () => {
  const input = { giftNote: "\u041f\u0440\u0438\u0432\u0435\u0442 \u{1F384} private", from: "Sam" };
  const first = await createGiftLabelPdf(input);
  assert.deepEqual(first, await createGiftLabelPdf(input));
  const { doc } = await readLabel(first);
  assert.equal(doc.getTitle(), "Gift note label");
  assert.equal(doc.getAuthor(), undefined);
  assert.equal(doc.getSubject(), undefined);
  assert.equal(doc.getKeywords(), undefined);
  assert.equal(doc.getCreationDate(), undefined);
});

test("themes are deterministic and match whole words", () => {
  const cases: Array<[string, string]> = [
    ["Merry Christmas!", "holiday"],
    ["MERRY X-MAS", "holiday"],
    ["Happy New Year to you", "holiday"],
    ["Season\u2019s greetings", "holiday"],
    ["\u00a1Feliz A\u00f1o Nuevo!", "holiday"],
    ["Happy Birthday!", "birthday"],
    ["happy b-day buddy", "birthday"],
    ["\u00a1Feliz cumplea\u00f1os!", "birthday"],
    ["Happy birthday and Merry Christmas", "birthday"],
    ["Thank you for everything", "thanks-care"],
    ["Get well soon", "thanks-care"],
    ["Thanks, and merry christmas", "holiday"],
    ["Enjoy your treats", "generic"],
    ["Greetings from Thankerton and Christmasville", "generic"],
    ["", "generic"],
  ];
  for (const [note, theme] of cases) assert.equal(detectGiftTheme(note), theme, note);
});

test("every theme renders in the large and compact layouts", async () => {
  const filler = " We hope that you will share these with everyone at home and have a lovely week together.";
  for (const opener of ["Merry Christmas.", "Happy Birthday.", "Thank you.", "Hello."]) {
    for (const giftNote of [opener, opener + filler.repeat(3)]) {
      const plan = await planGiftLabel({ giftNote, from: "Sam" });
      assert.equal(plan.art, giftNote === opener ? "large" : "compact", giftNote);
      await assertInside({ giftNote, from: "Sam" });
    }
  }
});

test("empty or missing note makes a generic card with our headline", async () => {
  const inputs: GiftLabelInput[] = [
    {},
    { giftNote: "", from: "" },
    { giftNote: null, from: null },
    { giftNote: " \n\u200b\u00a0 ", from: "Taylor" },
    { from: "Taylor" },
  ];
  for (const input of inputs) {
    const plan = await planGiftLabel(input);
    assert.equal(plan.theme, "generic");
    assert.equal(plan.art, "large");
    assert.deepEqual(plan.noteLines, []);
    assert.deepEqual(plan.headlineLines, [GIFT_LABEL_DEFAULT_HEADLINE]);
    const signature = input.from ? "From: Taylor " : "";
    assert.deepEqual(plan.fromLines, signature ? ["From: Taylor"] : []);
    const { text } = await readLabel(await createGiftLabelPdf(input));
    assert.equal(squash(text), `A gift for you ${signature}${GIFT_LABEL_FOOTER}`);
  }
});

test("a customer note equal to the headline is reported as the customer's", async () => {
  const plan = await planGiftLabel({ giftNote: GIFT_LABEL_DEFAULT_HEADLINE });
  assert.deepEqual(plan.noteLines, [GIFT_LABEL_DEFAULT_HEADLINE]);
  assert.deepEqual(plan.headlineLines, []);
});

test("signature is optional and never doubled", async () => {
  assert.deepEqual((await planGiftLabel({ giftNote: "Hi" })).fromLines, []);
  assert.deepEqual((await planGiftLabel({ giftNote: "Hi", from: "  " })).fromLines, []);
  assert.deepEqual((await planGiftLabel({ giftNote: "Hi", from: "from: Sam" })).fromLines, [
    "from: Sam",
  ]);
});

const INTERNATIONAL: Array<[string, string, string]> = [
  ["Russian", "\u0414\u043e\u0440\u043e\u0433\u0430\u044f \u0431\u0430\u0431\u0443\u0448\u043a\u0430! \u0421 \u0414\u043d\u0451\u043c \u0440\u043e\u0436\u0434\u0435\u043d\u0438\u044f \u2014 \u0449\u0430\u0441\u0442\u044c\u044f, \u044e\u043d\u043e\u0441\u0442\u0438, \u043e\u0431\u044a\u044f\u0442\u0438\u0439. \u2116 5", "\u0410\u043b\u0451\u0448\u0430 \u0438 \u041c\u0430\u0448\u0430"],
  ["Ukrainian", "\u0417 \u041d\u043e\u0432\u0438\u043c \u0440\u043e\u043a\u043e\u043c! \u0407\u0436\u0442\u0435, \u0454 \u0456 \u0491\u0430\u043d\u043e\u043a.", "\u0413\u0430\u043d\u043d\u0430 \u0490\u0443\u0434\u0437\u044c"],
  ["Greek", "\u03a7\u03c1\u03cc\u03bd\u03b9\u03b1 \u03c0\u03bf\u03bb\u03bb\u03ac! \u039c\u03b5 \u03b1\u03b3\u03ac\u03c0\u03b7\u037e", "\u0395\u03bb\u03ad\u03bd\u03b7"],
  ["Vietnamese", "Ch\u00fac m\u1eebng sinh nh\u1eadt! Y\u00eau th\u01b0\u01a1ng nhi\u1ec1u.", "Nguy\u1ec5n Th\u1ecb \u00c1nh"],
  ["Polish and Turkish", "Wszystkiego najlepszego, \u0141ukasz. Do\u011fum g\u00fcn\u00fcn kutlu olsun, \u015eeyma!", "Za\u017c\u00f3\u0142\u0107 G\u0119\u015bl\u0105"],
  ["Western European", "Joyeux No\u00ebl, \u00c7a va\u00a0? Gr\u00fc\u00dfe, S\u00f8ren & \u00c5se \u2014 \u201cC\u00ecao\u201d, \u00a1se\u00f1or! \u0152uvre \u20ac5 \u00bd", "Fran\u00e7ois O\u2019Brien"],
  ["symbols", "Love \u2665 \u00a9 \u00ae \u2122 \u2192 \u00b7 \u2010 \u2212 \u00ad-", "J.-P."],
];

test("international notes print exactly as typed", async () => {
  for (const [name, giftNote, from] of INTERNATIONAL) {
    // The soft hyphen is invisible and is the only character allowed to vanish.
    // NFC swaps canonically identical signs (Greek question mark = semicolon).
    const typed = giftNote.replace(/\u00ad/g, "").normalize("NFC");
    const expected = squash(`${typed} From: ${from} ${GIFT_LABEL_FOOTER}`);
    const label = await readLabel(await createGiftLabelPdf({ giftNote, from }));
    assert.deepEqual(codes(squash(label.text)), codes(expected), name);
    assert.deepEqual((await planGiftLabel({ giftNote, from })).omittedEmoji, []);
    await assertInside({ giftNote, from });
  }
});

test("accents without a composed form stay on their letter", async () => {
  const giftNote = "\u0417\u0430\u043c\u043e\u0301\u043a";
  const { lines } = await readLabel(await createGiftLabelPdf({ giftNote }));
  assert.equal(lines[0].text, giftNote);
});

const EMOJI = [
  "\u{1F382}",
  "\u2764\ufe0f",
  "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}",
  "\u{1F44D}\u{1F3FD}",
  "\u{1F1FA}\u{1F1F8}",
  "\u{1F1FA}\u{1F1E6}",
  "1\ufe0f\u20e3",
  "\u{1F3F3}\ufe0f\u200d\u{1F308}",
  "\u{1F469}\u200d\u2764\ufe0f\u200d\u{1F468}",
  "\u{1F9D1}\u200d\u{1F4BB}",
  "\u{1FAE0}",
  "\u263a\ufe0f",
];

test("emoji, including joined sequences, each print as one picture", async () => {
  for (const emoji of EMOJI) {
    const giftNote = `Hi ${emoji} bye`;
    const plan = await planGiftLabel({ giftNote, from: emoji });
    assert.deepEqual(plan.omittedEmoji, [], emoji);
    assert.equal(plan.noteLines.join(" "), giftNote.replace(/\ufe0f/g, ""));
    const { content, lines } = await readLabel(await createGiftLabelPdf({ giftNote }));
    assert.match(lines[0].text, /^Hi .+ bye$/u);
    // "Hi ", the picture, " bye": three runs, the middle one a single glyph
    // (the heart-less smiley comes from the text font and stays in one run).
    if (lines[0].fonts.includes(EMOJI_FONT)) {
      assert.equal(lines[0].fonts.length, 3, emoji);
      assert.equal(content.match(/<[0-9A-F]{4}> Tj/gi)?.length, 1, emoji);
    }
  }
  await assertInside({ giftNote: EMOJI.join(" "), from: EMOJI.slice(0, 4).join("") });
});

test("an emoji the font lacks is left out and reported; the words stay", async () => {
  const unknown = "\u{1FAE9}"; // Unicode 16
  const input = { giftNote: `So ${unknown} tired`, from: `Sam ${unknown}` };
  const plan = await planGiftLabel(input);
  assert.deepEqual(plan.noteLines, ["So tired"]);
  assert.deepEqual(plan.fromLines, ["From: Sam"]);
  assert.deepEqual(plan.omittedEmoji, [
    { field: "giftNote", codePoints: ["U+1FAE9"] },
    { field: "from", codePoints: ["U+1FAE9"] },
  ]);
  await assertInside(input);
  const only = await planGiftLabel({ giftNote: unknown });
  assert.deepEqual(only.headlineLines, [GIFT_LABEL_DEFAULT_HEADLINE]);
  assert.equal(only.omittedEmoji.length, 1);
});

test("explicit line breaks are kept; invisible variants are normalised", async () => {
  const plan = await planGiftLabel({
    giftNote: "\r\n  Dear Jose\u0301,\r\n\r\n\r\n\r\nWell\u2011done\u200b!\u200e\t\u2009Bye  \u2028now ",
    from: "  Zoe\u0308\n& Max ",
  });
  assert.deepEqual(plan.noteLines, ["Dear Jos\u00e9,", "", "Well\u2011done! Bye", "now"]);
  assert.deepEqual(plan.fromLines, ["From: Zo\u00eb & Max"]);
});

test("full-width Latin from East Asian keyboards prints as plain Latin", async () => {
  const plan = await planGiftLabel({ giftNote: "\uff28\uff49\uff01 \uff12\uff10\uff12\uff16" });
  assert.deepEqual(plan.noteLines, ["Hi! 2026"]);
});

test("longer messages shrink the artwork and keep every word", async () => {
  const giftNote = Array.from({ length: 110 }, (_, i) => `word${i}`).join(" ");
  const plan = await planGiftLabel({ giftNote, from: "Sam" });
  assert.equal(plan.art, "none");
  const { lines } = await readLabel(await createGiftLabelPdf({ giftNote, from: "Sam" }));
  const note = lines.slice(0, plan.noteLines.length).map((l) => l.text);
  assert.deepEqual(words(note.join(" ")), words(giftNote));
});

test("an oversize word is cut without adding or losing characters", async () => {
  const link = `https://example.com/${"family-album/".repeat(8)}end`;
  const plan = await planGiftLabel({ giftNote: `Photos: ${link}` });
  assert.ok(plan.noteFontSize > 10.5, "should not collapse to the minimum size");
  assert.equal(plan.noteLines.join("").replace(/ /g, ""), `Photos:${link}`);
  const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
  const chain = await planGiftLabel({ giftNote: family.repeat(30) });
  // Cut only between whole sequences, never inside one.
  assert.equal(chain.noteLines.join(""), family.repeat(30));
  for (const line of chain.noteLines) assert.equal(line.length % family.length, 0);
});

test("anything within the storefront limits (250 / 80) fits on the label", async () => {
  const fill = (unit: string, max: number) => unit.repeat(Math.floor(max / unit.length));
  const units = ["W", "\u0429", "\u2031", "a\n", "a\n\n", "\n", "ab ", "\u{1F600}", "\u{1F600}\n", EMOJI[2], "\ufb04", "\u2014"];
  for (const unit of units) {
    const input = { giftNote: fill(unit, 250), from: fill(unit, 80) };
    try {
      await assertInside(input);
    } catch (error) {
      throw new Error(`unit ${JSON.stringify(unit)}`, { cause: error });
    }
  }
  // Seeded pseudo-random mixtures, so failures reproduce.
  let seed = 20261129;
  const random = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const alphabet = [..."aeiouWMilt.,!?&-' ", ..."\u0430\u043e\u0449\u0416\u03b1\u03a9\u1ec7\u0142", " ", " ", " ", "\n", ...EMOJI, "\u2031"];
  const mix = (max: number) => {
    let out = "";
    const target = random(max + 1);
    while (out.length < target) out += alphabet[random(alphabet.length)];
    return out.length > max ? out.slice(0, out.lastIndexOf(" ", max) + 1) : out;
  };
  for (let i = 0; i < 80; i += 1) {
    const input = { giftNote: mix(250), from: mix(80) };
    try {
      await assertInside(input);
    } catch (error) {
      throw new Error(`case ${i}: ${JSON.stringify(input)}`, { cause: error });
    }
  }
});

test("typed line breaks are joined only when nothing else fits, and reported", async () => {
  const tall = await planGiftLabel({ giftNote: "a\n".repeat(125) });
  assert.equal(tall.reflowed, true);
  assert.deepEqual(words(tall.noteLines.join(" ")), Array(125).fill("a"));
  assert.equal((await planGiftLabel({ giftNote: "a\nb\nc" })).reflowed, false);
});

test("PDF syntax and markup in the note are printed as plain text", async () => {
  const giftNote =
    ") Tj ET Q /OpenAction << /S /JavaScript >> <script>alert(1)</script> \\ (%PDF) &amp;";
  const bytes = await createGiftLabelPdf({ giftNote, from: "endstream endobj" });
  const { doc, text } = await readLabel(bytes);
  assert.equal(doc.getPageCount(), 1);
  assert.equal(
    text.replace(/\s/g, ""),
    `${giftNote}From:endstreamendobj${GIFT_LABEL_FOOTER}`.replace(/\s/g, ""),
  );
  assert.equal(doc.catalog.get(PDFName.of("OpenAction")), undefined);
});

test("unprintable scripts and controls fail loudly without leaking the note", async () => {
  for (const [bad, codePoint] of [
    ["\u4f60\u597d", "U+4F60"], // Chinese
    ["\u3053", "U+3053"], // Japanese
    ["\uc548", "U+C548"], // Korean
    ["\u0645", "U+0645"], // Arabic (needs shaping and right-to-left)
    ["\u05e9", "U+05E9"], // Hebrew (right-to-left)
    ["\u0e2a", "U+0E2A"], // Thai
    ["\u0928", "U+0928"], // Hindi
    ["\u2605", "U+2605"], // black star: in none of the fonts
    ["\uf8ff", "U+F8FF"], // private use
    ["\ud800", "U+D800"], // broken surrogate
    ["\u0000", "U+0000"],
    ["\u001b", "U+001B"],
    ["\u202e", "U+202E"], // right-to-left override
  ]) {
    await assert.rejects(
      createGiftLabelPdf({ giftNote: `secret words ${bad}`, from: "Sam" }),
      (error: unknown) => {
        assert.ok(error instanceof GiftLabelError);
        assert.equal(error.code, "UNSUPPORTED_CHARACTERS", codePoint);
        assert.ok(error.codePoints.includes(codePoint), `${codePoint}: ${error.codePoints}`);
        assert.doesNotMatch(error.message, /secret words/);
        return true;
      },
    );
  }
  await expectError({ giftNote: "Hi", from: "\u5c71\u7530" }, "UNSUPPORTED_CHARACTERS", "from");
});

test("oversize input is rejected, never truncated", async () => {
  await expectError({ giftNote: "a".repeat(GIFT_NOTE_MAX_CHARS + 1) }, "TEXT_TOO_LONG", "giftNote");
  await expectError({ giftNote: "a ".repeat(500_000) }, "TEXT_TOO_LONG", "giftNote");
  // Within the character limit but too wide for one label.
  await expectError({ giftNote: "W".repeat(1400) }, "TEXT_TOO_LONG", "giftNote");
  await expectError({ giftNote: "Hi", from: "a".repeat(GIFT_FROM_MAX_CHARS + 1) }, "TEXT_TOO_LONG", "from");
  await expectError({ giftNote: "Hi", from: "W".repeat(200) }, "TEXT_TOO_LONG", "from");
});

test("worst-case word count is laid out quickly", async () => {
  const started = Date.now();
  await planGiftLabel({ giftNote: "a ".repeat(700), from: "Sam" }).catch((error) => {
    assert.ok(error instanceof GiftLabelError);
  });
  assert.ok(Date.now() - started < 8000);
});
