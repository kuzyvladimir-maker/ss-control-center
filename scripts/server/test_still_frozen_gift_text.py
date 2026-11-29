"""Run on the packing host with its Noto fonts and Cairo bindings."""
import importlib.util
import os
import shutil
import subprocess
import unittest


@unittest.skipUnless(importlib.util.find_spec("cairo") and importlib.util.find_spec("gi")
                     and os.path.isdir("/root/.local/share/sscc-gift-fonts") and shutil.which("pdfinfo"),
                     "requires the warehouse's Pango/Cairo and fonts")
class InternationalPackingTests(unittest.TestCase):
    def test_multilingual_labels_are_one_4x6_page(self):
        from still_frozen_gift_text import render_text
        for example in ("生日快乐！", "عيد ميلاد سعيد", "מתנה באהבה", "जन्मदिन मुबारक",
                        "สุขสันต์วันเกิด", "お誕生日おめでとう", "생일 축하해요", "★"):
            with self.subTest(example=example):
                pdf = render_text(example, "Friends")
                info = subprocess.run(["pdfinfo", "-"], input=pdf, capture_output=True, check=True)
                self.assertIn(b"288 x 432 pts", info.stdout)
                self.assertRegex(info.stdout, rb"Pages:\s+1\b")

    def test_unprintable_input_is_rejected(self):
        from still_frozen_gift_text import render_text
        with self.assertRaises(ValueError):
            render_text("text\0text", "")
        with self.assertRaises(ValueError):
            render_text("a" * 2000, "")


if __name__ == "__main__":
    unittest.main()
