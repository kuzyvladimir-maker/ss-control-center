"""Typeset international gift text with shaped, monochrome glyphs in 4×6 PDF points."""
import ctypes
import io
import os
import threading
import unicodedata

import cairo
import gi

gi.require_version("Pango", "1.0")
gi.require_version("PangoCairo", "1.0")
from gi.repository import Pango, PangoCairo


_font_lock = threading.Lock()
_fonts_ready = False
FONT_DIR = "/root/.local/share/sscc-gift-fonts"


def _load_fonts():
    global _fonts_ready
    with _font_lock:
        if _fonts_ready:
            return
        # Register these redistribution-licensed Noto fonts only in the packing service.
        fc = ctypes.CDLL("libfontconfig.so.1")
        fc.FcConfigGetCurrent.restype = ctypes.c_void_p
        fc.FcConfigAppFontAddDir.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        if not fc.FcConfigAppFontAddDir(fc.FcConfigGetCurrent(), os.fsencode(FONT_DIR)):
            raise RuntimeError("Packing fonts unavailable")
        PangoCairo.FontMap.get_default().changed()
        _fonts_ready = True


def render_text(note, sender):
    if len(note) > 1500 or len(sender) > 200:
        raise ValueError("Gift text exceeds printable length")
    if any(unicodedata.category(ch) == "Cc" and ch not in "\n\r\t" for ch in note + sender):
        raise ValueError("Unprintable gift text")
    _load_fonts()
    out = io.BytesIO()
    surface = cairo.PDFSurface(out, 288, 432)
    context = cairo.Context(surface)
    context.set_source_rgb(0, 0, 0)
    opts = cairo.FontOptions()
    opts.set_color_mode(cairo.COLOR_MODE_NO_COLOR)
    context.set_font_options(opts)

    def layout(text, size, bold=False):
        run = PangoCairo.create_layout(context)
        PangoCairo.context_set_resolution(run.get_context(), 72)
        face = Pango.FontDescription.from_string("Noto Sans, DejaVu Sans, Noto Sans CJK SC")
        face.set_absolute_size(int(size * Pango.SCALE))
        face.set_weight(Pango.Weight.BOLD if bold else Pango.Weight.NORMAL)
        run.set_font_description(face)
        run.set_width(240 * Pango.SCALE)
        run.set_alignment(Pango.Alignment.CENTER)
        run.set_wrap(Pango.WrapMode.WORD_CHAR)
        run.set_text(text, -1)
        if run.get_unknown_glyphs_count():
            raise ValueError("A character has no printable glyph")
        return run

    signature = sender.strip()
    if signature and not signature.casefold().startswith("from:"):
        signature = "From: " + signature
    text = note.strip() or "A gift for you"
    # Keep the customer's paragraphs. A second pass permits line reflow for a
    # note containing more explicit line breaks than the paper can hold.
    for paragraphs in dict.fromkeys([text, " ".join(text.splitlines())]):
        for size in range(29, 9, -1):
            body = layout(paragraphs, size, True)
            sign = layout(signature, min(16, size)) if signature else None
            bh = body.get_pixel_size()[1]
            sh = sign.get_pixel_size()[1] + 10 if sign else 0
            if bh + sh <= 259:
                break
        else:
            continue
        break
    else:
        raise ValueError("Gift text does not fit legibly on 4×6 paper")

    # The application adds the themed ornament above and the frame around this text.
    top = 78 + (259 - bh - sh) / 2
    context.move_to(24, top)
    PangoCairo.show_layout(context, body)
    if sign:
        context.move_to(24, top + bh + 10)
        PangoCairo.show_layout(context, sign)
    for line, y in (("Still Frozen · Frozen Gift —", 382), ("Please place in freezer right away.", 397)):
        context.move_to(24, y)
        PangoCairo.show_layout(context, layout(line, 10, True))
    context.show_page()
    surface.finish()
    return out.getvalue()
