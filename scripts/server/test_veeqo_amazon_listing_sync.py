import base64
import unittest

import veeqo_amazon_listing_sync as sync


def make_veeqo_thumb(raw_url: str) -> str:
    b64 = base64.urlsafe_b64encode(raw_url.encode("utf-8")).decode("ascii").rstrip("=")
    return f"https://thumbnails.veeqo.com/sig/rs:fit:1000:1000/{b64}"


class TestVeeqoAmazonListingSync(unittest.TestCase):
    def test_decode_veeqo_image_url_unwraps_thumbnail_proxy(self) -> None:
        raw = "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg"
        self.assertEqual(sync.decode_veeqo_image_url(make_veeqo_thumb(raw)), raw)
        self.assertEqual(sync.decode_veeqo_image_url(raw), raw)
        self.assertIsNone(sync.decode_veeqo_image_url(None))

    def test_extract_asin_from_url_validates_amazon_host(self) -> None:
        self.assertEqual(
            sync.extract_asin_from_url("https://www.amazon.com/dp/B0H85RZDX5"),
            "B0H85RZDX5",
        )
        self.assertIsNone(
            sync.extract_asin_from_url("https://evil.example.com/dp/B0H85RZDX5")
        )
        self.assertIsNone(
            sync.extract_asin_from_url("https://walmart.com/dp/B0H85RZDX5")
        )

    def test_is_amazon_channel_rejects_walmart_manual_and_shopify(self) -> None:
        self.assertTrue(sync.is_amazon_channel({"type_code": "amazon", "name": "Salutem"}))
        self.assertFalse(
            sync.is_amazon_channel(
                {"type_code": "walmart", "name": "SIRIUS TRADING INTERNATIONAL LLC"}
            )
        )
        self.assertFalse(
            sync.is_amazon_channel(
                {"type_code": "manual", "name": "SIRIUS TRADING INTERNATIONAL"}
            )
        )
        self.assertFalse(
            sync.is_amazon_channel({"type_code": "shopify", "name": "Still Frozen"})
        )
        self.assertFalse(
            sync.is_amazon_channel({"type_code": "tiktok", "name": "TikTok Shop"})
        )

    def test_parse_catalog_items_response_rejects_foreign_marketplace(self) -> None:
        parsed = sync.parse_catalog_items_response(
            {
                "items": [
                    {
                        "asin": "B0CANADA12",
                        "summaries": [
                            {"marketplaceId": "A2EUQ1WTGCTBG2", "itemName": "Canadian Only Title"}
                        ],
                        "images": [
                            {
                                "marketplaceId": "A2EUQ1WTGCTBG2",
                                "images": [
                                    {"variant": "MAIN", "height": 500, "link": "https://m.media-amazon.com/images/I/ca.jpg"}
                                ],
                            }
                        ],
                    }
                ]
            }
        )
        self.assertEqual(parsed, {})

    def test_pick_best_main_images_prefers_web_sized_and_excludes_pt01(self) -> None:
        ordered = sync.pick_best_main_images(
            [
                {"variant": "PT01", "height": 500, "link": "https://m.media-amazon.com/images/I/51oKECLFnNL.jpg"},
                {"variant": "MAIN", "height": 2048, "link": "https://m.media-amazon.com/images/I/81-Lv+Cp15L.jpg"},
                {"variant": "MAIN", "height": 500, "link": "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg"},
                {"variant": "MAIN", "height": 75, "link": "https://m.media-amazon.com/images/I/51DK9sfj+qL._SL75_.jpg"},
            ]
        )
        self.assertEqual(
            ordered,
            [
                "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg",
                "https://m.media-amazon.com/images/I/81-Lv+Cp15L.jpg",
                "https://m.media-amazon.com/images/I/51DK9sfj+qL._SL75_.jpg",
            ],
        )

    def test_pick_under_1mb_image_requires_verified_size_and_skips_unknown(self) -> None:
        sizes = {
            "https://img/unknown.jpg": None,
            "https://img/big.jpg": 1_500_000,
            "https://img/ok.jpg": 180_000,
        }
        chosen = sync.pick_under_1mb_image(
            ["https://img/unknown.jpg", "https://img/big.jpg", "https://img/ok.jpg"],
            head_size_fn=lambda u: sizes.get(u),
        )
        self.assertEqual(chosen, "https://img/ok.jpg")
        # If none verified -> returns None
        self.assertIsNone(
            sync.pick_under_1mb_image(["https://img/unknown.jpg"], head_size_fn=lambda _: None)
        )

    def test_validate_amazon_only_product_rejects_shared_walmart_and_ambiguous_sellables(self) -> None:
        # Shared Amazon + Walmart master must be rejected
        shared = {
            "active_channels": [
                {"type_code": "amazon", "name": "Salutem"},
                {"type_code": "walmart", "name": "SIRIUS"},
            ],
            "sellables": [
                {"channel_sellables": [{"url": "https://amazon.com/dp/B0H85RZDX5"}]}
            ],
        }
        status, asin, _ = sync.validate_amazon_only_product(shared)
        self.assertEqual(status, "skip_shared_non_amazon")
        self.assertIsNone(asin)

        # Multi-sellable where second sellable has no ASIN -> rejected
        ambiguous = {
            "active_channels": [{"type_code": "amazon", "name": "Salutem"}],
            "sellables": [
                {"sku_code": "SKU-1", "channel_sellables": [{"url": "https://amazon.com/dp/B0H85RZDX5"}]},
                {"sku_code": "SKU-2", "channel_sellables": []},
            ],
        }
        status2, _, _ = sync.validate_amazon_only_product(ambiguous)
        self.assertEqual(status2, "skip_multi_sellable_ambiguous")

        # No Amazon channel evidence at all (e.g. explicit --product-ids on manual product) -> rejected
        no_evidence = {
            "active_channels": [],
            "sellables": [{"sku_code": "SKU-1", "channel_sellables": []}],
        }
        status3, _, _ = sync.validate_amazon_only_product(no_evidence)
        self.assertEqual(status3, "skip_no_amazon_evidence")

    def test_build_payload_noop_for_0_and_1_based_veeqo_positions(self) -> None:
        target_img = "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg"
        prod = {
            "title": "Exact Live Title",
            "main_image_src": make_veeqo_thumb(target_img),
        }
        for start in (0, 1):
            imgs = [
                {"id": 10, "display_position": start, "picture_url_original": make_veeqo_thumb(target_img)},
                {"id": 11, "display_position": start + 1, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/other.jpg")},
            ]
            payload, reasons = sync.build_veeqo_update_payload(
                prod, imgs, target_title="Exact Live Title", target_image_url=target_img
            )
            self.assertIsNone(payload)
            self.assertEqual(reasons, [])

    def test_build_payload_prepends_new_image_nondestructively_and_handles_null_or_bad_pos(self) -> None:
        old_img = "https://m.media-amazon.com/images/I/51oKECLFnNL.jpg"
        new_img = "https://m.media-amazon.com/images/I/51DK9sfj+qL.jpg"
        prod = {
            "title": "Old Veeqo Title",
            "main_image_src": make_veeqo_thumb(old_img),
        }
        # Aux image has null position, another has nonnumeric position -> must NOT crash or sort ahead of pos 0
        imgs = [
            {"id": 99, "display_position": None, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/aux.jpg")},
            {"id": 102, "display_position": "bad", "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/bad.jpg")},
            {"id": 100, "display_position": 0, "picture_url_original": make_veeqo_thumb(old_img)},
        ]
        payload, reasons = sync.build_veeqo_update_payload(
            prod, imgs, target_title="New Amazon Title", target_image_url=new_img
        )
        self.assertEqual(reasons, ["title", "image_prepend_pos0"])
        self.assertEqual(
            payload,
            {
                "product": {
                    "title": "New Amazon Title",
                    "images_attributes": [
                        {"src": new_img, "display_position": 0},
                        {"id": 100, "display_position": 1},
                        {"id": 99, "display_position": 2},
                        {"id": 102, "display_position": 3},
                    ],
                }
            },
        )

    def test_run_sync_verifies_readback_via_get_and_fails_on_mismatch(self) -> None:
        class MismatchVeeqo:
            def __init__(self):
                self.gets = 0
                self.puts = 0

            def request(self, method, path, payload=None):
                if method == "GET" and path == "/products/1":
                    self.gets += 1
                    return {
                        "id": 1,
                        "title": "Stuck Old Title",
                        "main_image_src": make_veeqo_thumb("https://m.media-amazon.com/images/I/old.jpg"),
                        "sellables": [
                            {"channel_sellables": [{"url": "https://amazon.com/dp/B0H85RZDX5"}]}
                        ],
                    }
                if method == "GET" and path == "/products/1/images":
                    return [
                        {"id": 50, "display_position": 0, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/old.jpg")}
                    ]
                if method == "PUT" and path == "/products/1":
                    self.puts += 1
                    return {"id": 1}
                raise AssertionError(f"Unexpected {method} {path}")

        class FakeSpApi:
            def get_catalog_batch(self, asins):
                return {
                    "B0H85RZDX5": {
                        "title": "New Live Title",
                        "main_candidates": ["https://m.media-amazon.com/images/I/new.jpg"],
                    }
                }

        veeqo = MismatchVeeqo()
        orig_pick = sync.pick_under_1mb_image
        sync.pick_under_1mb_image = lambda cands, **kw: cands[0] if cands else None
        try:
            stats = sync.run_sync(
                veeqo=veeqo,  # type: ignore[arg-type]
                spapi=FakeSpApi(),  # type: ignore[arg-type]
                product_ids=[1],
                dry_run=False,
            )
        finally:
            sync.pick_under_1mb_image = orig_pick

        self.assertEqual(veeqo.puts, 1)
        self.assertEqual(veeqo.gets, 2)  # initial GET + readback verification GET
        self.assertEqual(stats["updated"], 0)
        self.assertEqual(stats["errors"], 1)
        self.assertEqual(stats["details"][0]["action"], "readback_mismatch")

    def test_run_sync_recovers_after_ambiguous_put_error_without_retrying_put(self) -> None:
        class AmbiguousPutVeeqo:
            def __init__(self):
                self.puts = 0
                self.written = False

            def request(self, method, path, payload=None):
                if method == "GET" and path == "/products/1":
                    return {
                        "id": 1,
                        "title": "New Live Title" if self.written else "Old Title",
                        "main_image_src": make_veeqo_thumb(
                            "https://m.media-amazon.com/images/I/new.jpg"
                            if self.written
                            else "https://m.media-amazon.com/images/I/old.jpg"
                        ),
                        "sellables": [
                            {"channel_sellables": [{"url": "https://amazon.com/dp/B0H85RZDX5"}]}
                        ],
                    }
                if method == "GET" and path == "/products/1/images":
                    if self.written:
                        return [
                            {"id": 51, "display_position": 0, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/new.jpg")},
                            {"id": 50, "display_position": 1, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/old.jpg")},
                        ]
                    return [
                        {"id": 50, "display_position": 0, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/old.jpg")}
                    ]
                if method == "PUT" and path == "/products/1":
                    self.puts += 1
                    self.written = True
                    raise sync.SanitizedApiError("veeqo", "PUT /products/1", status_code=502, request_id="req-123", code="http_error")
                raise AssertionError(f"Unexpected {method} {path}")

        class FakeSpApi:
            def get_catalog_batch(self, asins):
                return {
                    "B0H85RZDX5": {
                        "title": "New Live Title",
                        "main_candidates": ["https://m.media-amazon.com/images/I/new.jpg"],
                    }
                }

        veeqo = AmbiguousPutVeeqo()
        orig_pick = sync.pick_under_1mb_image
        sync.pick_under_1mb_image = lambda cands, **kw: cands[0] if cands else None
        try:
            stats = sync.run_sync(
                veeqo=veeqo,  # type: ignore[arg-type]
                spapi=FakeSpApi(),  # type: ignore[arg-type]
                product_ids=[1],
                dry_run=False,
            )
        finally:
            sync.pick_under_1mb_image = orig_pick

        self.assertEqual(veeqo.puts, 1)  # Zero blind PUT retries!
        self.assertEqual(stats["updated"], 1)
        self.assertEqual(stats["errors"], 0)
        self.assertEqual(stats["details"][0]["recovered_after_put_error"]["request_id"], "req-123")

    def test_parse_retry_after_handles_numeric_and_http_date(self) -> None:
        self.assertEqual(sync.parse_retry_after("4"), 4.0)
        self.assertEqual(sync.parse_retry_after("999", cap=10.0), 10.0)
        self.assertEqual(sync.parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT"), 0.0)

    def test_sanitized_api_error_never_contains_raw_body(self) -> None:
        err = sync.SanitizedApiError("veeqo", "GET /orders", status_code=500, request_id="abc-1", code="http_error")
        d = err.to_dict()
        self.assertEqual(
            d,
            {"service": "veeqo", "operation": "GET /orders", "code": "http_error", "status_code": 500, "request_id": "abc-1"},
        )

    def test_validate_amazon_only_product_rejects_unresolved_tiktok_channel_id(self) -> None:
        prod = {
            "active_channels": [
                {"id": 698782, "type_code": "amazon", "name": "Salutem"},
                {"id": 999999},  # unresolved linked channel (e.g. TikTok id-only)
            ],
            "sellables": [
                {"channel_sellables": [{"url": "https://amazon.com/dp/B0H85RZDX5"}]}
            ],
        }
        status, asin, _ = sync.validate_amazon_only_product(prod)
        self.assertEqual(status, "skip_shared_non_amazon")
        self.assertIsNone(asin)

    def test_parse_catalog_rejects_missing_marketplace_id(self) -> None:
        parsed = sync.parse_catalog_items_response(
            {
                "items": [
                    {
                        "asin": "B0NOTAG123",
                        "summaries": [{"itemName": "Untagged Title"}],
                        "images": [{"images": [{"variant": "MAIN", "height": 500, "link": "https://img/u.jpg"}]}],
                    }
                ]
            }
        )
        self.assertEqual(parsed, {})

    def test_run_sync_fails_when_readback_loses_prewrite_gallery_image(self) -> None:
        class GalleryLossVeeqo:
            def __init__(self):
                self.updated = False

            def request(self, method, path, payload=None):
                if method == "GET" and path == "/products/1":
                    return {
                        "id": 1,
                        "title": "New Live Title" if self.updated else "Old Title",
                        "main_image_src": make_veeqo_thumb(
                            "https://m.media-amazon.com/images/I/new.jpg"
                            if self.updated
                            else "https://m.media-amazon.com/images/I/old.jpg"
                        ),
                        "sellables": [
                            {"channel_sellables": [{"url": "https://amazon.com/dp/B0H85RZDX5"}]}
                        ],
                    }
                if method == "GET" and path == "/products/1/images":
                    if self.updated:
                        # Original photo id 50 disappeared!
                        return [
                            {"id": 99, "display_position": 0, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/new.jpg")}
                        ]
                    return [
                        {"id": 50, "display_position": 0, "picture_url_original": make_veeqo_thumb("https://m.media-amazon.com/images/I/old.jpg")}
                    ]
                if method == "PUT" and path == "/products/1":
                    self.updated = True
                    return {"id": 1}
                raise AssertionError(f"Unexpected {method} {path}")

        class FakeSpApi:
            def get_catalog_batch(self, asins):
                return {
                    "B0H85RZDX5": {
                        "title": "New Live Title",
                        "main_candidates": ["https://m.media-amazon.com/images/I/new.jpg"],
                    }
                }

        orig_pick = sync.pick_under_1mb_image
        sync.pick_under_1mb_image = lambda cands, **kw: cands[0] if cands else None
        try:
            stats = sync.run_sync(
                veeqo=GalleryLossVeeqo(),  # type: ignore[arg-type]
                spapi=FakeSpApi(),  # type: ignore[arg-type]
                product_ids=[1],
                dry_run=False,
            )
        finally:
            sync.pick_under_1mb_image = orig_pick

        self.assertEqual(stats["updated"], 0)
        self.assertEqual(stats["errors"], 1)
        self.assertEqual(stats["details"][0]["action"], "readback_gallery_loss")
        self.assertEqual(stats["details"][0]["missing_image_ids"], [50])

    def test_main_rejects_invalid_product_ids_instead_of_scanning_orders(self) -> None:
        import io
        from contextlib import redirect_stderr
        for bad in ("typo", "", "   ", "123,"):
            err_buf = io.StringIO()
            with redirect_stderr(err_buf):
                rc = sync.main(["--veeqo-env", "/nonexistent", "--product-ids", bad])
            self.assertEqual(rc, 2)
            self.assertIn("invalid_product_ids", err_buf.getvalue())

    def test_channel_link_status_rejects_conflicting_signals(self) -> None:
        self.assertEqual(
            sync._channel_link_status({"id": 999, "type_code": "walmart"}, "amazon", "https://amazon.com/dp/B0H85RZDX5"),
            "non_amazon",
        )
        self.assertEqual(
            sync._channel_link_status({"id": 999}, "amazon", "https://amazon.com/dp/B0H85RZDX5"),
            "non_amazon",
        )
        self.assertEqual(
            sync._channel_link_status({"id": 1, "type_code": "amazon"}, "   ", "https://amazon.com/dp/B0H85RZDX5"),
            "non_amazon",
        )
        self.assertEqual(
            sync._channel_link_status({"id": 1, "type_code": "amazon"}, "amazon", "   "),
            "non_amazon",
        )
        self.assertEqual(
            sync._channel_link_status({"id": 1, "type_code": "amazon"}, ["amazon"], "https://amazon.com/dp/B0H85RZDX5"),
            "non_amazon",
        )


if __name__ == "__main__":
    unittest.main()
