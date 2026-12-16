"""Loopback-only read-only dashboard HTTP server."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit, unquote

from dashboard_data import build_summary

HERE = Path(__file__).resolve().parent
DEFAULT_DATA = Path('/root/.openclaw/workspace/data/adjustments')
ALLOWED_FILTERS = {'store', 'carrier', 'class', 'status', 'q', 'case_id'}
STATIC = {'/': ('index.html', 'text/html; charset=utf-8'), '/static/app.js': ('app.js', 'text/javascript; charset=utf-8'), '/static/app.css': ('app.css', 'text/css; charset=utf-8')}


def handler_factory(data_root, approvals_path, stale_hours):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            # Do not log search strings or other query parameters.
            print('%s - %s' % (self.client_address[0], fmt % args if '"' not in fmt else self.command + ' ' + urlsplit(self.path).path))

        def _send(self, code, body, content_type='application/json; charset=utf-8'):
            self.send_response(code)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'")
            self.send_header('Referrer-Policy', 'no-referrer')
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code, obj):
            self._send(code, json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))

        def _error(self, status, code, msg):
            self._json(status, {'error': msg, 'code': code})

        def do_GET(self):
            host = self.headers.get('Host', '')
            allowed = {f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'}
            if host not in allowed:
                return self._error(403, 'forbidden_host', 'Недопустимый Host')
            if len(self.path.encode('utf-8')) > 2048:
                return self._error(414, 'query_too_long', 'Слишком длинный запрос')
            parsed = urlsplit(self.path)
            path = unquote(parsed.path)
            if path in STATIC:
                filename, mime = STATIC[path]
                self._send(200, (HERE / 'static' / filename).read_bytes(), mime)
                return
            if path == '/healthz':
                return self._json(200, {'ok': True})
            if path not in {'/api/summary', '/api/cases', '/api/transactions', '/api/credits', '/api/sources'}:
                return self._error(404, 'not_found', 'Не найдено')
            try:
                params = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=False)
                if any(len(v) != 1 for v in params.values()):
                    raise ValueError('Повтор параметра')
                allowed_keys = ALLOWED_FILTERS | ({'limit', 'offset', 'sort'} if path == '/api/cases' else {'limit', 'offset'} if path in {'/api/transactions', '/api/credits'} else set())
                if set(params) - allowed_keys:
                    raise ValueError('Неизвестный параметр')
                filters = {k: params[k][0] for k in ALLOWED_FILTERS if k in params and params[k][0]}
                summary = build_summary(data_root, approvals_path=approvals_path, stale_hours=stale_hours, filters=filters)
                if path == '/api/summary':
                    return self._json(200, summary)
                if path == '/api/sources':
                    return self._json(200, {'generated_at': summary['generated_at'], 'sources': summary['sources']})
                limit = int(params.get('limit', ['100'])[0])
                offset = int(params.get('offset', ['0'])[0])
                if not 1 <= limit <= 500 or offset < 0:
                    raise ValueError('Некорректные limit/offset')
                field = {'/api/cases': 'by_case', '/api/transactions': 'transactions', '/api/credits': 'credits'}[path]
                items = [{**row, 'store': store} for store, info in summary['stores'].items() for row in info[field]]
                if path == '/api/cases':
                    sort = params.get('sort', ['amount_desc'])[0]
                    if sort not in {'amount_desc', 'amount_asc', 'case_id'}:
                        raise ValueError('Некорректная сортировка')
                    items.sort(key=(lambda r: r['case_id']) if sort == 'case_id' else (lambda r: r['accrued_cents']), reverse=sort == 'amount_desc')
                return self._json(200, {'generated_at': summary['generated_at'], 'total': len(items), 'limit': limit, 'offset': offset, 'items': items[offset:offset+limit]})
            except (ValueError, TypeError) as exc:
                return self._error(400, 'bad_request', str(exc))
            except OSError:
                return self._error(500, 'source_error', 'Ошибка чтения источника')

        def do_POST(self): self._error(405, 'method_not_allowed', 'Разрешён только GET')
        do_PUT = do_POST
        do_DELETE = do_POST
        do_PATCH = do_POST
        do_HEAD = do_POST
        do_OPTIONS = do_POST
        do_TRACE = do_POST
        do_CONNECT = do_POST

        def __getattr__(self, name):
            if name.startswith('do_'):
                return self.do_POST
            raise AttributeError(name)
    return Handler


def main():
    parser = argparse.ArgumentParser(description='Локальный dashboard возвратов Amazon')
    parser.add_argument('--data-root', type=Path, default=DEFAULT_DATA)
    parser.add_argument('--approvals-path', type=Path)
    parser.add_argument('--port', type=int, default=8787)
    parser.add_argument('--bind', default='127.0.0.1')
    parser.add_argument('--stale-hours', type=float, default=48)
    args = parser.parse_args()
    if args.bind != '127.0.0.1': parser.error('Разрешён только --bind 127.0.0.1')
    if not 0 <= args.port <= 65535: parser.error('Некорректный порт')
    if args.stale_hours < 0: parser.error('Некорректный порог свежести')
    server = ThreadingHTTPServer(('127.0.0.1', args.port), handler_factory(args.data_root, args.approvals_path, args.stale_hours))
    print(f'http://127.0.0.1:{server.server_port}', flush=True)
    try: server.serve_forever()
    except KeyboardInterrupt: pass
    finally: server.server_close()


if __name__ == '__main__': main()
