import unittest
from digest import FAILED, render

TEXT = 'Customer Service — ждут ответа: 1\nПРОСРОЧЕНО · Jason · 114-9973587-4401856'


class DigestTest(unittest.TestCase):
    def test_mail_queue_text_is_printed_as_is(self):
        self.assertEqual(render({'source': 'amazon_mail', 'stale': False, 'digestRu': TEXT}), TEXT)
        self.assertEqual(render({'source': 'hub_ingest', 'stale': False, 'digestRu': TEXT}), TEXT)

    def test_nobody_waiting_stays_silent(self):
        self.assertEqual(render({'source': 'amazon_mail', 'stale': False, 'digestRu': 'NO_REPLY'}), 'NO_REPLY')

    def test_stale_or_malformed_fails_closed(self):
        for data in [None, {}, {'source': 'amazon_mail', 'stale': True, 'digestRu': TEXT},
                     {'source': 'amazon_mail', 'digestRu': TEXT}, {'source': 'amazon_mail', 'stale': False},
                     {'source': 'seller_central_screen', 'stale': False, 'digestRu': TEXT}]:
            self.assertEqual(render(data), FAILED)


if __name__ == '__main__':
    unittest.main()
