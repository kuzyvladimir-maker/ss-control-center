"""Export a private standalone snapshot; does not modify source registries."""
import argparse
import html
import json
from pathlib import Path
from dashboard_data import build_summary

HERE = Path(__file__).resolve().parent

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data-root', type=Path, default=Path('/root/.openclaw/workspace/data/adjustments'))
    ap.add_argument('--approvals-path', type=Path)
    ap.add_argument('--output', type=Path, required=True)
    args = ap.parse_args()
    summary = build_summary(args.data_root, approvals_path=args.approvals_path)
    payload = {'summary': summary,
               'transactions': [{**r, 'store': store} for store, s in summary['stores'].items() for r in s['transactions']],
               'credits': [{**r, 'store': store} for store, s in summary['stores'].items() for r in s['credits']]}
    document = (HERE / 'static/index.html').read_text(encoding='utf-8')
    css = (HERE / 'static/app.css').read_text(encoding='utf-8').replace('</style', '<\\/style')
    js = (HERE / 'static/app.js').read_text(encoding='utf-8').replace('</script', '<\\/script')
    embedded = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026')
    document = document.replace('<link rel="stylesheet" href="/static/app.css">', '<style>'+css+'</style>')
    document = document.replace('<script src="/static/app.js" defer></script>', '<script>window.__SNAPSHOT__='+embedded+';</script><script>'+js+'</script>')
    document = document.replace('ЛОКАЛЬНЫЙ ОБЗОР · AMAZON ADJUSTMENTS', 'СНИМОК · AMAZON ADJUSTMENTS')
    document = document.replace('Подтверждённые начисления и зачисления. Связь между ними показана только при наличии доказательства.', 'Снимок на '+html.escape(summary['generated_at'])+'. Данные не обновляются автоматически; связь показана только при наличии доказательства.')
    args.output.write_text(document, encoding='utf-8')
    print(args.output)

if __name__ == '__main__': main()
