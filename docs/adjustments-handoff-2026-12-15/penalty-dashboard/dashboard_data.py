"""Read-only, source-backed Amazon adjustment dashboard model (stdlib only)."""
import csv
import io
import re
from collections import defaultdict
from datetime import datetime, timezone, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path

PEN_REQUIRED = {'transaction_id', 'amount_usd', 'case_id', 'status', 'order_id', 'carrier', 'class', 'posted_utc', 'credit_tx'}
CREDIT_REQUIRED = {'transaction_id', 'amount_usd', 'kind', 'matched_order', 'matched_in'}
QUEUE_REQUIRED = {'order_id', 'case_id', 'amount_usd', 'status', 'class', 'store'}
APP_REQUIRED = {'store', 'case_id', 'amount_usd', 'approved_on', 'evidence'}
FILTER_KEYS = {'store', 'carrier', 'class', 'status', 'q', 'case_id'}
ORDER_RE = re.compile(r'^\d{3}-\d{7}-\d{7}$')
WORK = {'FILED', 'REFILED', 'SUBMITTED', 'PENDING', 'SENT'}
NOT_FILED = {'NEW', 'NEEDS'}
DENIED = {'DENIED', 'REJECTED'}
KNOWN_STATUS = WORK | NOT_FILED | DENIED | {'SKIPPED', 'CREDITED'}


def _cents(value):
    try:
        amount = Decimal(str(value).strip())
        if not amount.is_finite() or amount.as_tuple().exponent < -2:
            raise ValueError('invalid precision')
        return int(amount * 100)
    except (InvalidOperation, ValueError, TypeError):
        raise ValueError('invalid amount') from None


def _family(status):
    family = re.split(r'[_\s;(]', (status or '').strip(), 1)[0].upper()
    return family if family in KNOWN_STATUS else 'OTHER'


def _cases(value):
    return list(dict.fromkeys(x.strip() for x in re.split(r'[|;]', value or '') if x.strip()))


def _date(row):
    return (row.get('date_et') or row.get('posted_utc') or '')[:10]


def _source(path, ident, required, now, stale_hours, money=True):
    src = {'id': ident, 'path': str(path), 'status': 'missing', 'rows': 0, 'bad_rows': 0,
           'mtime_utc': None, 'age_hours': None, 'stale': None, 'error': None}
    if not path.is_file():
        src['error'] = 'Источник отсутствует'
        return [], src
    try:
        stat = path.stat()
        src['mtime_utc'] = datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat()
        src['age_hours'] = round((now.timestamp() - stat.st_mtime) / 3600, 2)
        src['stale'] = src['age_hours'] > stale_hours
        with path.open('rb') as f:
            raw = f.read()
        reader = csv.DictReader(io.StringIO(raw.decode('utf-8-sig'), newline=''))
        if not required.issubset(set(reader.fieldnames or [])):
            raise ValueError('Отсутствуют обязательные колонки: ' + ', '.join(sorted(required - set(reader.fieldnames or []))))
        rows = []
        for row in reader:
            src['rows'] += 1
            try:
                if None in row or any(row.get(k) is None for k in required) or not (row.get('transaction_id') or row.get('case_id') or row.get('order_id')):
                    raise ValueError('invalid row')
                if 'transaction_id' in required:
                    row['transaction_id'] = row['transaction_id'].strip()
                    if not row['transaction_id']:
                        raise ValueError('missing transaction id')
                if required == APP_REQUIRED and any(not row[k].strip() for k in APP_REQUIRED):
                    raise ValueError('missing approval evidence or identity')
                if money:
                    row['amount_cents'] = _cents(row['amount_usd'])
                rows.append(row)
            except ValueError:
                src['bad_rows'] += 1
        src['status'] = 'partial' if src['bad_rows'] else 'ok'
        return rows, src
    except (OSError, UnicodeError, csv.Error, ValueError) as exc:
        src['status'] = 'error'
        src['error'] = str(exc)
        return [], src


def _dedup(rows, store, kind, warnings):
    seen, out = set(), []
    for row in rows:
        tx = row['transaction_id'].strip()
        if tx in seen:
            warnings.append({'code': 'duplicate_tx', 'store': store, 'msg': f'Повтор {kind} transaction_id {tx}'})
            continue
        seen.add(tx)
        out.append(row)
    return out


def _sum_or_none(values):
    return None if not values or any(v is None for v in values) else sum(values)


PAUSED_STORES = frozenset({'amzcommerce'})  # приказ Владимира 08.10: AMZ Commerce на паузе, старые файлы — норма


def build_summary(data_root, *, approvals_path=None, now=None, stale_hours=48, filters=None, paused_stores=PAUSED_STORES):
    """Re-read CSV sources; never write into data_root. Monetary fields are integer cents."""
    root = Path(data_root)
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    filters = {k: str(v) for k, v in (filters or {}).items() if v is not None and str(v) != ''}
    if set(filters) - FILTER_KEYS:
        raise ValueError('unknown filter')
    stores_found = sorted(p.name for p in (root / 'cases').iterdir() if p.is_dir() and not p.name.startswith('.') and '.bak' not in p.name and p.name != 'evidence' and not p.is_symlink()) if (root / 'cases').is_dir() else []
    if filters.get('store') and filters['store'] not in stores_found:
        raise ValueError('unknown store')
    if stale_hours < 0:
        raise ValueError('invalid stale hours')
    warnings, sources, stores, chart = [], [], {}, defaultdict(lambda: {'accrued_cents': 0, 'confirmed_credited_cents': 0, 'auto_refund_cents': 0})
    approval_file = Path(approvals_path) if approvals_path is not None else Path(__file__).resolve().parent / 'approvals.csv'
    approval_rows, approval_src = _source(approval_file, 'approvals.csv', APP_REQUIRED, now, stale_hours)
    approval_src['optional'] = True
    sources.append(approval_src)
    if approval_src['status'] == 'missing':
        warnings.append({'code': 'no_approvals_source', 'store': None, 'msg': 'Нет структурированного источника одобрений'})
    selected = [filters['store']] if filters.get('store') else stores_found
    for store in selected:
        folder = root / 'cases' / store
        pens, ps = _source(folder / 'penalties.csv', store + '/penalties.csv', PEN_REQUIRED, now, stale_hours)
        creds, cs = _source(folder / 'credits.csv', store + '/credits.csv', CREDIT_REQUIRED, now, stale_hours)
        queue, qs = _source(folder / 'queue.csv', store + '/queue.csv', QUEUE_REQUIRED, now, stale_hours, money=False)
        sources.extend([ps, cs, qs])
        for src in (ps, cs, qs):
            if store in paused_stores:
                src['paused'] = True
                src['stale'] = False
            if src['status'] in ('missing', 'error'):
                warnings.append({'code': 'missing_source', 'store': store, 'msg': f"{src['id']}: {src['error']}"})
            if src['bad_rows']:
                warnings.append({'code': 'bad_rows', 'store': store, 'msg': f"{src['id']}: {src['bad_rows']} некорректных строк"})
            if src['stale']:
                warnings.append({'code': 'stale_source', 'store': store, 'msg': f"{src['id']}: источник устарел"})
        pens = _dedup(pens, store, 'penalty', warnings)
        creds = _dedup(creds, store, 'credit', warnings)
        # Resolve evidence against the FULL ledger before filtering; a filter must
        # never turn an ambiguous order into a unique payment allocation.
        all_pens = pens
        links = {}
        for c in creds:
            direct = [p for p in all_pens if p.get('credit_tx') == c['transaction_id']]
            order = [p for p in all_pens if c.get('matched_order') and p.get('order_id') == c['matched_order']]
            if direct:
                links[c['transaction_id']] = (direct, 'credit_tx')
            elif len(order) == 1 and c.get('matched_in', '').upper() != 'AMBIGUOUS' and ps['status'] == 'ok':
                links[c['transaction_id']] = (order, 'matched_order')
            else:
                links[c['transaction_id']] = ([], 'none')
        def pen_matches(p):
            if filters.get('carrier') and (p.get('carrier') or 'не указан') != filters['carrier']:
                return False
            if filters.get('class') and (p.get('class') or 'не указан') != filters['class']:
                return False
            if filters.get('status') and _family(p.get('status')) != filters['status'].upper():
                return False
            if filters.get('case_id') and filters['case_id'] not in _cases(p.get('case_id')):
                return False
            if filters.get('q') and filters['q'].casefold() not in ' '.join([p.get('case_id', ''), p.get('order_id', ''), p.get('transaction_id', '')]).casefold():
                return False
            return True
        pens = [p for p in pens if pen_matches(p)]
        # A credit without a proved order/transaction link remains store-level only. Filters on penalties do not manufacture attribution.
        scoped = bool(set(filters) - {'store'})
        selected_ids = {p['transaction_id'] for p in pens}
        if scoped:
            creds = [c for c in creds if links[c['transaction_id']][0]
                     and all(p['transaction_id'] in selected_ids for p in links[c['transaction_id']][0])]
        confirmed, auto = [], []
        for c in creds:
            (auto if c.get('kind', '').startswith('PostageRefund_') or c.get('matched_in') == 'carrier_auto_refund' else confirmed).append(c)
        case_map = {}
        unassigned = 0
        transactions = []
        carrier_sums, status_sums, class_sums = defaultdict(int), defaultdict(int), defaultdict(int)
        for p in pens:
            amount = p['amount_cents']; ids = _cases(p.get('case_id'))
            if not ids: unassigned += amount
            carrier_sums[p.get('carrier') or 'не указан'] += amount
            status_sums[_family(p.get('status'))] += amount
            class_sums[p.get('class') or 'не указан'] += amount
            transactions.append({'store': store, 'transaction_id': p['transaction_id'], 'posted_utc': p.get('posted_utc'), 'date_et': p.get('date_et'), 'order_id': p.get('order_id'), 'amount_cents': amount, 'carrier': p.get('carrier') or 'не указан', 'class': p.get('class') or 'не указан', 'status': p.get('status'), 'status_family': _family(p.get('status')), 'case_ids': ids, 'credit_tx': p.get('credit_tx'), 'evidence': 'none', 'confirmed_credited_cents': None})
            day = _date(p)
            if day: chart[day]['accrued_cents'] += amount
            for cid in ids:
                entry = case_map.setdefault(cid, {'case_id': cid, 'accrued_cents': 0, 'exclusive_accrued_cents': 0, 'shared': False, 'confirmed_credited_cents': None, 'evidence': 'none', 'transaction_count': 0})
                entry['accrued_cents'] += amount; entry['transaction_count'] += 1
                if len(ids) == 1: entry['exclusive_accrued_cents'] += amount
                else: entry['shared'] = True
        credit_rows = []
        linked_confirmed = set()
        for c in creds:
            is_auto = c in auto
            linked_pens, evidence = links[c['transaction_id']]
            if not is_auto and evidence != 'none':
                linked_confirmed.add(c['transaction_id'])
                # Each credit is counted once per case, regardless of the number
                # of penalties pointing at it. Row amounts require unique allocation.
                case_ids = {cid for p in linked_pens for cid in _cases(p.get('case_id'))}
                for cid in case_ids & case_map.keys():
                    entry = case_map[cid]
                    entry['confirmed_credited_cents'] = (entry['confirmed_credited_cents'] or 0) + c['amount_cents']
                    entry['evidence'] = evidence
                if len(linked_pens) == 1:
                    for tx in transactions:
                        if tx['transaction_id'] == linked_pens[0]['transaction_id']:
                            tx['evidence'] = evidence
                            tx['confirmed_credited_cents'] = (tx['confirmed_credited_cents'] or 0) + c['amount_cents']
            credit_rows.append({'store': store, 'transaction_id': c['transaction_id'], 'posted_utc': c.get('posted_utc'), 'date_et': c.get('date_et'), 'amount_cents': c['amount_cents'], 'kind': c.get('kind'), 'matched_order': c.get('matched_order'), 'matched_in': c.get('matched_in'), 'evidence': evidence})
            day = _date(c)
            if day: chart[day]['auto_refund_cents' if is_auto else 'confirmed_credited_cents'] += c['amount_cents']
        store_approvals = [a for a in approval_rows if a['store'] == store]
        # Case-level approvals cannot be allocated to arbitrary carrier/status
        # subsets. Unknown is safer than repeating the whole store's approval.
        approval_scope_supported = not (set(filters) - {'store', 'case_id'})
        if filters.get('case_id'):
            store_approvals = [a for a in store_approvals if a['case_id'] == filters['case_id']]
        approval_match = {}
        approved = None; pending = None; pending_max = None
        if approval_src['status'] == 'ok' and approval_scope_supported:
            approved = sum(a['amount_cents'] for a in store_approvals)
            # Only credits belonging unambiguously to ONE case can settle that
            # case's approvals. Consume each credit once across approval rows.
            credit_budget = defaultdict(int)
            for c in confirmed:
                linked_pens, evidence = links[c['transaction_id']]
                ids = {cid for p in linked_pens for cid in _cases(p.get('case_id'))}
                if len(ids) == 1 and all(_cases(p.get('case_id')) for p in linked_pens):
                    credit_budget[next(iter(ids))] += c['amount_cents']
            pending = approved if cs['status'] == 'ok' else None
            for a in store_approvals:
                cid = a['case_id']
                settled = min(a['amount_cents'], max(0, credit_budget[cid]))
                credit_budget[cid] -= settled
                if pending is not None:
                    pending -= settled
                status = (case_map.get(cid, {}).get('evidence', 'none') if settled else
                          'amount_match_only' if any(c['amount_cents'] == a['amount_cents'] for c in confirmed) else 'none')
                approval_match[cid] = {'status': status, 'amount_cents': a['amount_cents']}
            pending_max = pending
        pen_ok = ps['status'] in ('ok', 'partial')
        cr_ok = cs['status'] in ('ok', 'partial') and (not scoped or ps['status'] == 'ok')
        totals = {'accrued_cents': sum(p['amount_cents'] for p in pens) if pen_ok else None,
                  'accrued_tx_count': len(pens) if pen_ok else None,
                  'accrued_incomplete': ps['status'] != 'ok',
                  'credits_incomplete': cs['status'] != 'ok' or (scoped and ps['status'] != 'ok'),
                  'in_work_cents': sum(p['amount_cents'] for p in pens if _family(p.get('status')) in WORK) if pen_ok else None,
                  'not_filed_cents': sum(p['amount_cents'] for p in pens if _family(p.get('status')) in NOT_FILED) if pen_ok else None,
                  'denied_cents': sum(p['amount_cents'] for p in pens if _family(p.get('status')) in DENIED) if pen_ok else None,
                  'approved_cents': approved, 'approved_not_credited_cents': pending,
                  'approved_not_credited_max_cents': pending_max, 'approved_not_credited_uncertain': pending != pending_max if pending is not None else None,
                  'approved_credit_match': approval_match,
                  'confirmed_credited_cents': sum(c['amount_cents'] for c in confirmed) if cr_ok else None,
                  'auto_refund_cents': sum(c['amount_cents'] for c in auto) if cr_ok else None,
                  'auto_refund_count': len(auto) if cr_ok else None,
                  'unlinked_credit_cents': sum(c['amount_cents'] for c in confirmed if c['transaction_id'] not in linked_confirmed) if cr_ok else None}
        pen_orders = {p.get('order_id') for p in pens if p.get('order_id')}
        queue_order_rows = [q for q in queue if ORDER_RE.fullmatch(q.get('order_id', ''))]
        queue_orders = {q['order_id'] for q in queue if q.get('order_id')}
        scope = {'orders_in_both': len(pen_orders & queue_orders), 'orders_only_penalties': len(pen_orders - queue_orders), 'orders_only_queue': len(queue_orders - pen_orders), 'comparable': ps['status'] == 'ok' and qs['status'] == 'ok' and pen_orders == queue_orders}
        if not scope['comparable']:
            warnings.append({'code': 'scope_mismatch', 'store': store, 'msg': 'Охват penalties и queue не сопоставим'})
        if any(x['shared'] for x in case_map.values()):
            warnings.append({'code': 'shared_cases', 'store': store, 'msg': 'Некоторые транзакции присутствуют в нескольких кейсах'})
        stores[store] = {'totals': totals, 'by_case': sorted(case_map.values(), key=lambda x: (-x['accrued_cents'], x['case_id'])),
                         'by_carrier': [{'name': k, 'accrued_cents': v} for k, v in sorted(carrier_sums.items())],
                         'by_status': [{'name': k, 'accrued_cents': v} for k, v in sorted(status_sums.items())],
                         'by_class': [{'name': k, 'accrued_cents': v} for k, v in sorted(class_sums.items())],
                         'scope': scope, 'unassigned_case': {'accrued_cents': unassigned if pen_ok else None},
                         'queue': {'order_rows': len(queue_order_rows), 'order_amount_cents': None, 'non_order_rows': len(queue)-len(queue_order_rows), 'non_order_amount_cents': None},
                         'by_case_additive': False, 'case_sum_exceeds_total': sum(x['accrued_cents'] for x in case_map.values()) > (totals['accrued_cents'] or 0),
                         'transactions': transactions, 'credits': credit_rows}
    sum_keys = ['accrued_cents', 'accrued_tx_count', 'in_work_cents', 'not_filed_cents', 'denied_cents', 'approved_cents', 'approved_not_credited_cents', 'approved_not_credited_max_cents', 'confirmed_credited_cents', 'auto_refund_cents', 'auto_refund_count', 'unlinked_credit_cents']
    total = {k: _sum_or_none([s['totals'][k] for s in stores.values()]) for k in sum_keys}
    total['approved_not_credited_uncertain'] = any(s['totals']['approved_not_credited_uncertain'] for s in stores.values()) if stores else None
    total['accrued_incomplete'] = any(s['totals']['accrued_incomplete'] for s in stores.values()) or not stores
    total['credits_incomplete'] = any(s['totals']['credits_incomplete'] for s in stores.values()) or not stores
    # Calendar-day cumulative series from the same deduplicated, filtered confirmed
    # credits as the canonical KPI. Auto refunds and approvals never enter it.
    daily = {}
    undated_cents = 0
    for day, amounts in chart.items():
        cents = amounts['confirmed_credited_cents']
        if not cents:
            continue
        try:
            parsed = datetime.strptime(day, '%Y-%m-%d').date()
            if parsed.isoformat() != day:
                raise ValueError('noncanonical date')
        except ValueError:
            undated_cents += cents
            continue
        daily[parsed] = daily.get(parsed, 0) + cents
    cumulative = []
    running = 0
    if daily:
        day, last = min(daily), max(daily)
        while day <= last:
            received = daily.get(day, 0)
            running += received
            cumulative.append({'date': day.isoformat(), 'received_cents': received,
                               'cumulative_cents': running})
            day += timedelta(days=1)
    cumulative_chart = {'points': cumulative, 'undated_cents': undated_cents,
                        'complete': total['confirmed_credited_cents'] is not None
                        and undated_cents == 0
                        and running == total['confirmed_credited_cents']}
    return {'generated_at': now.isoformat(), 'sources': sources, 'stores': stores, 'totals': total,
            'cumulative_chart': cumulative_chart,
            'chart': [{'date': day, **points} for day, points in sorted(chart.items())], 'warnings': warnings, 'filters': filters}
