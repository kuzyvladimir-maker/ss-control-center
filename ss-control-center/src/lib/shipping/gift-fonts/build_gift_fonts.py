#!/usr/bin/env python3
"""Rebuilds gift-font-data.ts and the license files next to this script.

    python3 -m venv /tmp/ft && /tmp/ft/bin/pip install fonttools==4.55.3
    /tmp/ft/bin/python build_gift_fonts.py

Sources are pinned by commit and SHA-256. All three families are under the SIL
Open Font License 1.1 and declare no Reserved Font Name, so the instances and
subsets made here may keep their names. The output is deterministic.
"""
import base64
import copy
import gzip
import hashlib
import io
import pathlib
import urllib.request

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

HERE = pathlib.Path(__file__).resolve().parent
GF = "https://raw.githubusercontent.com/google/fonts/5026800714d07231937d92eb4cceabf06e05d74e/ofl/"
TINOS_REPO = "https://raw.githubusercontent.com/googlefonts/tinos/3b4482a99b80ea5fc75f187b1be3120a3f5905b3/"

SOURCES = {
    "tinos-bold": (GF + "tinos/Tinos-Bold.ttf",
                   "393269dbab8899f938db19783eca5eac92eb431f7ae0ab45b8349ca895f1a06b"),
    "tinos-bold-italic": (GF + "tinos/Tinos-BoldItalic.ttf",
                          "a5de79f0fe863ea0954757acb3d47b3ccd0a930ce3dd5b97230cd3866790a06e"),
    "arimo": (GF + "arimo/Arimo%5Bwght%5D.ttf",
              "e43898b143ec826ac8cb4034816458a7047fbe0836558de2a1f8c6223ae3e0ca"),
    "noto-emoji": (GF + "notoemoji/NotoEmoji%5Bwght%5D.ttf",
                   "de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551"),
}
LICENSES = {
    "OFL-Tinos.txt": (TINOS_REPO + "OFL.txt",
                      "cb3382d4643e8b02c12e322c220a3c76a5020d667e4fd4e7c75e744cca6caa6b"),
    "OFL-Arimo.txt": (GF + "arimo/OFL.txt",
                      "11cce536cd2f3864d767003af5dcd739e2e15818cf2279b6175edeadd3960992"),
    "OFL-NotoEmoji.txt": (GF + "notoemoji/OFL.txt",
                          "500bb1ccf43df7bbb522112f9133a52b16e1c35e809632f5d8609b179152de5b"),
}

# Left-to-right alphabets that need no complex shaping: Latin (incl.
# Vietnamese), IPA, Greek, Cyrillic, punctuation, currency and symbols.
# Hebrew and Arabic are left out ON PURPOSE: the generator has no bidi support,
# so shipping their glyphs would print the text backwards. U+20D0-20FF is left
# out so that keycap emoji are drawn by the emoji font.
TEXT_RANGES = [
    (0x0020, 0x007E), (0x00A0, 0x052F), (0x1C80, 0x1C8F), (0x1E00, 0x1FFF),
    (0x2000, 0x20CF), (0x2100, 0x22FF), (0x25A0, 0x26FF), (0x2DE0, 0x2DFF),
    (0xA640, 0xA69F), (0xA720, 0xA7FF), (0xFB00, 0xFB06),
]

# name in TypeScript -> (source, wght instance or None)
FONTS = {
    "serifBold": ("tinos-bold", None),
    "serifBoldItalic": ("tinos-bold-italic", None),
    "sans": ("arimo", 400),
    "sansBold": ("arimo", 700),
    # Slightly heavier than Regular: thin strokes fade on thermal printers.
    "emoji": ("noto-emoji", 500),
}


def fetch(url: str, digest: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as response:
        data = response.read()
    actual = hashlib.sha256(data).hexdigest()
    if actual != digest:
        raise SystemExit(f"SHA-256 mismatch for {url}: {actual}")
    return data


def one_character_per_glyph(font: TTFont) -> None:
    """Gives look-alikes (space / no-break space, middle dot / ano teleia, ...)
    their own glyph copy. pdf-lib maps a shared glyph back to only one of them,
    so text copied out of the PDF would otherwise differ from what was typed.
    """
    glyf, hmtx = font["glyf"], font["hmtx"]
    order = list(font.getGlyphOrder())
    owner: dict[str, int] = {}
    copies: dict[int, str] = {}
    for cp, glyph_name in sorted(font.getBestCmap().items()):
        if glyph_name not in owner:
            owner[glyph_name] = cp
            continue
        new_name = f"{glyph_name}.u{cp:04X}"
        duplicate = copy.deepcopy(glyf[glyph_name])
        order.append(new_name)
        glyf.glyphs[new_name] = duplicate
        hmtx.metrics[new_name] = hmtx.metrics[glyph_name]
        copies[cp] = new_name
    font.setGlyphOrder(order)
    glyf.glyphOrder = order
    for table in font["cmap"].tables:
        if table.isUnicode():
            for cp, new_name in copies.items():
                if cp in table.cmap:
                    table.cmap[cp] = new_name


def build(name: str, source: bytes, weight: int | None) -> bytes:
    font = TTFont(io.BytesIO(source), recalcTimestamp=False)
    if weight is not None:
        font = instancer.instantiateVariableFont(font, {"wght": weight},
                                                 updateFontNames=name != "emoji")
        buffer = io.BytesIO()
        font.save(buffer)
        font = TTFont(io.BytesIO(buffer.getvalue()), recalcTimestamp=False)

    options = subset.Options()
    options.hinting = False
    options.name_IDs = ["*"]
    options.name_languages = ["*"]
    options.notdef_outline = True
    options.recalc_timestamp = False
    options.drop_tables += ["DSIG"]
    subsetter = subset.Subsetter(options)
    if name == "emoji":
        # GSUB joins family, flag, skin tone and keycap sequences.
        options.layout_features = ["*"]
        subsetter.populate(unicodes=font.getBestCmap().keys())
    else:
        # One character, one glyph: what is measured is what pdf-lib draws.
        options.layout_features = []
        options.drop_tables += ["GSUB", "GPOS", "kern"]
        wanted = {cp for first, last in TEXT_RANGES for cp in range(first, last + 1)}
        subsetter.populate(unicodes=wanted & set(font.getBestCmap().keys()))
    subsetter.subset(font)
    if name != "emoji":
        buffer = io.BytesIO()
        font.save(buffer)
        font = TTFont(io.BytesIO(buffer.getvalue()), recalcTimestamp=False)
        for glyph_name in font.getGlyphOrder():
            font["glyf"][glyph_name].expand(font["glyf"])
        one_character_per_glyph(font)
    output = io.BytesIO()
    font.save(output)
    return output.getvalue()


def main() -> None:
    sources = {key: fetch(*value) for key, value in SOURCES.items()}
    lines = [
        "// GENERATED by build_gift_fonts.py - do not edit. Gzipped TTF, base64.",
        "// Tinos, Arimo and Noto Emoji, SIL OFL 1.1: see the OFL-*.txt files here.",
        "export const GIFT_FONT_DATA = {",
    ]
    for name, (key, weight) in FONTS.items():
        data = build(name, sources[key], weight)
        packed = base64.b64encode(gzip.compress(data, 9, mtime=0)).decode("ascii")
        lines.append(f'  {name}: "{packed}",')
        print(f"{name}: {len(data)} bytes, sha256 {hashlib.sha256(data).hexdigest()}")
    lines.append("} as const;")
    (HERE / "gift-font-data.ts").write_text("\n".join(lines) + "\n", encoding="ascii")
    for file_name, source in LICENSES.items():
        (HERE / file_name).write_bytes(fetch(*source))


if __name__ == "__main__":
    main()
