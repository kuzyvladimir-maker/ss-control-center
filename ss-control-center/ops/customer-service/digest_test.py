import unittest
from digest import FAILED, render

TEXT = 'Customer Service — ждут ответа: 1\nПРОСРОЧЕНО · Jason · 114-9973587-4401856'
STALE_TEXT = 'Customer Service — ждут ответа: 1\nИсточник: НЕ ПРОВЕРЕНО: почта не читалась больше 45 минут\nПРОСРОЧЕНО · Jason'


class DigestTest(unittest.TestCase):
    def test_mail_queue_text_is_printed_as_is(self):
        self.assertEqual(render({'source': 'amazon_mail', 'stale': False, 'digestRu': TEXT}), TEXT)
        self.assertEqual(render({'source': 'hub_ingest', 'stale': False, 'digestRu': TEXT}), TEXT)

    def test_nobody_waiting_stays_silent(self):
        self.assertEqual(render({'source': 'amazon_mail', 'stale': False, 'digestRu': 'NO_REPLY'}), 'NO_REPLY')

    def test_stale_source_keeps_known_waiting_buyers(self):
        self.assertEqual(render({'source': 'hub_ingest', 'stale': True, 'digestRu': STALE_TEXT}), STALE_TEXT)

    def test_stale_all_clear_and_malformed_fail_closed(self):
        for data in [None, {}, {'source': 'amazon_mail', 'stale': True, 'digestRu': 'NO_REPLY'},
                     {'source': 'amazon_mail', 'digestRu': TEXT}, {'source': 'amazon_mail', 'stale': False},
                     {'source': 'seller_central_screen', 'stale': False, 'digestRu': TEXT}]:
            self.assertEqual(render(data), FAILED)


if __name__ == '__main__':
    unittest.main()
