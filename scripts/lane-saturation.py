#!/usr/bin/env python3
"""Live saturation of every session seen by the hub, read from the usage ledger (#1887).

Run it at any time: it first reads the ledger lines written since the previous run, then prints the
table. A scheduled run every ten minutes keeps that first step short and leaves `current.md` and
`current.json` behind. One line per session that condensed in the window; `--lane` shows each
condensation of one lane. Then what DeepSeek cost, per consumer (#1930). `--watch` stays up and
returns when a seat that is not in `--known` starts to condense in a loop or to burn DeepSeek.
No capture is opened."""
import argparse
import collections
import contextlib
import datetime as dt
import importlib.util
import json
from pathlib import Path
import sqlite3
import statistics
import sys
import time

spec = importlib.util.spec_from_file_location('lane_board', Path(__file__).resolve().parent / 'lane-board.py')
board = importlib.util.module_from_spec(spec)
spec.loader.exec_module(board)
# the normalisations of a ledger line live in ONE place (#2103 reads its rule there)
spec = importlib.util.spec_from_file_location('usage_dims', Path(__file__).resolve().parent / 'lib' / 'usage_dims.py')
usage_dims = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage_dims)
UTC = board.UTC
OUT = board.HOME / 'lane-saturation'
KEEP_DAYS = 9
# A gap longer than this between two requests is idle time, not work.
ACTIVE_GAP_S = 600
STALE_S = 600
# DeepSeek's list price at peak, in dollars per million tokens: fresh input, output, cache read. Half of it
# off-peak. Compared with the provider's own page on 23/12/2026 (#1930): a price written here ages, so the
# rendering carries the date.
DEEPSEEK = (0.30, 1.20, 0.006)
DEEPSEEK_CHECKED = '23/12/2026'
PEAK_HOURS = frozenset((1, 2, 3, 6, 7, 8, 9))  # UTC, Monday to Friday
# What --watch calls a burn: $ in one hour. A loop is defined once, in lane-board.py (#1946).
BURN_USD_H = 2.0
# Why a session condenses, hence what repairs it (#1946). FULL: a new session would obtain a quarter more context
# between two condensations. GULP: tokens read per request. HEAVY: share of the trigger already taken at birth.
FULL_GAIN, GULP_TOKENS, HEAVY_BIRTH = 1.25, 5000, .4
# The store is only a cache of the ledger: another version is dropped and read again.
# v3 (#2103): the row keeps the line's status and whether its input was MEASURED -- a line
# cancelled before the provider's usage frame states a null input, weighs 0, and is counted apart.
STORE_VERSION = 3
SCHEMA = (
    'CREATE TABLE req(day TEXT, t REAL, machine TEXT, session TEXT, role TEXT, sub INT, ctx INT, provider TEXT, '
    'payg INT, workspace TEXT, folder TEXT, usd REAL, key TEXT, status TEXT, unknown INT)',
    'CREATE INDEX req_session ON req(machine, session, t)',
    'CREATE INDEX req_time ON req(t)',
    'CREATE TABLE ledger(day TEXT PRIMARY KEY, offset INT, malformed INT)')


def number(value):
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


def dollars(row, t):
    """What DeepSeek bills for one ledger line sent at `t`; 0 for every other provider, which has no price here."""
    if row.get('provider') != 'deepseek':
        return 0.0
    fresh, out, cached = DEEPSEEK
    peak = t.weekday() < 5 and t.hour in PEAK_HOURS
    return (((number(row.get('in')) + number(row.get('cache_create'))) * fresh + number(row.get('out')) * out
             + number(row.get('cache_read')) * cached) / 1e6 * (1 if peak else .5))


def parse(line, day):
    """One ledger line as a row of the store; None when it is not a finished request.

    #2103 -- a line whose usage never came from the provider states a null input: it weighs 0
    (`number` reads a null as 0) and the row says so, so it can be counted apart from the
    requests whose size was measured."""
    row = json.loads(line)
    t = board.timestamp(row.get('ts_req') or row.get('ts'))
    if t is None:
        raise ValueError('no time')
    if row.get('final') is not True:
        return None
    context = sum(number(row.get(k)) for k in ('in', 'cache_read', 'cache_create'))
    return (day, t.timestamp(), row.get('machine'), row.get('session8'), row.get('role'), int(bool(row.get('subagent'))),
            context, row.get('provider'), board.payg_tokens(row), row.get('workspace'), row.get('cwd_tail'),
            dollars(row, t), row.get('inbound_key'), row.get('status'),
            0 if usage_dims.input_measured(row) else 1)


@contextlib.contextmanager
def transaction(db):
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.execute('COMMIT')
    except BaseException:
        db.execute('ROLLBACK')
        raise


def open_store(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=60, isolation_level=None)

    def current():
        return db.execute('PRAGMA user_version').fetchone()[0] == STORE_VERSION
    if not current():
        with transaction(db):
            # two runs can find the old store at once: only the first one drops it
            if not current():
                for table in ('req', 'ledger'):
                    db.execute('DROP TABLE IF EXISTS ' + table)
                for statement in SCHEMA:
                    db.execute(statement)
                db.execute('PRAGMA user_version=%d' % STORE_VERSION)
    return db


def catch_up(db, ledger, now, keep_days=KEEP_DAYS):
    """Append what the ledger gained since the last run. The offset moves in the same transaction as
    the rows, and stops at the last complete line: a cut anywhere gives the same store."""
    days = [(now - dt.timedelta(days=i)).date().isoformat() for i in range(keep_days, -1, -1)]
    with transaction(db):
        for day in days:
            path = ledger / ('usage-' + day + '.ndjson')
            known = db.execute('SELECT offset, malformed FROM ledger WHERE day=?', (day,)).fetchone()
            offset, malformed = known or (0, 0)
            try:
                size = path.stat().st_size
                if known and size == offset:
                    continue
                if size < offset:
                    # the file was rewritten: what was read from it no longer counts
                    db.execute('DELETE FROM req WHERE day=?', (day,))
                    offset = malformed = 0
                with path.open('rb') as f:
                    f.seek(offset)
                    data = f.read()
            except OSError:
                continue
            end = data.rfind(b'\n') + 1
            rows = []
            for line in data[:end].split(b'\n'):
                if not line.strip():
                    continue
                try:
                    row = parse(line.decode('utf-8', 'replace'), day)
                except (ValueError, TypeError, AttributeError):
                    malformed += 1
                    continue
                if row:
                    rows.append(row)
            db.executemany('INSERT INTO req VALUES(' + ','.join('?' * 15) + ')', rows)
            db.execute('INSERT OR REPLACE INTO ledger VALUES(?,?,?)', (day, offset + end, malformed))
        db.execute('DELETE FROM req WHERE day<?', (days[0],))
        db.execute('DELETE FROM ledger WHERE day<?', (days[0],))


def lane_of(machine, session, folders, cache, seats):
    """The lane of a session: a session fold, else the declared seat it worked in most, else the
    session map of the lane board, else its first folder. A worktree folder never beats a seat."""
    if (machine, session) in board.SESSION_FOLDS:
        return machine + ':' + board.SESSION_FOLDS[(machine, session)]
    seat = board.worked_seat(machine, session, folders, seats)
    if seat:
        return seat
    first = None if (machine + ':' + session) in cache or not folders else folders[0][0]
    return board.seat_for({'machine': machine, 'session8': session, 'workspace': first}, cache)


def flags(s):
    """`boucle`: nearly no work between condensations. The three others are causes, each with its own repair: a new
    session (`session pleine`), sub-agents (`grosses lectures`), fewer tools and instructions (`plancher lourd`).
    How often a session condenses is no reading: a lane that works a lot condenses a lot (#1946)."""
    out = ['boucle'] if s['loop'] else []
    if s['condensations'] < 3:
        return out
    # six condensations at least, so that the first three and the recent ones are not the same
    if s['condensations_total'] >= 6 and s['gain'] >= FULL_GAIN:
        out.append('session pleine')
    if s['per_request'] is not None and s['per_request'] >= GULP_TOKENS:
        out.append('grosses lectures')
    if s['floor_birth'] >= HEAVY_BIRTH * s['trigger']:
        out.append('plancher lourd')
    return out


def folders_of(pairs):
    """[(folder, requests)] in order of first use, from the (workspace, folder) of each request."""
    folders = {}
    for pair in pairs:
        for name in set(pair) - {None, ''}:
            folders[name] = folders.get(name, 0) + 1
    return list(folders.items())


def spend(db, since, until, cache, seats, known=()):
    """Dollars of DeepSeek per consumer between two instants, the dearest first. A consumer is a scoped key,
    else the lane of the session, else the folder: sub-agents and bots count, condensed or not."""
    consumers = {}
    for machine, session, key, workspace, folder, usd, sub, n in db.execute(
            'SELECT machine, session, key, workspace, folder, SUM(usd), SUM(usd*sub), COUNT(*) FROM req '
            'WHERE t>=? AND t<=? AND usd>0 GROUP BY 1, 2, 3, 4, 5', (since, until)).fetchall():
        if session in known or key in known:
            continue
        name = machine or '(machine absente)'
        if key:
            who = 'clé ' + key
        elif session:
            used = db.execute('SELECT workspace, folder FROM req WHERE machine IS ? AND session=? AND t<=? '
                              'ORDER BY t', (machine, session, until))
            who = lane_of(name, session, folders_of(used), cache, seats)
        else:
            who = name + ':' + (workspace or folder or '(sans session)')
        one = consumers.setdefault(who, {'who': who, 'usd': 0.0, 'usd_subagents': 0.0, 'requests': 0, 'sessions': []})
        one['usd'] += usd
        one['usd_subagents'] += sub
        one['requests'] += n
        if session and session not in one['sessions']:
            one['sessions'].append(session)
    return sorted((c for c in consumers.values() if c['who'] not in known), key=lambda c: (-c['usd'], c['who']))


def read_session(db, machine, session, since, until):
    """(figures of the session, its folders in order of first use), or None without a priced main request."""
    rows = db.execute('SELECT t, role, sub, ctx, provider, payg, workspace, folder, usd FROM req '
                      'WHERE machine IS ? AND session=? AND t<=? ORDER BY t', (machine, session, until)).fetchall()
    folders = folders_of(row[6:8] for row in rows)
    found = board.condensations([{'_time': r[0], 'role': r[1], 'subagent': r[2], 'in': r[3], 'provider': r[4]} for r in rows])
    window = [r for r in rows if r[0] >= since]
    main_rows = [r for r in window if not r[2]]
    if not found or not main_rows:
        return None
    _, series, drops = found
    recent = [d for d in drops if d[0] >= since]
    # the intervals that end in the window; the first condensation of a session ends none
    work = board.work_between(series, drops)[-len(recent):] if recent else []
    ends = drops[len(drops) - len(work):]
    loop = board.last_loop(work)
    birth = int(statistics.median(d[2] for d in drops[:3])) if drops else None
    floor = int(statistics.median(d[2] for d in recent)) if recent else None
    trigger = int(statistics.median(d[1] for d in recent)) if recent else None
    typical = statistics.median(work) if work else None
    active = sum(min(b[0] - a[0], ACTIVE_GAP_S) for a, b in zip(main_rows, main_rows[1:])) / 3600
    payers = collections.Counter(r[4] or '?' for r in main_rows)
    result = {
        'machine': machine, 'session': session, 'born': rows[0][0], 'condensations': len(recent),
        'condensations_total': len(drops), 'active_h': round(active, 2),
        'rate_h': round(len(recent) / active, 1) if active >= .25 else None,
        'floor_birth': birth, 'floor_now': floor, 'trigger': trigger, 'work': typical,
        # context a new session would obtain between two condensations, over what this one obtains
        'gain': round((trigger - birth) / (trigger - floor), 2) if recent else None,
        'per_request': round((trigger - floor) / max(typical, 1)) if work else None,
        'loop': {'intervals': loop[1] - loop[0] + 1, 'last': ends[loop[1]][0]} if loop else None,
        'context': series[-1][1], 'payers': [[p, round(100 * n / len(main_rows))] for p, n in payers.most_common(3)],
        'payg_tokens': sum(r[5] for r in window), 'usd': sum(r[8] for r in window), 'last': main_rows[-1][0],
        'timeline': [[d[0], d[1], d[2]] for d in recent]}
    result['flags'] = flags(result)
    return result, folders


def build(db, now, hours, cache, seats):
    until = now.timestamp()
    since = until - hours * 3600
    sessions = []
    for machine, session in db.execute('SELECT DISTINCT machine, session FROM req '
                                       'WHERE t>=? AND t<=? AND session IS NOT NULL', (since, until)).fetchall():
        read = read_session(db, machine, session, since, until)
        if read:
            read[0]['lane'] = lane_of(machine or '(machine absente)', session, read[1], cache, seats)
            sessions.append(read[0])
    for s in sessions:
        # the lane has already gone on in a newer session: nothing to ask of this one, but what it
        # was stays readable, because that is why the lane was asked to move
        newer = [o for o in sessions if o['lane'] == s['lane'] and o['born'] >= s['last'] and o is not s]
        if newer and board.is_lane(s['lane']):
            s['flags'].append('remplacée par ' + max(newer, key=lambda o: o['born'])['session'])
    sessions.sort(key=lambda s: (-s['condensations'], s['lane'], s['session']))
    newest = db.execute('SELECT MAX(t) FROM req WHERE t<=?', (until,)).fetchone()[0]
    silent = db.execute('SELECT machine, MAX(t) FROM req WHERE machine IS NOT NULL AND t<=? GROUP BY machine '
                        'HAVING MAX(t)<? ORDER BY 2 DESC', (until, since)).fetchall()
    read_days = {day for day, in db.execute('SELECT day FROM ledger')}
    first = dt.datetime.fromtimestamp(since, UTC).date()
    window_days = [(first + dt.timedelta(days=i)).isoformat() for i in range((now.date() - first).days + 1)]
    # #2103 -- the lines whose input was never measured: they weigh 0 (the context is 0, the
    # dollars are 0) and they are counted apart, by status. A cancelled line is the usual case.
    unknown = {status: n for status, n in db.execute(
        'SELECT status, COUNT(*) FROM req WHERE t>=? AND t<=? AND unknown=1 GROUP BY 1', (since, until)).fetchall()}
    return {'schema': 'lane-saturation/2', 'generated': until, 'hours': hours, 'newest': newest, 'sessions': sessions,
            'spend': spend(db, since, until, cache, seats),
            'silent_machines': [[m, t] for m, t in silent], 'missing_days': [d for d in window_days if d not in read_days],
            'malformed': db.execute('SELECT COALESCE(SUM(malformed),0) FROM ledger').fetchone()[0],
            'size_unknown': {'total': sum(unknown.values()), 'by_status': unknown}}


def clock(t, day=False):
    return dt.datetime.fromtimestamp(t, UTC).strftime('%d/%m %H:%MZ' if day else '%H:%MZ')


def thousands(value):
    return '—' if value is None else str(round(value / 1000))


def money(value):
    return '%.2f' % value if value else '—'


def table_of(head, rows):
    width = [max(len(r[i]) for r in [head] + rows) for i in range(len(head))]
    return ['| ' + ' | '.join(c.ljust(w) for c, w in zip(cells, width)) + ' |'
            for cells in [head, ['-' * w for w in width]] + rows]


def render_spend(data, lane=None, top=10):
    """The dollars of the window. One lane is shown with its share of the fleet, not of itself."""
    total = sum(c['usd'] for c in data['spend'])
    lines = ['## DeepSeek payé dans la fenêtre : %.2f $' % total, '']
    chosen = of_lane(data['spend'], lane or '', 'who')
    if chosen:
        lines += table_of(['qui', '$', 'part', 'dont sous-agents', 'requêtes'],
                          [[c['who'], '%.2f' % c['usd'], '%d %%' % round(100 * c['usd'] / total),
                            money(c['usd_subagents']), str(c['requests'])] for c in chosen[:top]]) + ['']
        if chosen[top:]:
            lines.append('Les %d autres : %.2f $.' % (len(chosen[top:]), sum(c['usd'] for c in chosen[top:])))
    lines.append('Prix catalogue vérifié sur la page du fournisseur le %s, moitié prix hors pointe. '
                 'Les appels qui ne passent pas par le hub n’y sont pas.' % DEEPSEEK_CHECKED)
    return lines


def of_lane(items, lane, key='lane'):
    return [i for i in items if lane.lower() in i[key].lower()]


def render(data, minimum=2, lane=None):
    now = data['generated']
    lines = ['# Condensations par session — %s, fenêtre %g h' % (clock(now, True), data['hours']), '']
    if data['newest'] is None:
        lines += ['**Aucune donnée dans le registre du hub : rien n’a été mesuré.**', '']
    elif now - data['newest'] > STALE_S:
        lines += ['**Dernière requête du registre : %s. Ce qui suit n’est pas à jour.**' % clock(data['newest'], True), '']
    if data['missing_days']:
        lines += ['**Registre absent pour : %s. La fenêtre est incomplète.**' % ', '.join(data['missing_days']), '']
    chosen = (of_lane(data['sessions'], lane) if lane
              else [s for s in data['sessions'] if s['condensations'] >= minimum])
    head = ['lane', 'session', 'née', 'cond.', 'total', '/h active', 'plancher k', 'req. par résumé', 'gain', 'contexte k', 'qui paie',
            'DeepSeek $', 'dernière', 'lecture']
    table = [[s['lane'], s['session'], clock(s['born'], True), str(s['condensations']), str(s['condensations_total']),
              '—' if s['rate_h'] is None else '%g' % s['rate_h'],
              thousands(s['floor_birth']) + ' → ' + thousands(s['floor_now']),
              '—' if s['work'] is None else '%d' % s['work'], '—' if s['gain'] is None else '×%.2f' % s['gain'],
              thousands(s['context']),
              ', '.join('%s %d %%' % (p, n) for p, n in s['payers']), money(s['usd']), clock(s['last']),
              ', '.join(s['flags'])] for s in chosen]
    lines += table_of(head, table) + ['']
    if lane:
        for s in chosen:
            steps = ', '.join('%s %s → %s k' % (clock(t), thousands(before), thousands(after)) for t, before, after in s['timeline'])
            lines.append('%s `%s` : %s.' % (s['lane'], s['session'], steps or 'aucune condensation'))
        if not chosen:
            lines.append('Aucune session de « %s » dans la fenêtre : le registre ne dit pas pourquoi.' % lane)
    else:
        lines.append('Autres sessions actives, sous %d condensations : %d.' % (minimum, len(data['sessions']) - len(chosen)))
        if data['silent_machines']:
            lines.append('Sans requête au hub dans la fenêtre (arrêtée, autonome ou au repos, le registre ne le dit pas) : '
                         + ', '.join('%s depuis %s' % (m, clock(t, True)) for m, t in data['silent_machines']) + '.')
    if data['malformed']:
        lines.append('Lignes illisibles dans le registre : %d.' % data['malformed'])
    # #2103 -- the lines whose input was never measured are counted apart, and said so.
    unknown = data.get('size_unknown') or {'total': 0, 'by_status': {}}
    if unknown['total']:
        cancelled = unknown['by_status'].get('client_cancel', 0)
        by_status = ', '.join('%s=%d' % (s or '(sans statut)', n)
                              for s, n in sorted(unknown['by_status'].items()))
        lines.append('Annulées, taille inconnue : %d (sur %d lignes sans taille d\'entrée mesurée : %s). '
                     'Elles pèsent 0 et sont comptées à part.' % (cancelled, unknown['total'], by_status))
    lines.append('Plancher = contexte qui reste après une condensation, à la naissance puis dans la fenêtre. '
                 'Req. par résumé = requêtes de travail entre deux condensations. Gain = ce qu’une session neuve '
                 'obtiendrait de plus entre deux condensations (×1 : rien).')
    lines.append('« boucle » : au moins %d fois de suite moins de %d requêtes entre deux condensations, à arrêter. '
                 '« session pleine » : une passation aide. « grosses lectures » : sous-agents et sorties dans des fichiers. '
                 '« plancher lourd » : moins d’outils et d’instructions. Une passation ne change rien aux deux derniers. '
                 '« remplacée » : la lane continue dans une session plus récente.' % (board.LOOP_RUN, board.SHORT_WORK))
    lines += [''] + render_spend(data, lane)
    return '\n'.join(lines) + '\n'


def alerts(data, hour, known=()):
    """One line per seat that loops now, and per consumer that burned DeepSeek over the last hour (`hour`)."""
    out = []
    for s in data['sessions']:
        if s['session'] in known or s['lane'] in known or data['generated'] - s['last'] > 3600:
            continue
        if any(f.startswith('remplacée') for f in s['flags']):
            continue
        if s['loop'] and data['generated'] - s['loop']['last'] <= 3600:
            causes = [f for f in s['flags'] if f != 'boucle']
            out.append('BOUCLE %s `%s` : %d fois de suite moins de %d requêtes entre deux condensations, jusqu’à %s, '
                       'plancher %s → %s k, gain d’une session neuve ×%.2f, cause : %s.' % (
                           s['lane'], s['session'], s['loop']['intervals'], board.SHORT_WORK, clock(s['loop']['last']),
                           thousands(s['floor_birth']), thousands(s['floor_now']), s['gain'],
                           ', '.join(causes) or '—'))
    return out + ['DÉPENSE %s : %.2f $ de DeepSeek en une heure, %d requêtes, sessions %s.' % (
        c['who'], c['usd'], c['requests'], ', '.join(c['sessions']) or '—') for c in hour if c['usd'] >= BURN_USD_H]


def context():
    """The session map of the lane board and the declared seats, read again at each call."""
    return (load(board.HOME / 'lane-board/session-map.json'),
            load(board.HOME / 'cron-declared.json').get('seats') or {})


def watch(db, ledger, hours, known, every=300, clock_now=lambda: dt.datetime.now(UTC), sleep=time.sleep):
    """0 with the alerts as soon as there is one, 3 when `hours` have passed without any, 1 when nothing was read."""
    end = clock_now() + dt.timedelta(hours=hours)
    newest = None
    while True:
        now = clock_now()
        until = now.timestamp()
        found = []
        try:
            catch_up(db, ledger, now)
            data = build(db, now, 3, *context())
            newest = data['newest']
            found = alerts(data, spend(db, until - 3600, until, *context(), known), known)
        except (sqlite3.Error, OSError) as error:
            # one failed reading is not an answer: say it and read again
            print('%s lecture manquée : %s' % (clock(until), type(error).__name__), flush=True)
        if found:
            print('\n'.join([clock(until, True)] + found), flush=True)
            return 0
        if now >= end:
            if newest is None:
                print('%s aucune requête lue en %g h : rien n’a été mesuré.' % (clock(until, True), hours), flush=True)
                return 1
            print('%s rien de nouveau en %g h, dernière requête lue : %s.' % (
                clock(until, True), hours, clock(newest, True)), flush=True)
            return 3
        sleep(every)


def load(path):
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def publish(out, text, data):
    for name, content in (('current.md', text), ('current.json', json.dumps(data, ensure_ascii=False))):
        for attempt in range(4):
            try:
                board.atomic(out / name, content)
                break
            except PermissionError:
                # a reader holds the file open on Windows
                if attempt == 3:
                    raise
                time.sleep(.5)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--hours', type=float, default=3)
    p.add_argument('--min', type=int, default=2, help='condensations in the window needed to appear')
    p.add_argument('--lane', help='only the lanes whose machine:workspace contains this text, with each condensation')
    p.add_argument('--json', action='store_true')
    p.add_argument('--watch', type=float, metavar='HOURS',
                   help='stay up to HOURS; exit 0 on the first new loop or burn, 3 when there was none')
    p.add_argument('--known', default='', help='sessions, lanes or keys already dealt with, comma separated (--watch)')
    p.add_argument('--ledger', type=Path, default=board.LEDGER)
    p.add_argument('--out-dir', type=Path, default=OUT)
    args = p.parse_args(argv)
    if not 0 < args.hours <= 24 * (KEEP_DAYS - 1):
        p.error('--hours must be between 0 and %d' % (24 * (KEEP_DAYS - 1)))
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    now = dt.datetime.now(UTC)
    with contextlib.closing(open_store(args.out_dir / 'store.sqlite')) as db:
        if args.watch is not None:
            return watch(db, args.ledger, args.watch, {k.strip() for k in args.known.split(',')} - {''})
        catch_up(db, args.ledger, now)
        cache, seats = context()
        data = build(db, now, args.hours, cache, seats)
        # the published file always covers three hours, whatever this run was asked for
        reference = data if args.hours == 3 else build(db, now, 3, cache, seats)
    publish(args.out_dir, render(reference), reference)
    if args.json:
        if args.lane:
            data['sessions'] = of_lane(data['sessions'], args.lane)
            data['spend'] = of_lane(data['spend'], args.lane, 'who')
        print(json.dumps(data, ensure_ascii=False))
    else:
        print(render(data, args.min, args.lane), end='')
    return 0


if __name__ == '__main__':
    sys.exit(main())
