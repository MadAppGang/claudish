import contextlib
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('lane_saturation', Path(__file__).resolve().parents[1] / 'lane-saturation.py')
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)

NOW = dt.datetime(2026, 12, 22, 12, tzinfo=dt.timezone.utc)
DAY = '2026-12-22'


def line(minutes_ago, ctx, session='aaaaaaaa', machine='m1', **kw):
    """One ledger line, `minutes_ago` before NOW; the context is split over the three input counters."""
    row = {'v': 'usage-ledger/1', 'ts_req': (NOW - dt.timedelta(minutes=minutes_ago)).isoformat().replace('+00:00', 'Z'),
           'final': True, 'machine': machine, 'session8': session, 'role': 'sonnet', 'subagent': False,
           'provider': 'glm-coding', 'model_served': 'glm-5.4', 'in': 1000, 'cache_read': ctx - 1500, 'cache_create': 500,
           'out': 10, 'workspace': None, 'cwd_tail': 'CoursIA'}
    row.update(kw)
    return json.dumps(row)


def condensing(n, floor=80000, start=170, step=10, **kw):
    """n drops from 200k to `floor`, one every `step` minutes, two requests between each."""
    out = []
    for i in range(n):
        out += [line(start - i * step, 200000, **kw), line(start - i * step - 1, floor, **kw)]
    return out


def working(works, floor=80000, start=170, trigger=200000, **kw):
    """A session of len(works)+1 condensations, with works[i] requests between the condensations i and i+1,
    six seconds apart."""
    out, at = [line(start, trigger, **kw)], start
    for n in list(works) + [1]:
        for i in range(n):
            at -= .1
            out.append(line(at, trigger if i and i == n - 1 else floor, **kw))
    return out


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.ledger = self.dir / 'ledger'
        self.ledger.mkdir()
        self.db = s.open_store(self.dir / 'out/store.sqlite')
        self.addCleanup(self.db.close)

    def write(self, lines, day=DAY, end='\n'):
        (self.ledger / ('usage-%s.ndjson' % day)).write_bytes(('\n'.join(lines) + end).encode())

    def read(self, lines, hours=3, cache=None, seats=None):
        self.write(lines)
        s.catch_up(self.db, self.ledger, NOW)
        return s.build(self.db, NOW, hours, cache or {}, seats or {})

    def only(self, lines, **kw):
        sessions = self.read(lines, **kw)['sessions']
        self.assertEqual(len(sessions), 1)
        return sessions[0]


class CatchUp(Base):
    def state(self, db):
        return (db.execute('SELECT * FROM req ORDER BY t, session').fetchall(),
                db.execute('SELECT * FROM ledger ORDER BY day').fetchall())

    def test_any_cut_gives_the_state_of_a_single_pass(self):
        lines = condensing(2) + ['not json'] + condensing(1, start=60, session='bbbbbbbb')
        whole = ('\n'.join(lines) + '\n').encode()
        path = self.ledger / ('usage-%s.ndjson' % DAY)
        path.write_bytes(whole)
        s.catch_up(self.db, self.ledger, NOW)
        expected = self.state(self.db)
        self.assertEqual(len(expected[0]), 6)
        self.assertEqual(expected[1], [(DAY, len(whole), 1)])
        first = len(lines[0]) + 1
        # inside the first line, on its end, just after it, inside a later line, before the last newline
        for cut in (5, first - 1, first, first + 7, len(whole) - 1):
            with contextlib.closing(s.open_store(self.dir / ('cut%d.sqlite' % cut))) as db:
                path.write_bytes(whole[:cut])
                s.catch_up(db, self.ledger, NOW)
                path.write_bytes(whole)
                s.catch_up(db, self.ledger, NOW)
                self.assertEqual(self.state(db), expected, 'cut at %d' % cut)

    def test_a_pass_reads_only_what_was_added(self):
        self.write(condensing(1))
        s.catch_up(self.db, self.ledger, NOW)
        self.write(condensing(1) + condensing(1, start=60))
        with mock.patch.object(s, 'parse', side_effect=s.parse) as parse:
            s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(parse.call_count, 2)

    def test_a_shorter_file_is_read_again_from_the_start(self):
        self.write(condensing(3))
        s.catch_up(self.db, self.ledger, NOW)
        self.write(condensing(1))
        s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM req').fetchone()[0], 2)

    def test_a_failure_leaves_neither_rows_nor_offset(self):
        # the rows are in, the offset is refused: keeping the rows would count them twice on the next pass
        self.write(condensing(1))
        self.db.execute("CREATE TRIGGER stop BEFORE INSERT ON ledger BEGIN SELECT RAISE(ABORT, 'killed'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(self.state(self.db), ([], []))
        self.db.execute('DROP TRIGGER stop')
        s.catch_up(self.db, self.ledger, NOW)
        self.assertEqual(len(self.state(self.db)[0]), 2)

    def test_old_days_leave_the_store(self):
        self.write(condensing(1))
        s.catch_up(self.db, self.ledger, NOW)
        s.catch_up(self.db, self.ledger, NOW + dt.timedelta(days=s.KEEP_DAYS + 1))
        self.assertEqual(self.state(self.db), ([], []))

    def test_a_store_of_another_version_is_read_again(self):
        path = self.dir / 'old.sqlite'
        with contextlib.closing(sqlite3.connect(path)) as old:
            old.executescript("CREATE TABLE req(day TEXT, t REAL); CREATE INDEX req_time ON req(t);"
                              "CREATE TABLE ledger(day TEXT PRIMARY KEY, offset INT, malformed INT);"
                              "INSERT INTO ledger VALUES('%s', 999999, 7);" % DAY)
        self.write(condensing(2))
        s.catch_up(self.db, self.ledger, NOW)
        with contextlib.closing(s.open_store(path)) as db:
            s.catch_up(db, self.ledger, NOW)
            self.assertEqual(self.state(db), self.state(self.db))
        # and a store of this version is kept: the file is gone, the rows are not
        (self.ledger / ('usage-%s.ndjson' % DAY)).unlink()
        with contextlib.closing(s.open_store(path)) as db:
            self.assertEqual(len(self.state(db)[0]), 4)

    def test_two_runs_that_find_an_old_store_at_once_drop_it_once(self):
        path, real = self.dir / 'old.sqlite', s.transaction
        self.write(condensing(2))

        @contextlib.contextmanager
        def second(db):
            # the other run replaces and fills the store between our check and our lock
            with mock.patch.object(s, 'transaction', real), contextlib.closing(s.open_store(path)) as first:
                s.catch_up(first, self.ledger, NOW)
            with real(db):
                yield
        with mock.patch.object(s, 'transaction', second):
            db = s.open_store(path)
        with contextlib.closing(db):
            self.assertEqual(len(self.state(db)[0]), 4)

    def test_an_attempt_that_is_not_final_is_not_a_request(self):
        lines = [line(20, 200000), line(19, 200000, final=False), line(18, 80000)]
        self.read(lines)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM req').fetchone()[0], 2)
        self.assertEqual(self.db.execute('SELECT malformed FROM ledger').fetchone()[0], 0)


class Reading(Base):
    def test_the_rule_is_the_one_of_the_lane_board(self):
        self.assertIs(s.board.condensations, s.board.saturation.__globals__['condensations'])
        with mock.patch.object(s.board, 'condensations', return_value=None) as rule:
            self.assertEqual(self.read(condensing(2))['sessions'], [])
        rule.assert_called_once()

    def test_same_role_side_bursts_do_not_create_a_loop(self):
        contexts = [176000, 21000, 178000, 22000, 7000, 24000, 180000,
                    23000, 7000, 24000, 181000, 22000, 25000, 182000]
        lines = [line(60-i, c, role='haiku', provider='openai-codex') for i, c in enumerate(contexts)]
        self.write(lines)
        s.catch_up(self.db, self.ledger, NOW)
        result, _ = s.read_session(self.db, 'm1', 'aaaaaaaa', (NOW-dt.timedelta(hours=3)).timestamp(), NOW.timestamp())
        self.assertEqual((result['condensations'], result['context'], result['loop']), (0, 182000, None))

    def test_a_change_of_provider_is_told_from_a_condensation(self):
        kimi = {'provider': 'kimi-coding', 'model_served': 'k3.1-pro'}
        one = self.only([line(60, 200000), line(50, 150000, **kimi), line(40, 202000), line(30, 152000, **kimi), line(20, 204000)])
        self.assertEqual((one['condensations'], one['timeline']), (0, []))

    def test_counts_floors_rate_and_payers(self):
        one = self.only(condensing(4, floor=80000) + condensing(3, floor=120000, start=60, provider='deepseek',
                                                                model_served='deepseek-flash'))
        self.assertEqual((one['condensations'], one['condensations_total']), (7, 7))
        self.assertEqual((one['floor_birth'], one['floor_now']), (80000, 80000))
        self.assertEqual(one['context'], 120000)
        self.assertEqual(one['payers'], [['glm-coding', 57], ['deepseek', 43]])
        # 6 requests x (1000 uncached + 500 cache writes + 10 output)
        self.assertEqual(one['payg_tokens'], 6 * 1510)
        self.assertEqual([round(x) for x in one['timeline'][0][1:]], [200000, 80000])

    def test_only_the_window_counts_but_the_birth_floor_is_kept(self):
        early = condensing(4, floor=70000, start=600)
        one = self.only(early + condensing(3, floor=100000, start=100))
        self.assertEqual((one['condensations'], one['condensations_total']), (3, 7))
        self.assertEqual((one['floor_birth'], one['floor_now']), (70000, 100000))
        # 130 k of work at birth, 100 k now
        self.assertEqual((one['trigger'], one['gain']), (200000, 1.3))
        self.assertIn('session pleine', one['flags'])

    def test_the_birth_floor_is_the_middle_of_the_first_three(self):
        # a session opened by one low condensation has not climbed: 100 k is its floor from the second on
        early = [line(m, c) for m, c in ((700, 200000), (690, 70000), (680, 200000), (670, 100000), (660, 200000), (650, 110000))]
        one = self.only(early + condensing(3, floor=100000, start=100))
        self.assertEqual((one['floor_birth'], one['floor_now'], one['gain']), (100000, 100000, 1))
        self.assertNotIn('session pleine', one['flags'])

    def test_a_later_request_is_not_in_the_window(self):
        one = self.only(condensing(2) + condensing(2, start=-10))
        self.assertEqual((one['condensations'], one['condensations_total']), (2, 2))

    def test_idle_time_is_not_active_time(self):
        lines = [line(170 - i, 200000 if i % 2 else 80000) for i in range(31)] + [line(5, 90000)]
        one = self.only(lines)
        # thirty minutes of work, then one gap counted ten minutes and not two hours
        self.assertAlmostEqual(one['active_h'], 40 / 60, places=2)
        self.assertEqual(one['rate_h'], round(one['condensations'] / (40 / 60), 1))

    def test_no_rate_on_a_few_minutes(self):
        self.assertIsNone(self.only(condensing(2, step=2))['rate_h'])

    def test_a_subagent_does_not_condense_but_its_payg_counts(self):
        sub = condensing(3, start=100, subagent=True, provider='deepseek', model_served='deepseek-flash')
        one = self.only([line(170, 90000), line(20, 95000)] + sub)
        self.assertEqual(one['condensations'], 0)
        self.assertEqual(one['payers'], [['glm-coding', 100]])
        self.assertEqual(one['payg_tokens'], 6 * 1510)

    def test_flags(self):
        base = {'condensations': 3, 'condensations_total': 6, 'floor_birth': 75000, 'trigger': 200000, 'gain': 1.25,
                'per_request': 4999, 'loop': None}
        self.assertEqual(s.flags(base), ['session pleine'])
        for change in ({'condensations': 2}, {'condensations_total': 5}, {'gain': 1.24}):
            self.assertEqual(s.flags({**base, **change}), [], change)
        calm = {**base, 'gain': 1}
        self.assertEqual(s.flags({**calm, 'per_request': 5000}), ['grosses lectures'])
        self.assertEqual(s.flags({**calm, 'per_request': None}), [])
        self.assertEqual(s.flags({**calm, 'floor_birth': 80000}), ['plancher lourd'])
        self.assertEqual(s.flags({**calm, 'floor_birth': 79999}), [])
        # a loop is said whatever the count, and the causes follow it
        self.assertEqual(s.flags({**calm, 'condensations': 2, 'loop': {'intervals': 3}}), ['boucle'])
        self.assertEqual(s.flags({**base, 'loop': {'intervals': 3}}), ['boucle', 'session pleine'])

    def test_the_work_between_two_condensations(self):
        one = self.only(working([12, 40, 30]))
        self.assertEqual((one['condensations'], one['work'], one['loop']), (4, 30, None))
        self.assertEqual(one['per_request'], round(120000 / 30))
        # the intervals that end in the window, and only them
        early = self.only(working([5, 5], start=600) + working([20, 20, 20], start=100))
        self.assertEqual((early['condensations'], early['work']), (4, 20))
        # one condensation ends no interval: nothing is measured, and nothing is read as zero
        single = self.only(working([]))
        self.assertEqual((single['condensations'], single['work'], single['per_request'], single['loop']), (1, None, None, None))

    def test_a_subagent_is_not_the_work_of_the_session(self):
        busy = [line(169 - i * .05, 60000, subagent=True) for i in range(60)]
        self.assertEqual(self.only(working([9, 9, 9]) + busy)['loop']['intervals'], 3)

    def test_many_condensations_are_not_a_loop(self):
        # eleven condensations in less than an hour, each after real work: a lane that works
        one = self.only(working([30] * 10, start=59))
        self.assertEqual((one['condensations'], one['loop']), (11, None))
        self.assertGreater(one['rate_h'], 10)
        self.assertNotIn('boucle', one['flags'])

    def test_a_loop_is_three_short_intervals_in_a_row(self):
        for works, intervals in (([9, 9, 9], 3), ([9, 9, 10], None), ([9, 9, 10, 9, 9], None), ([30, 9, 9, 9, 9, 30], 4),
                                 ([9, 9, 9, 30, 9, 9, 9, 9], 4)):
            loop = self.only(working(works))['loop']
            self.db.execute('DELETE FROM req')
            self.db.execute('DELETE FROM ledger')
            self.assertEqual(loop and loop['intervals'], intervals, works)

    def first_flags(self, other):
        old = condensing(3, floor=70000, start=900) + condensing(4, floor=110000, start=170)
        flags = {x['session']: x for x in self.read(old + other)['sessions']}['aaaaaaaa']['flags']
        # `condensing` leaves two requests between two condensations: its loop is another test's subject
        self.assertEqual(flags[0], 'boucle')
        return [f for f in flags[1:] if f != 'grosses lectures']

    def test_a_session_the_lane_has_left_is_marked_replaced(self):
        later = [line(60, 90000, session='bbbbbbbb'), line(5, 95000, session='bbbbbbbb')]
        self.assertEqual(self.first_flags(later), ['session pleine', 'remplacée par bbbbbbbb'])
        self.assertIn('session pleine, grosses lectures, remplacée par bbbbbbbb', s.render(s.build(self.db, NOW, 3, {}, {})))

    def test_a_later_session_of_another_lane_replaces_nothing(self):
        self.assertEqual(self.first_flags([line(5, 95000, session='dddddddd', cwd_tail='vllm')]), ['session pleine'])

    def test_sessions_without_a_lane_do_not_replace_each_other(self):
        # each basket gathers sessions of several lanes: the newest one says nothing about the others
        lines = []
        baskets = ({'cwd_tail': None}, {'cwd_tail': '.tmp'}, {'machine': None, 'cwd_tail': 'docs'})
        for i, change in enumerate(baskets):
            old, new = ({**change, 'session': name + str(i)} for name in ('older00', 'newer00'))
            lines += condensing(3, floor=70000, start=900, **old) + condensing(4, floor=110000, start=170, **old)
            lines += [line(m, 90000, **new) for m in (60, 5)]
        data = {x['session']: x for x in self.read(lines)['sessions']}
        for i, lane in enumerate(('m1:(non attribué)', 'm1:(workspace illisible: .tmp)', '(machine absente):docs')):
            self.assertEqual([data[name + str(i)]['lane'] for name in ('older00', 'newer00')], [lane, lane])
            self.assertIn('session pleine', data['older00%d' % i]['flags'], lane)
            self.assertFalse([f for f in data['older00%d' % i]['flags'] if f.startswith('remplacée')], lane)

    def test_a_session_that_runs_beside_the_first_replaces_nothing(self):
        beside = [line(150, 90000, session='cccccccc'), line(5, 95000, session='cccccccc')]
        self.assertEqual(self.first_flags(beside), ['session pleine'])


PAID = {'provider': 'deepseek', 'model_served': 'deepseek-flash'}


def cancelled(minutes_ago, session='aaaaaaaa', machine='m1', **kw):
    """A line cancelled before the provider's usage frame: the input counters
    are null (#2103) -- the usage never came from the provider, so the size of
    that attempt was never measured."""
    row = {'v': 'usage-ledger/1',
           'ts_req': (NOW - dt.timedelta(minutes=minutes_ago)).isoformat().replace('+00:00', 'Z'),
           'final': True, 'machine': machine, 'session8': session, 'role': 'sonnet', 'subagent': False,
           'provider': 'deepseek', 'model_served': 'deepseek-flash',
           'in': None, 'cache_read': None, 'cache_create': None, 'out': 1,
           'workspace': None, 'cwd_tail': 'CoursIA', 'status': 'client_cancel'}
    row.update(kw)
    return json.dumps(row)


class SizeUnknown(Base):
    """#2103 -- a line whose usage never came from the provider states a null
    input: it weighs 0 (it is not priced, not counted as a context) and it is
    counted apart, so a reader sees "cancelled, size unknown"."""

    def test_a_cancelled_line_without_a_measured_input_weighs_zero(self):
        self.read([line(20, 200000, **PAID), cancelled(19)], seats={'m1:CoursIA': {}})
        rows = self.db.execute('SELECT ctx, usd, status, unknown FROM req ORDER BY t').fetchall()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][0], 0, 'the context of an unmeasured line is 0')
        self.assertEqual((rows[1][2], rows[1][3]), ('client_cancel', 1), rows)
        t = s.board.timestamp((NOW - dt.timedelta(minutes=19)).isoformat().replace('+00:00', 'Z'))
        # what was streamed is paid (one output token); the input weighs 0
        self.assertAlmostEqual(rows[1][1], s.dollars({'provider': 'deepseek', 'in': 0, 'cache_read': 0,
                                                       'cache_create': 0, 'out': 1}, t))
        # the seed it does not carry would have cost more: a seed is never priced
        self.assertGreater(s.dollars({'provider': 'deepseek', 'in': 1000, 'cache_read': 0,
                                      'cache_create': 0, 'out': 1}, t), rows[1][1])

    def test_a_measured_line_is_not_counted_apart(self):
        data = self.read([line(20, 200000, **PAID), cancelled(19)], seats={'m1:CoursIA': {}})
        self.assertEqual(data['size_unknown'], {'total': 1, 'by_status': {'client_cancel': 1}})
        self.assertEqual(self.db.execute('SELECT unknown FROM req ORDER BY t').fetchall(), [(0,), (1,)])

    def test_the_lines_without_a_measured_input_are_printed_apart(self):
        data = self.read([line(20, 200000, **PAID), cancelled(19), cancelled(18, session='bbbbbbbb')],
                         seats={'m1:CoursIA': {}})
        self.assertEqual(data['size_unknown'], {'total': 2, 'by_status': {'client_cancel': 2}})
        text = s.render(data)
        self.assertIn('Annulées, taille inconnue : 2', text)
        self.assertIn('Elles pèsent 0 et sont comptées à part.', text)


class Spend(Base):
    def test_the_price_of_a_request_at_the_bounds_of_the_peak_hours(self):
        row = {'provider': 'deepseek', 'in': 1000000, 'cache_create': 1000000, 'cache_read': 10000000, 'out': 100000}
        peak = .30 + .30 + .06 + .12
        for day, clock, price in (
                (22, '00:59', peak / 2), (22, '01:00', peak), (22, '03:59', peak), (22, '04:00', peak / 2),
                (22, '05:59', peak / 2), (22, '06:00', peak), (22, '09:59', peak), (22, '10:00', peak / 2),
                (25, '07:00', peak), (26, '07:00', peak / 2), (27, '07:00', peak / 2), (28, '07:00', peak)):
            t = s.board.timestamp('2026-12-%dT%s:00Z' % (day, clock))
            self.assertAlmostEqual(s.dollars(row, t), price, msg='%d %s' % (day, clock))
        # a DeepSeek model that another plan serves is not billed by DeepSeek
        self.assertEqual(s.dollars({**row, 'provider': 'qwen-token-plan', 'model_served': 'deepseek-v4.1-flash'}, t), 0)

    def test_a_consumer_that_never_condenses_is_listed(self):
        # NOW is 12:00Z, off-peak: 1500 fresh, 10 out, 48500 cached
        one = .5 * (1500 * .30 + 10 * 1.20 + 48500 * .006) / 1e6
        lines = [line(m, 50000, **PAID) for m in (20, 10)] + [line(5, 50000, subagent=True, **PAID), line(4, 50000)]
        lines += [line(m, 50000, session='bbbbbbbb', machine='m2', inbound_key='bot', **PAID) for m in range(1, 6)]
        lines += [line(3, 50000, session=None, cwd_tail=None, **PAID)]
        data = self.read(lines, seats={'m1:CoursIA': {}})
        self.assertEqual([(c['who'], c['requests'], c['sessions']) for c in data['spend']],
                         [('clé bot', 5, ['bbbbbbbb']), ('m1:CoursIA', 3, ['aaaaaaaa']), ('m1:(sans session)', 1, [])])
        for c, n, sub in zip(data['spend'], (5, 3, 1), (0, 1, 0)):
            self.assertAlmostEqual(c['usd'], n * one)
            self.assertAlmostEqual(c['usd_subagents'], sub * one)
        self.assertAlmostEqual(data['sessions'][0]['usd'], 3 * one)

    def test_only_the_window_is_paid(self):
        data = self.read([line(181, 50000, **PAID), line(179, 50000, **PAID), line(-1, 50000, **PAID)])
        self.assertEqual([c['requests'] for c in data['spend']], [1])

    def test_a_session_is_named_by_the_folders_of_its_whole_life(self):
        # the seat was worked in before the window; what was paid in the window came from a worktree
        lines = [line(300 + m, 50000) for m in range(5)] + [line(9, 50000, cwd_tail='wt-1', **PAID)]
        self.assertEqual([c['who'] for c in self.read(lines, seats={'m1:CoursIA': {}})['spend']], ['m1:CoursIA'])

    def test_the_rendering_gives_the_total_the_shares_and_the_rest(self):
        big = {'in': 10000000, 'cache_create': 0, 'cache_read': 0, 'out': 0, **PAID}
        lines = [line(5, 1500, session='s%07d' % i, cwd_tail='lane%d' % i, **{**big, 'in': 10000000 * (i + 1)})
                 for i in range(12)]
        data = self.read(lines)
        text = s.render(data)
        self.assertIn('## DeepSeek payé dans la fenêtre : 117.00 $', text)
        self.assertRegex(text, r'\| m1:lane11 +\| 18\.00 \| 15 % +\| — +\| 1 +\|')
        self.assertIn('Les 2 autres : 4.50 $.', text)
        self.assertIn(s.DEEPSEEK_CHECKED, text)
        alone = s.render(data, lane='lane11')
        self.assertIn(' : 117.00 $', alone)
        self.assertIn('| 15 %', alone)
        self.assertNotIn('lane10', alone)
        self.assertNotIn('autres :', alone)

    def test_nothing_paid_is_said(self):
        self.assertIn('fenêtre : 0.00 $', s.render(self.read(condensing(2))))


class Watch(Base):
    def alerts(self, lines, known=()):
        # each call is a ledger of its own: a file rewritten to nearly the same length is not read again
        self.db.execute('DELETE FROM req')
        self.db.execute('DELETE FROM ledger')
        data = self.read(lines)
        return s.alerts(data, s.spend(self.db, NOW.timestamp() - 3600, NOW.timestamp(), {}, {}, known), known)

    def test_who_is_told_of_a_loop(self):
        def looping(last=0, ended=0, known=(), flags=('boucle',), loop=True):
            one = {'session': 'aaaaaaaa', 'lane': 'm1:x', 'last': 10000 - last, 'flags': list(flags), 'condensations': 30,
                   'rate_h': 9, 'floor_birth': 80000, 'floor_now': 90000, 'gain': 1.1,
                   'loop': {'intervals': 3, 'last': 10000 - ended} if loop else None}
            said = s.alerts({'sessions': [one], 'generated': 10000, 'hours': 3}, [], known)
            self.assertTrue(all(x.endswith('cause : —.') for x in said))
            return len(said)
        # thirty condensations at nine per hour, and no loop: nothing to say
        self.assertEqual([looping(), looping(loop=False)], [1, 0])
        self.assertEqual([looping(last=3600), looping(last=3601)], [1, 0])
        self.assertEqual([looping(ended=3600), looping(ended=3601)], [1, 0])
        self.assertEqual(looping(flags=('boucle', 'remplacée par bbbbbbbb')), 0)
        self.assertEqual([looping(known={k}) for k in ('aaaaaaaa', 'm1:x', 'other')], [0, 0, 1])

    def test_a_loop_says_who_how_much_and_why(self):
        self.assertEqual(self.alerts(working([8, 7, 9], start=59, floor=90000)), [
            'BOUCLE m1:CoursIA `aaaaaaaa` : 3 fois de suite moins de 10 requêtes entre deux condensations, jusqu’à 11:03Z, '
            'plancher 90 → 90 k, gain d’une session neuve ×1.00, cause : grosses lectures, plancher lourd.'])

    def test_a_burn_is_the_last_hour_of_one_consumer(self):
        def paid(minutes, usd, **kw):
            return line(minutes, 1500, **{'in': round(usd / .15 * 1e6) + 1, 'cache_create': 0, 'cache_read': 0, 'out': 0, **PAID, **kw})
        self.assertEqual(self.alerts([paid(50, 1), paid(5, 1, subagent=True)]), [
            'DÉPENSE m1:CoursIA : 2.00 $ de DeepSeek en une heure, 2 requêtes, sessions aaaaaaaa.'])
        self.assertEqual(self.alerts([paid(61, 5), paid(5, 1.99)]), [])
        for kw, known in (({}, 'aaaaaaaa'), ({}, 'm1:CoursIA'), ({'inbound_key': 'bot'}, 'bot'),
                          ({'inbound_key': 'bot'}, 'clé bot')):
            self.assertEqual(self.alerts([paid(5, 3, **kw)], {known}), [], known)
        # a known session does not hide what another session of its lane pays
        self.assertEqual(self.alerts([paid(5, 3), paid(4, 2, session='bbbbbbbb')], {'aaaaaaaa'}), [
            'DÉPENSE m1:CoursIA : 2.00 $ de DeepSeek en une heure, 1 requêtes, sessions bbbbbbbb.'])

    def watch(self, hours, on_sleep=lambda n: None, known=()):
        """Runs the watch on a clock that only `sleep` moves; (code, printed, number of sleeps)."""
        now, naps, out = [NOW], [], io.StringIO()

        def sleep(seconds):
            naps.append(seconds)
            now[0] += dt.timedelta(seconds=seconds)
            on_sleep(len(naps))
        with mock.patch.object(s.board, 'HOME', self.dir / 'home'), contextlib.redirect_stdout(out):
            code = s.watch(self.db, self.ledger, hours, known, clock_now=lambda: now[0], sleep=sleep)
        return code, out.getvalue(), len(naps)

    def test_it_returns_on_a_loop_that_starts_while_it_waits(self):
        self.write([line(20, 90000)])

        def later(n):
            if n == 2:
                self.write([line(20, 90000)] + condensing(6, start=59, session='bbbbbbbb'))
        code, text, naps = self.watch(1, later)
        self.assertEqual((code, naps), (0, 2))
        self.assertIn('BOUCLE m1:CoursIA `bbbbbbbb`', text)
        self.assertEqual(self.watch(1, known={'bbbbbbbb'})[0], 3)

    def test_it_returns_on_a_burn(self):
        self.write([line(5, 20000000, **{'in': 20000000, 'cache_read': 0, **PAID})])
        code, text, naps = self.watch(1)
        self.assertEqual((code, naps), (0, 0))
        self.assertIn('DÉPENSE m1:CoursIA : 3.00 $', text)

    def test_the_deadline_says_what_was_read(self):
        self.write([line(20, 90000)])
        self.assertEqual(self.watch(.5), (3, '22/12 12:30Z rien de nouveau en 0.5 h, dernière requête lue : 22/12 11:40Z.\n', 6))

    def test_a_watch_that_read_nothing_does_not_say_that_all_is_calm(self):
        code, text, _ = self.watch(.5)
        self.assertEqual(code, 1)
        self.assertIn('rien n’a été mesuré', text)

    def test_one_failed_reading_is_said_and_read_again(self):
        self.write(condensing(6, start=59))
        real, calls = s.catch_up, []

        def flaky(*args):
            calls.append(1)
            if len(calls) == 1:
                raise sqlite3.OperationalError('database is locked')
            return real(*args)
        with mock.patch.object(s, 'catch_up', flaky):
            code, text, naps = self.watch(1)
        self.assertEqual((code, naps), (0, 1))
        self.assertIn('lecture manquée : OperationalError', text)


class Lanes(Base):
    def lane(self, folders, cache=None, seats=None, machine='m1', session='aaaaaaaa'):
        return s.lane_of(machine, session, folders, cache or {}, seats or {})

    def test_a_declared_folder_names_the_lane_with_its_declared_case(self):
        for folder in ('coursia', 'CoursIA'):
            self.assertEqual(self.lane([('docs', 1), (folder, 3)], seats={'m1:CoursIA': {}}), 'm1:CoursIA')

    def test_a_worktree_folder_does_not_beat_a_declared_one(self):
        self.assertEqual(self.lane([('wt-1', 50), ('coursia', 3)], seats={'m1:CoursIA': {}}), 'm1:CoursIA')

    def test_the_most_used_declared_folder_wins(self):
        seats = {'m1:CoursIA': {}, 'm1:claudish': {}}
        self.assertEqual(self.lane([('claudish', 1), ('coursia', 9)], seats=seats), 'm1:CoursIA')

    def test_a_seat_declared_on_another_machine_does_not_count(self):
        self.assertEqual(self.lane([('coursia', 3)], seats={'m2:CoursIA': {}}), 'm1:coursia')

    def test_the_session_map_serves_an_undeclared_folder(self):
        cache = {'m1:aaaaaaaa': {'workspace': 'vllm'}}
        self.assertEqual(self.lane([('src', 3)], cache=cache), 'm1:vllm')

    def test_without_map_or_seat_the_first_folder_is_shown(self):
        self.assertEqual(self.lane([('src', 1), ('docs', 9)]), 'm1:src')
        self.assertEqual(self.lane([('wt-9', 1)]), 'm1:wt-9 (worktree?)')
        self.assertEqual(self.lane([]), 'm1:(non attribué)')

    def test_a_session_fold_beats_everything(self):
        (machine, session), lane = next(iter(s.board.SESSION_FOLDS.items()))
        seats = {machine + ':other': {}}
        self.assertEqual(self.lane([('other', 9)], seats=seats, machine=machine, session=session), machine + ':' + lane)

    def test_the_folder_of_the_ledger_line_is_enough(self):
        self.assertEqual(self.only(condensing(2, cwd_tail='coursia'), seats={'m1:CoursIA': {}})['lane'], 'm1:CoursIA')


class Rendering(Base):
    def test_table_and_hidden_sessions(self):
        text = s.render(self.read(condensing(2) + condensing(1, session='bbbbbbbb')))
        self.assertIn('m1:CoursIA', text)
        self.assertIn('80 → 80', text)
        self.assertNotIn('bbbbbbbb', text)
        self.assertIn('sous 2 condensations : 1.', text)

    def test_one_lane_with_each_condensation(self):
        lines = condensing(1) + condensing(2, session='bbbbbbbb', machine='m2')
        data = self.read(lines)
        text = s.render(data, lane='M1:coursia')
        self.assertIn('`aaaaaaaa` : 09:11Z 200 → 80 k.', text)
        self.assertNotIn('bbbbbbbb', text)
        self.assertIn('Aucune session de « m9 »', s.render(data, lane='m9'))

    def test_a_silent_machine_is_named_with_its_last_request(self):
        text = s.render(self.read(condensing(1, start=600, machine='m2') + condensing(2)))
        self.assertIn('m2 depuis 22/12 02:01Z', text)
        self.assertNotIn('m1 depuis', text)

    def test_a_stale_or_empty_ledger_says_so(self):
        self.assertIn('rien n’a été mesuré', s.render(s.build(self.db, NOW, 3, {}, {})))
        self.assertIn('n’est pas à jour', s.render(self.read([line(11, 90000)])))
        self.assertNotIn('n’est pas à jour', s.render(self.read([line(11, 90000), line(9, 90000)])))

    def test_a_missing_day_of_the_window_is_named(self):
        self.assertEqual(self.read(condensing(2))['missing_days'], [])
        data = self.read(condensing(2), hours=13)
        self.assertEqual(data['missing_days'], ['2026-12-21'])
        self.assertIn('Registre absent pour : 2026-12-21', s.render(data))

    def test_unreadable_lines_are_counted(self):
        text = s.render(self.read(condensing(2) + ['{"final": true}', '[]']))
        self.assertIn('Lignes illisibles dans le registre : 2.', text)


class Command(Base):
    def run_main(self, *args):
        home = self.dir / 'home'
        out = io.StringIO()

        class Clock(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return NOW

        with mock.patch.object(s.board, 'HOME', home), mock.patch.object(s.dt, 'datetime', Clock), \
                contextlib.redirect_stdout(out):
            code = s.main(['--ledger', str(self.ledger), '--out-dir', str(self.dir / 'pub'), *args])
        self.assertEqual(code, 0)
        return out.getvalue()

    def test_the_published_file_covers_three_hours_whatever_was_asked(self):
        self.write(condensing(2, start=600) + condensing(2))
        printed = json.loads(self.run_main('--hours', '11', '--json'))
        published = json.loads((self.dir / 'pub/current.json').read_text(encoding='utf-8'))
        self.assertEqual((printed['hours'], printed['sessions'][0]['condensations']), (11, 4))
        self.assertEqual((published['hours'], published['sessions'][0]['condensations']), (3, 2))
        self.assertIn('fenêtre 3 h', (self.dir / 'pub/current.md').read_text(encoding='utf-8'))

    def test_json_follows_the_lane_filter_and_the_published_file_does_not(self):
        self.write(condensing(2, **PAID) + condensing(2, session='bbbbbbbb', machine='m2', **PAID))
        printed = json.loads(self.run_main('--lane', 'm2', '--json'))
        self.assertEqual((len(printed['sessions']), [c['who'] for c in printed['spend']]), (1, ['m2:CoursIA']))
        published = json.loads((self.dir / 'pub/current.json').read_text(encoding='utf-8'))
        self.assertEqual(len(published['sessions']), 2)

    def test_a_window_longer_than_the_store_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            s.main(['--hours', str(24 * s.KEEP_DAYS)])

    def test_a_reader_that_holds_the_file_is_waited_for(self):
        calls = []

        def atomic(path, text):
            calls.append(path.name)
            if len(calls) < 3:
                raise PermissionError
        with mock.patch.object(s.board, 'atomic', atomic), mock.patch.object(s.time, 'sleep'):
            s.publish(self.dir, 'text', {})
            self.assertEqual(calls, ['current.md'] * 3 + ['current.json'])
        with mock.patch.object(s.board, 'atomic', side_effect=PermissionError), mock.patch.object(s.time, 'sleep'):
            with self.assertRaises(PermissionError):
                s.publish(self.dir, 'text', {})

    def test_watch_takes_its_deadline_and_its_known_seats(self):
        with mock.patch.object(s, 'watch', return_value=3) as watch, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(s.main(['--watch', '2.5', '--known', 'aaaaaaaa, m1:x,', '--ledger', str(self.ledger),
                                     '--out-dir', str(self.dir / 'pub')]), 3)
        self.assertEqual(watch.call_args.args[1:], (self.ledger, 2.5, {'aaaaaaaa', 'm1:x'}))
        self.assertFalse((self.dir / 'pub/current.json').exists())

    def test_the_store_is_a_regular_database(self):
        self.write(condensing(2))
        self.run_main()
        with contextlib.closing(sqlite3.connect(self.dir / 'pub/store.sqlite')) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM req').fetchone()[0], 4)


if __name__ == '__main__':
    unittest.main()
