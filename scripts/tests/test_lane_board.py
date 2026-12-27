import datetime as dt
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('lane_board', Path(__file__).resolve().parents[1] / 'lane-board.py')
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)


class BoardTests(unittest.TestCase):
    def row(self, minute, ctx, **kw):
        return {'_time':dt.datetime(2026,12,15,tzinfo=dt.timezone.utc)+dt.timedelta(minutes=minute), 'in':ctx, 'role':'sonnet', **kw}

    def test_compaction_floor_and_interval(self):
        rows = [self.row(0,197000), self.row(1,87000), self.row(20,197000), self.row(21,87000), self.row(40,197000), self.row(41,1000)]
        s = b.saturation(rows)
        self.assertEqual(s['compactions'], 2)
        self.assertEqual(s['floor'], 87000)
        self.assertEqual(s['interval_min'], 20)

    def test_one_compaction_has_no_rate_or_interval(self):
        rows=[self.row(0,200000),self.row(1,80000)]
        s=b.saturation(rows)
        self.assertEqual(s['compactions'],1)
        self.assertIsNone(s['rate_h'])
        self.assertIsNone(s['interval_min'])
        board={'generated_utc':'now','sources':'test','flags':{},'lanes':{'m:w':{'last_minutes':1,'recent':{'saturation':s,'saturation_sessions':1}}}}
        md,ht=b.render(board)
        self.assertIn('intervalle —',md)
        self.assertNotIn('— min',md)
        self.assertNotIn('— min',ht)

    def test_thrash_is_little_work_between_condensations_not_their_rate(self):
        def session(works):
            contexts=[200000]
            for n in works+[1]:
                contexts+=[80000]*(n-1)+[200000] if n>1 else [80000]
            return b.saturation([self.row(i,c) for i,c in enumerate(contexts)])
        busy,loop,broken=session([12,12,12,12,12,12]),session([9,9,9]),session([9,9,12,9,9])
        self.assertEqual([(x['compactions'],x['thrash']) for x in (busy,loop,broken)],[(7,False),(4,True),(6,False)])
        self.assertGreater(busy['rate_h'],4)

    def test_a_request_dated_like_the_condensation_is_after_it(self):
        # two requests share the second of the first condensation: both are work done since it
        series=[(0,200000),(10,80000),(10,81000),(20,82000),(30,80000)]
        self.assertEqual(b.work_between(series,[(10,200000,80000),(30,200000,80000)]), [3])

    def test_a_condensation_with_a_high_floor_counts(self):
        # #1887: against the capture census of 22/12 10:08-13:07Z (236 condensations), a drop to 60 % found 217 and
        # missed them on the sessions whose floor is highest; 80 % finds 233.
        drops = lambda *contexts: len(b.condensations([self.row(i,c) for i,c in enumerate(contexts)])[2])
        self.assertEqual(drops(200000,160000), 1)
        self.assertEqual(drops(200000,160001), 0)
        self.assertEqual(drops(99999,20000), 0)
        self.assertEqual(drops(200000,4999), 0)

    def test_a_model_change_does_not_cut_the_thread(self):
        # #1887: the user switched b8e6d1bd from sonnet to opus; the most frequent role alone read 0 condensation
        rows=[self.row(i,90000) for i in range(5)]
        rows+=[self.row(10+i,c,role='opus') for i,c in enumerate((200000,90000,200000,90000))]
        self.assertEqual(len(b.condensations(rows)[2]), 2)

    def test_a_small_call_on_another_role_is_not_a_condensation(self):
        rows=[self.row(0,200000),self.row(1,20000,role='haiku'),self.row(2,201000)]
        self.assertEqual(b.condensations(rows)[2], [])

    def test_same_role_side_bursts_leave_only_main_thread_requests(self):
        contexts = [176000, 20767, 178000, 20755, 6975, 21864, 22962, 23800, 180000,
                    22914, 23371, 23083, 7128, 22927, 181000]
        rows = [self.row(i, c, role='haiku', provider='openai-codex') for i, c in enumerate(contexts)]
        _, series, drops = b.condensations(rows)
        self.assertEqual([c for _, c in series], [176000, 178000, 180000, 181000])
        self.assertEqual(drops, [])
        self.assertEqual(b.saturation(rows)['current'], 181000)

    def test_true_condensation_survives_side_bursts(self):
        contexts = [200000, 20000, 22000, 201000, 80000, 81000, 190000, 9000, 191000]
        rows = [self.row(i, c) for i, c in enumerate(contexts)]
        _, series, drops = b.condensations(rows)
        self.assertEqual([c for _, c in series], [200000, 201000, 80000, 81000, 190000, 191000])
        self.assertEqual([d[1:] for d in drops], [(201000, 80000)])

    def test_low_condensation_without_return_is_not_discarded(self):
        _, series, drops = b.condensations([self.row(i, c) for i, c in enumerate([200000, 20000, 22000, 25000])])
        self.assertEqual([c for _, c in series], [200000, 20000, 22000, 25000])
        self.assertEqual([d[1:] for d in drops], [(200000, 20000)])

    def test_a_low_condensation_that_grows_again_step_by_step_is_still_counted(self):
        # the thread climbs back, but not to where it was: that is work after a condensation, not a side request
        _, _, drops = b.condensations([self.row(i, c) for i, c in enumerate([200000, 20000, 60000, 110000, 150000])])
        self.assertEqual([d[1:] for d in drops], [(200000, 20000)])

    def test_a_side_burst_of_thirty_rows_is_dropped_and_one_more_is_kept(self):
        # #2015 review, note 2: the burst length had no pin — 30 → 300 stayed green
        def series(*contexts):
            return [c for _, c in b.condensations([self.row(i, c) for i, c in enumerate(contexts)])[1]]
        self.assertEqual(series(*([200000] + [20000] * 30 + [200000])), [200000, 200000])
        self.assertEqual(series(*([200000] + [20000] * 31 + [200000])), [200000] + [20000] * 31 + [200000])

    def test_the_side_burst_return_threshold_is_ninety_percent(self):
        # #2015 review, note 2: .9 → .5 / .99 / 1.0 stayed green
        def series(*contexts):
            return [c for _, c in b.condensations([self.row(i, c) for i, c in enumerate(contexts)])[1]]
        self.assertEqual(series(200000, 20000, 180000), [200000, 180000])  # exactly 90 %: the burst goes
        self.assertEqual(series(200000, 20000, 179999), [200000, 20000, 179999])  # just under: kept
        self.assertEqual(series(200000, 20000, 140000), [200000, 20000, 140000])  # a return at 70 % keeps the fall
        self.assertEqual(series(200000, 20000, 190000), [200000, 190000])  # a return at 95 % drops the burst

    def test_a_side_burst_after_eighty_k_is_kept(self):
        # #2015 review, note 2: the 100 k high side had no pin — → 0 stayed green
        def series(*contexts):
            return [c for _, c in b.condensations([self.row(i, c) for i, c in enumerate(contexts)])[1]]
        self.assertEqual(series(80000, 20000, 80000), [80000, 20000, 80000])
        self.assertEqual(series(100000, 20000, 100000), [100000, 100000])  # positive control at exactly 100 k

    def test_another_provider_counting_the_same_thread_is_not_a_condensation(self):
        # #1942: e00e0c09 on 23/12, GLM and Kimi in turn on one conversation; 18 condensations read, 2 real ones
        drops = lambda *steps: [d[1:] for d in b.condensations([self.row(i,c,provider=p) for i,(p,c) in enumerate(steps)])[2]]
        self.assertEqual(drops(('glm',193620),('kimi',150439),('kimi',151581),('glm',197752),('kimi',152766),('glm',199274)), [])
        # a real one across the change: nothing is given back, whatever the thread has grown to since
        self.assertEqual(drops(('glm',209000),('kimi',63000),('kimi',152000),('glm',193000)), [(209000,63000)])
        # one that comes later, on the second provider, is counted once and does not make the first fall real
        self.assertEqual(drops(('glm',209000),('kimi',157000),('kimi',60000),('glm',80000)), [(157000,60000)])
        # the first provider has not counted again: the fall is kept
        self.assertEqual(drops(('glm',209000),('kimi',157000),('kimi',158000)), [(209000,157000)])
        # one provider: a side call that comes and goes keeps the reading it had
        self.assertEqual(drops(('glm',209000),('glm',157000),('glm',210000)), [(209000,157000)])

    def test_cron_periods(self):
        self.assertEqual(b.cron_period('37 3-23/4 * * *'),'240 min')
        self.assertEqual(b.cron_period('23 7,14,21 * * *'),'irrégulière (7 h / 7 h / 10 h)')
        self.assertEqual(b.cron_period('23 1,7,13,19 * * *'),'360 min')
        self.assertEqual(b.cron_period('13,43 * * * *'),'30 min')
        self.assertIsNone(b.cron_period('bad expression'))

    def test_payg_alert_recent_and_minimum(self):
        now=dt.datetime(2026,12,15,12,tzinfo=dt.timezone.utc)
        base={'machine':'m','workspace':'w','model_served':'deepseek-flash','_time':now-dt.timedelta(minutes=1)}
        self.assertEqual(b.payg_alerts([dict(base) for _ in range(19)],{},now),set())
        self.assertEqual(b.payg_alerts([dict(base) for _ in range(20)],{},now),{'m:w'})
        old=dict(base, _time=now-dt.timedelta(hours=2))
        self.assertEqual(b.payg_alerts([old]*20,{},now),set())

    def test_join_fold_and_unattributed(self):
        cache = b.merge_sessions({}, {'myia-po-2024:wt-1701:123456789':{'n':3}})
        self.assertEqual(b.seat_for({'machine':'myia-po-2024','session8':'12345678'}, cache), 'myia-po-2024:claudish')
        self.assertEqual(b.seat_for({'machine':'myia-po-2028','session8':'7ded875b'}, {}), 'myia-po-2028:CoursIA-2')
        self.assertEqual(b.seat_for({'machine':'m','session8':'x'}, {}), 'm:(non attribué)')
        self.assertEqual(b.fold('m','wt-other','x'),'wt-other (worktree?)')

    def test_a_worktree_folder_does_not_steal_a_declared_lane(self):
        # #1762 hole 5: a session filed under its declared lane keeps it when a later pass reads a
        # worktree folder; the raw folder stays in last_folder. Red if the merge_sessions guard goes.
        declared = {'m:CoursIA-2'}
        day = dt.datetime(2026, 12, 22, tzinfo=dt.timezone.utc)
        cache = b.merge_sessions({}, {'m:CoursIA-2:92a43608': {'n': 4}}, now=day + dt.timedelta(hours=8), declared=declared)
        self.assertEqual(cache['m:92a43608']['workspace'], 'CoursIA-2')
        cache = b.merge_sessions(cache, {'m:31509-formal-papers-20261218:92a43608': {'n': 9}}, now=day + dt.timedelta(hours=9), declared=declared)
        self.assertEqual(cache['m:92a43608']['workspace'], 'CoursIA-2')
        self.assertEqual(cache['m:92a43608']['last_folder'], '31509-formal-papers-20261218')
        self.assertEqual(b.seat_for({'machine': 'm', 'session8': '92a43608'}, cache), 'm:CoursIA-2')

    def test_a_move_to_another_declared_lane_is_followed(self):
        declared = {'m:CoursIA-2', 'm:claudish'}
        cache = b.merge_sessions({}, {'m:CoursIA-2:12345678': {'n': 3}}, declared=declared)
        cache = b.merge_sessions(cache, {'m:claudish:12345678': {'n': 2}}, declared=declared)
        self.assertEqual(cache['m:12345678']['workspace'], 'claudish')
        self.assertEqual(cache['m:12345678']['last_folder'], 'claudish')

    def test_a_session_outside_declarations_still_follows_its_folder(self):
        cache = b.merge_sessions({}, {'m:wt-1:12345678': {'n': 3}})
        cache = b.merge_sessions(cache, {'m:wt-2:12345678': {'n': 2}}, declared={'m:CoursIA-2'})
        self.assertEqual(cache['m:12345678']['workspace'], 'wt-2')

    def test_a_session_outside_declarations_takes_its_most_used_folder(self):
        # Red if merge_sessions() takes the least used folder.
        cache = b.merge_sessions({}, {'m:wt-1:12345678': {'n': 1}, 'm:wt-2:12345678': {'n': 3}, 'm:wt-3:12345678': {'n': 2}})
        self.assertEqual(cache['m:12345678']['workspace'], 'wt-2')

    def test_fold_marks_wt_underscore_and_the_known_worktree_sessions(self):
        self.assertEqual(b.fold('m', 'wt_r33421', 'x'), 'wt_r33421 (worktree?)')
        self.assertEqual(b.fold('myia-po-2026', '31509-formal-papers-20261218', '92a43608'), 'CoursIA-2')
        self.assertEqual(b.fold('myia-po-2027', 'wt-26078', '7d533fd1'), 'CoursIA')
        self.assertEqual(b.fold('myia-po-2023', 'wt_r33421', 'cba551e7'), 'CoursIA')
        self.assertEqual(b.fold('myia-po-2023', 'wt_picker_c0266', '7be6a83e'), 'CoursIA')
        # Coordinator correction of 22/12 11:56Z: CoursIA-2, not CoursIA (ledger chain of sessions).
        self.assertEqual(b.fold('myia-po-2024', 'wt-32236-items12', '081bae3a'), 'CoursIA-2')

    def test_an_already_folded_name_keeps_its_lane(self):
        # The cache's previous workspace may already be a FOLDS alias, not a raw folder. The guard must
        # resolve it before asking whether the lane is declared; folding it again would return the alias
        # itself and lose the lane (red if lane_name(machine, previous, sid) is replaced by previous).
        declared = {'myia-po-2024:claudish'}
        cache = {'myia-po-2024:12345678': {'workspace': 'wt-1701', 'last_folder': 'wt-1701'}}
        cache = b.merge_sessions(cache, {'myia-po-2024:31509-paperlib:12345678': {'n': 5}}, declared=declared)
        self.assertEqual(cache['myia-po-2024:12345678']['workspace'], 'wt-1701')
        self.assertEqual(b.seat_for({'machine': 'myia-po-2024', 'session8': '12345678'}, cache), 'myia-po-2024:claudish')
        self.assertEqual(cache['myia-po-2024:12345678']['last_folder'], '31509-paperlib')

    def test_main_files_each_session_under_its_lane_from_the_ledger(self):
        # Two hourly passes over a sandboxed HOME: the declared folder, then only a worktree folder. The rows
        # come from read_ledger, the declared seats from a real cron-declared.json. Red when main() stops passing
        # the seats (the board shows the worktree) or goes back to a capture pass (#1891: any subprocess fails).
        import json
        import tempfile
        from unittest.mock import patch
        recent = lambda minutes: dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=minutes)
        with tempfile.TemporaryDirectory() as tmp:
            home, out_dir = Path(tmp) / '.claudish', Path(tmp) / 'out'
            (home / 'lane-board').mkdir(parents=True)
            (home / 'cron-declared.json').write_text(json.dumps(
                {'schema': 'cron-declared/1', 'updated_utc': 'test',
                 'seats': {'m:CoursIA-2': {'crons': [{'expr': '4,34 * * * *'}],
                                          'nominal': {'period_min': 30}}}}), encoding='utf-8')

            def hourly_pass(*rows):
                with patch.object(b, 'HOME', home), \
                        patch.object(b.subprocess, 'run', side_effect=AssertionError('the board launches no reader')), \
                        patch.object(b, 'read_ledger', return_value=(list(rows), {'lines': len(rows), 'malformed': 0, 'missing': []})), \
                        patch.object(b, 'probe', return_value=({}, 'sonde absente')), \
                        patch.object(b, 'productivity', return_value=({}, 'ok')), \
                        patch.object(b, 'pulse', return_value=None), \
                        patch('sys.argv', ['lane-board.py', '--out-dir', str(out_dir), '--publish-dir', str(Path(tmp) / 'publish')]):
                    b.main()
                return (json.loads((out_dir / 'lane-board.json').read_text(encoding='utf-8')),
                        json.loads((home / 'lane-board' / 'session-map.json').read_text(encoding='utf-8')))

            # An undeclared folder takes the case an earlier pass gave it: the ledger writes it in lower case.
            (home / 'lane-board' / 'session-map.json').write_text(json.dumps({'m:dddddddd': {'workspace': 'MyProject'}}), encoding='utf-8')
            request = {'in': 1000, 'role': 'sonnet', 'machine': 'm', 'session8': '92a43608', 'status': 'ok'}
            board, cache = hourly_pass({**request, '_time': recent(30), 'cwd_tail': 'coursia-2'},
                                       {**request, '_time': recent(25), 'session8': 'eeeeeeee', 'cwd_tail': 'myproject'},
                                       {**request, '_time': recent(20), 'session8': 'ffffffff'},
                                       # A client that names its workspace has a lane: it is not « sans dossier ».
                                       {**request, '_time': recent(15), 'session8': '99999999', 'workspace': 'nanoclaw'})
            self.assertEqual(set(board['lanes']), {'m:CoursIA-2', 'm:MyProject', 'm:nanoclaw', 'm:(non attribué)'})
            self.assertEqual(cache['m:92a43608']['workspace'], 'CoursIA-2')
            self.assertIn('du journal, 2 sessions, 1 sans dossier', board['sources'])
            asked = recent(5)
            board, cache = hourly_pass({**request, '_time': asked, 'cwd_tail': '31509-formal-papers-20261218'})
            self.assertEqual(set(board['lanes']), {'m:CoursIA-2', 'm:MyProject'})
            self.assertEqual(cache['m:92a43608']['workspace'], 'CoursIA-2')
            self.assertEqual(cache['m:92a43608']['last_folder'], '31509-formal-papers-20261218')
            self.assertEqual(cache['m:92a43608']['last_seen'], asked.isoformat())

    def test_ledger_sessions_read_the_folder_of_each_request(self):
        base = {'machine': 'm', 'session8': 'aaaaaaaa', 'cwd_tail': 'coursia'}
        rows = [self.row(4, 10, **base), self.row(9, 10, **base), self.row(0, 10, **base),
                self.row(5, 10, **{**base, 'cwd_tail': 'wt-1'}),
                self.row(6, 10, **{**base, 'machine': None}), self.row(6, 10, **{**base, 'session8': None}),
                self.row(6, 10, **{**base, 'cwd_tail': None})]
        sessions = b.ledger_sessions(rows, ['CoursIA'])
        self.assertEqual({key: value['n'] for key, value in sessions.items()}, {'m:CoursIA:aaaaaaaa': 3, 'm:wt-1:aaaaaaaa': 1})
        seen = sessions['m:CoursIA:aaaaaaaa']
        self.assertEqual((seen['first'], seen['last']), (rows[2]['_time'], rows[1]['_time']))

    def test_the_declared_seat_worked_in_most_wins(self):
        declared = {'m:CoursIA', 'm:claudish', 'n:roo-extensions', 'myia-po-2024:claudish'}
        seat = lambda machine, *folders: b.worked_seat(machine, 'aaaaaaaa', folders, declared)
        self.assertEqual(seat('m', ('wt-9', 50), ('coursia', 2), ('claudish', 1)), 'm:CoursIA')
        self.assertEqual(seat('m', ('coursia', 2), ('claudish', 3)), 'm:claudish')
        self.assertEqual(seat('myia-po-2024', ('wt-1701', 1)), 'myia-po-2024:claudish')
        self.assertIsNone(seat('m', ('roo-extensions', 5), ('wt-9', 5)))

    def test_the_seat_names_the_lane_and_the_requests_the_times(self):
        early, middle, late = (dt.datetime(2026, 12, 22, hour, tzinfo=dt.timezone.utc) for hour in (8, 9, 10))
        passed = {'m:CoursIA:aaaaaaaa': {'n': 9, 'first': early, 'last': middle}, 'm:wt-1:aaaaaaaa': {'n': 20, 'first': middle, 'last': late}}
        for sessions in (passed, dict(reversed(passed.items()))):
            cache = b.merge_sessions({}, sessions, now=late + dt.timedelta(hours=1), declared={'m:CoursIA'})
            self.assertEqual(cache['m:aaaaaaaa'], {'workspace': 'CoursIA', 'last_folder': 'wt-1',
                                                   'first_seen': early.isoformat(), 'last_seen': late.isoformat()})
            later = {'m:CoursIA:aaaaaaaa': {'n': 1, 'first': late, 'last': late}}
            self.assertEqual(b.merge_sessions(cache, later, declared={'m:CoursIA'})['m:aaaaaaaa']['first_seen'], early.isoformat())

    def test_the_task_limit_is_larger_than_the_sum_of_the_script_limits(self):
        # #1891: the task killed 17 runs at 10 minutes while the script allowed one of its calls 600 s.
        import ast
        import re
        tree = ast.parse(Path(b.__file__).read_text(encoding='utf-8'))
        calls = [node for node in ast.walk(tree) if isinstance(node, ast.Call)
                 and isinstance(node.func, ast.Attribute) and node.func.attr == 'run'
                 and getattr(node.func.value, 'id', None) == 'subprocess']
        limits = [next(k.value for k in call.keywords if k.arg == 'timeout') for call in calls]
        seconds = [limit.value if isinstance(limit, ast.Constant) else getattr(b, limit.id) for limit in limits]
        self.assertEqual(len(seconds), 2)
        total = b.GH_TIMEOUT_S * len(b.REPOS) + b.PROBE_TIMEOUT_S
        self.assertEqual(sorted(seconds), sorted([b.GH_TIMEOUT_S, b.PROBE_TIMEOUT_S]))
        recipe = (Path(b.__file__).parent / 'register-lane-board-task.ps1').read_text(encoding='utf-8')
        minutes = int(re.search(r'-ExecutionTimeLimit \(New-TimeSpan -Minutes (\d+)\)', recipe).group(1))
        self.assertLess(total * 2, minutes * 60)

    def test_render(self):
        board={'generated_utc':'now','hours':24,'sources':'test','flags':{},'lanes':{'m:w':{'last_minutes':1}}}
        md, html = b.render(board)
        self.assertIn('m:w',md)
        self.assertIn('m:w',html)
        self.assertIn('## Synthèse',md)
        self.assertEqual(len(next(s for s in md.splitlines() if s.startswith('| Lane |')).split('|'))-2,9)

    def test_interleaved_sessions_do_not_compact(self):
        rows=[]
        for minute in range(40):
            rows.append(self.row(minute,200000, machine='m',workspace='w',session8='aaaaaaaa',status='ok'))
            rows.append(self.row(minute,50000, machine='m',workspace='w',session8='bbbbbbbb',status='ok'))
        now=dt.datetime(2026,12,15,0,40,tzinfo=dt.timezone.utc)
        lane=b.aggregate(rows,{},now)['m:w']
        self.assertEqual(lane['saturation']['compactions'],0)
        self.assertEqual(lane['thrash_count'],0)
        for row in rows: row['workspace']=None
        unknown=b.aggregate(rows,{},now)['m:(non attribué)']
        self.assertIsNone(unknown['saturation'])

    def test_cache_fields_and_unreadable_workspace(self):
        cache=b.merge_sessions({}, {'m:.tmp:123456789':{'n':3}})
        entry=cache['m:12345678']
        self.assertIn('first_seen',entry)
        self.assertIn('last_seen',entry)
        self.assertEqual(b.seat_for({'machine':'m','session8':'12345678'},cache),'m:(workspace illisible: .tmp)')
        self.assertEqual(b.seat_for({'machine':None},{}),'(machine absente):(non attribué)')

    def test_trailers(self):
        pr={'commits':[{'messageHeadline':'fix', 'messageBody':'Body\n\nLane: myia-po-2025:claudish\nCo-Authored-By: x'}]}
        self.assertEqual(b.pr_lanes(pr), {'myia-po-2025:claudish'})
        self.assertEqual(b.pr_lanes({'commits':[]}),set())

    def test_rest_productivity_and_cache(self):
        import json
        import tempfile
        from unittest.mock import patch
        now=dt.datetime(2026,12,15,12,tzinfo=dt.timezone.utc)
        commit={'commit':{'committer':{'date':'2026-12-15T11:00:00Z'}, 'message':'fix: one (#42)\n\nLane: m:w'}}
        response=type('Response',(),{'returncode':0,'stdout':json.dumps([[commit]])})()
        with tempfile.TemporaryDirectory() as tmp, patch.object(b,'REPOS',['owner/repo']), patch.object(b.subprocess,'run',return_value=response) as run:
            path=Path(tmp)/'cache.json'
            result,status=b.productivity(now,path)
            self.assertEqual(result['m:w']['commits_24h'],1)
            self.assertEqual(result['m:w']['pr_7d'],1)
            self.assertEqual(run.call_count,1)
            result,status=b.productivity(now+dt.timedelta(minutes=1),path)
            self.assertEqual(run.call_count,1)
            self.assertIn('cache',status)

    def test_argumentum_uses_master_and_credits_trailers(self):
        import json
        import tempfile
        from unittest.mock import patch
        now=dt.datetime(2026,12,15,12,tzinfo=dt.timezone.utc)
        commit={'commit':{'committer':{'date':'2026-12-15T11:00:00Z'},
                          'message':'fix: example\n\nLane: myia-web2:Argumentum'}}
        response=type('Response',(),{'returncode':0,'stdout':json.dumps([[commit]])})()
        with tempfile.TemporaryDirectory() as tmp, patch.object(b,'REPOS',['ArgumentumGames/Argumentum']), patch.object(b.subprocess,'run',return_value=response) as run:
            result,status=b.productivity(now,Path(tmp)/'cache.json')
            self.assertEqual(result['myia-web2:Argumentum']['commits_7d'],1)
            self.assertIn('sha=master',run.call_args.args[0][2])
            self.assertIn('ArgumentumGames/Argumentum ok',status)

    def test_declarations(self):
        self.assertEqual(b.declarations_text({'seats':{'m:w':{'crons':[{'recurring':True,'expr':'7 */3 * * *'}]}}}), 'm:w=7 */3 * * *\n')
        self.assertEqual(b.cron_expression({'crons':[{'expr':'0 * * * *','recurring':None},{'expr':'30 * * * *'}]}),'0 * * * * + 30 * * * *')
        self.assertEqual(b.declarations_text({'seats':{'m:w':{'crons':[{'recurring':None,'expr':'7 */3 * * *'}]}}}), 'm:w=7 */3 * * *\n')

    def test_xlsx_export_and_repo(self):
        import tempfile
        from openpyxl import load_workbook
        self.assertIn('ArgumentumGames/Argumentum', b.REPOS)
        board={'generated_utc':'now', 'sources':'test', 'flags':{'SAT':['m:w']},
               'lanes':{'m:w':{'last_minutes':1.5, 'out':123, 'payg_weight':0.25, 'payg_tokens':1000,
                                'recent':{'payg_weight':0.5, 'payg_tokens':400}, 'productivity':{'commits_7d':2}}}}
        declared={'seats':{'m:w':{'crons':[{'id':'x','expr':'0 * * * *'}],
                                       'nominal':{'period_min':60,'source':'test'}}}}
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'board.xlsx'
            self.assertTrue(b.write_xlsx(path,board,declared))
            wb=load_workbook(path)
            self.assertEqual(wb.sheetnames,['Synthese','Alertes','Crons','Sources'])
            self.assertEqual(wb['Synthese']['A1'].value,'Lane')
            self.assertEqual(wb['Synthese']['B2'].value,1.5)
            self.assertEqual(wb['Synthese']['M1'].value,'Poids PAYG 3 h')
            self.assertEqual((wb['Synthese']['M2'].value,wb['Synthese']['N2'].value),(0.5,400))
            self.assertEqual((wb['Synthese']['P2'].value,wb['Synthese']['Q2'].value),(0.25,1000))
            self.assertEqual(wb['Synthese']['M2'].number_format,'0%')
            self.assertEqual(wb['Synthese']['P2'].number_format,'0%')
            self.assertEqual(wb['Crons']['D2'].value,60)

    def test_payg_weight_is_the_lane_share_of_fleet_payg_tokens(self):
        now=dt.datetime(2026,12,15,12,tzinfo=dt.timezone.utc)
        def row(machine, model, **usage):
            return {'_time':now,'machine':machine,'workspace':'w','session8':'s'+machine,'model_served':model,'role':'sonnet',**usage}
        rows=[row('a','deepseek-v4-flash',**{'in':100,'cache_read':5000,'cache_create':50,'out':50}),
              row('a','glm-5.4',**{'in':9999,'out':9999}),
              row('b','deepseek-v4-flash',**{'in':400,'out':200}),
              row('c','glm-5.4',**{'in':10,'out':10})]
        self.assertEqual([b.payg_tokens(r) for r in rows],[200,0,600,0])
        lanes=b.aggregate(rows,{},now)
        self.assertEqual(b.payg_weights(lanes),800)
        self.assertEqual({s:r['payg_weight'] for s,r in lanes.items()},{'a:w':.25,'b:w':.75,'c:w':0})
        empty=b.aggregate([rows[1]],{},now)
        self.assertEqual(b.payg_weights(empty),0)
        self.assertIsNone(empty['a:w']['payg_weight'])

    def test_render_shows_payg_weight_not_own_share(self):
        lanes={'a:w':{'last_minutes':1,'out':1000,'payg_tokens':3000,'payg_weight':.75,'payg_share':.1,
                      'recent':{'payg_tokens':0,'payg_weight':0.0,'payg_share':.9}},
               'b:w':{'last_minutes':2,'out':1000,'payg_tokens':1000,'payg_weight':.25,
                      'recent':{'payg_tokens':10,'payg_weight':.005}}}
        board={'generated_utc':'now','sources':'test','flags':{},'lanes':lanes,'payg_fleet':{'3h':2000,'24h':4000}}
        md,ht=b.render(board)
        self.assertIn('Poids PAYG 3 h',md); self.assertNotIn('| PAYG 3 h',md)
        self.assertIn('| 0 | 1k | 75% · 3k |',md)
        self.assertIn('| <1% · 0k | 1k | 25% · 1k |',md)
        self.assertIn('flotte : 3 h 2k, 24 h 4k ; 24 h, premières lanes : a:w 75% · 3k, b:w 25% · 1k',md)
        self.assertIn('Poids PAYG 24 h',ht)

    def test_xlsx_missing_dependency_and_locked_file(self):
        import builtins
        import tempfile
        from unittest.mock import patch
        real_import=builtins.__import__
        def missing(name, *args, **kwargs):
            if name == 'openpyxl': raise ImportError('missing')
            return real_import(name, *args, **kwargs)
        board={'generated_utc':'now','sources':'test','lanes':{}}
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'board.xlsx'
            with patch('builtins.__import__', side_effect=missing):
                self.assertFalse(b.write_xlsx(path,board,{}))
            with patch.object(b.os,'replace',side_effect=PermissionError('locked')):
                self.assertFalse(b.write_xlsx(path,board,{}))

    def test_cron_rows_readings(self):
        declared={'seats':{
            'm:ok':{'crons':[{'id':'a','expr':'7 */3 * * *'}],'nominal':{'period_min':180}},
            'm:long':{'crons':[{'id':'b','expr':'7,37 * * * *'}],'nominal':{'period_min':30}},
            'm:gap':{'crons':[{'id':'c','expr':'41 */4 * * *'}],'nominal':{'period_min':300},'gap':'note'},
            'm:mute':{'crons':[{'id':'d','expr':'17 */2 * * *'}]},
            'm:odd':{'crons':[{'id':'e','expr':'23 7,14,21 * * *'}],'nominal':{'period_min':360}},
            'm:none':{'crons':[],'nominal':{'period_min':120}},
            'm:five':{'crons':[{'id':'f','expr':'41 */5 * * *'}],'nominal':{'period_min':300}},
            'm:short':{'crons':[{'id':'g','expr':'0 0,6,12,13 * * *'}],'nominal':{'period_min':360}}}}
        def fire(a,b): return {'start':f'2026-12-15T{a}:00Z','end':f'2026-12-15T{b}:00Z'}
        observed={
            'm:ok':{'sessions':[{'fires':[fire('08:07','08:20'),fire('11:37','11:45')]}],'declared':{'verdict':'match','eligible_slots':2,'expected_slots':['2026-12-15T08:07:00Z','2026-12-15T11:07:00Z']}},
            'm:long':{'sessions':[{'fires':[fire('07:00','12:00')]}],'declared':{'verdict':'mismatch','eligible_slots':10}},
            'm:gap':{'sessions':[{'fires':[fire('08:41','08:50'),fire('13:10','13:20')]}],'declared':{'verdict':'mismatch','eligible_slots':2,'late_clusters':1}},
            'm:mute':{'sessions':[],'declared':{'verdict':'unobservable','eligible_slots':5}},
            'm:extra':{'sessions':[{'fires':[fire('09:00','09:05')]}]},
            'm:?abcd1234':{'sessions':[{'fires':[fire('09:00','09:05')]}]}}
        rows={r['seat']:r for r in b.cron_rows(declared,observed,True)}
        self.assertEqual(rows['m:ok']['reading'],'conforme')
        self.assertEqual(rows['m:ok']['intervals'],[210])
        self.assertEqual(rows['m:ok']['offsets'],[0,30])
        self.assertIn('abcd1234',rows['m:(sessions non attribuées)']['reading'])
        self.assertNotIn('m:?abcd1234',rows)
        self.assertEqual(list(rows)[:8],['m:five','m:gap','m:long','m:mute','m:none','m:odd','m:ok','m:short'])
        self.assertIsNone(rows['m:five']['gap'])
        self.assertEqual(rows['m:short']['gap'],'déclaré irrégulière (6 h / 6 h / 1 h / 11 h) ≠ voulu 360 min')
        self.assertEqual(rows['m:odd']['gap'],'déclaré irrégulière (7 h / 7 h / 10 h) ≠ voulu 360 min')
        self.assertEqual(rows['m:none']['gap'],'aucun cron déclaré, voulu 120 min')
        self.assertIsNone(rows["m:ok"]["gap"])
        self.assertEqual(rows["m:none"]["reading"],"aucun cron déclaré ni vu dans le journal")
        self.assertIn('sur 300 min',rows['m:long']['reading'])
        self.assertIn('déclaré 240 min ≠ voulu 300 min',rows['m:gap']['gap'])
        self.assertIn('1 tir(s) en retard',rows['m:gap']['reading'])
        self.assertIn('aucun tir cron vu',rows['m:mute']['reading'])
        self.assertEqual(rows['m:extra']['reading'],'cron vu dans le journal mais non déclaré')
        absent={r['seat']:r for r in b.cron_rows(declared,{},False)}
        self.assertEqual(set(absent),set(declared['seats']))
        self.assertIsNone(absent['m:ok']['fires'])
        self.assertIn('sonde absente',absent['m:ok']['reading'])
        board={'generated_utc':'now','sources':'test','flags':{},'lanes':{},'crons':list(rows.values())}
        md,ht=b.render(board)
        self.assertIn('## Crons',md); self.assertIn('<h2>Crons</h2>',ht)
        self.assertIn('| m:long | 7,37 * * * * (b) | 30 min · 30 min |',md)

    def test_xlsx_cron_sheet_carries_probe(self):
        import tempfile
        from openpyxl import load_workbook
        declared={'seats':{'m:w':{'crons':[{'id':'x','expr':'0 * * * *'}],'nominal':{'period_min':60}},
                           'm:z':{'crons':[],'nominal':{'period_min':120}}}}
        observed={'m:w':{'sessions':[{'fires':[{'start':'2026-12-15T08:00:00Z','end':'2026-12-15T08:05:00Z'}]}],'declared':{'verdict':'unobservable','eligible_slots':1}}}
        board={'generated_utc':'now','sources':'test','lanes':{},'crons':b.cron_rows(declared,observed,True)}
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'board.xlsx'
            self.assertTrue(b.write_xlsx(path,board,declared))
            ws=load_workbook(path)['Crons']
            head=[c.value for c in ws[1]]
            self.assertEqual(ws.cell(2,head.index('Verdict sonde')+1).value,'unobservable')
            self.assertEqual(ws.cell(2,head.index('Débuts (UTC)')+1).value,'15/12 08:00')
            self.assertIn('moins de 2 créneaux',ws.cell(2,head.index('Lecture')+1).value)
            # A seat with a wanted cadence and no cron keeps its row, with the md table's computed gap.
            seats=[ws.cell(r,1).value for r in range(2,ws.max_row+1)]
            self.assertEqual(seats,['m:w','m:z'])
            self.assertIsNone(ws.cell(3,head.index('Expression')+1).value)
            self.assertEqual(ws.cell(3,head.index('Écart')+1).value,'aucun cron déclaré, voulu 120 min')

    def test_offsets_keep_one_value_per_fire(self):
        # A fire with no slot before it (window opening past the first slot) keeps its rank:
        # None, rendered "—", so offsets[i] stays the offset of starts[i].
        import tempfile
        from openpyxl import load_workbook
        declared={'seats':{'m:late':{'crons':[{'id':'z','expr':'53 */5 * * *'}],'nominal':{'period_min':300}}}}
        observed={'m:late':{'sessions':[{'fires':[{'start':'2026-12-15T06:58:00Z','end':'2026-12-15T07:05:00Z'},
                                                   {'start':'2026-12-15T09:23:00Z','end':'2026-12-15T09:30:00Z'}]}],
                            'declared':{'verdict':'mismatch','eligible_slots':2,'expected_slots':['2026-12-15T08:53:00Z','2026-12-15T13:53:00Z']}}}
        rows=b.cron_rows(declared,observed,True)
        self.assertEqual(rows[0]['offsets'],[None,30])
        self.assertEqual(len(rows[0]['offsets']),len(rows[0]['starts']))
        board={'generated_utc':'now','sources':'test','flags':{},'lanes':{},'crons':rows}
        md,_=b.render(board)
        self.assertIn('| — +30 |',md)
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'board.xlsx'
            self.assertTrue(b.write_xlsx(path,board,declared))
            ws=load_workbook(path)['Crons']
            head=[c.value for c in ws[1]]
            self.assertEqual(ws.cell(2,head.index('Décalage au créneau (min)')+1).value,'— 30')

    def test_probe_absent(self):
        import tempfile
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp, patch.object(b, 'ROOT', Path(tmp)):
            self.assertEqual(b.probe([],{},{},tmp)[1], 'sonde absente (#1748)')

    def test_probe_sessions_use_the_whole_map_and_refold(self):
        cache={'myia-po-2024:b04b401f':{'workspace':'CoursIA'},'myia-po-2024:aa':{'workspace':'wt-1701'},'bad':{},'m:x':{'workspace':None}}
        self.assertEqual(b.probe_sessions(cache),{'sessions':{'myia-po-2024:CoursIA:b04b401f':{'n':1},'myia-po-2024:claudish:aa':{'n':1}}})
        seats=b.refold({'m:.tmp':{'sessions':[1]},'m:?abc':{'sessions':[2]},'m:wt-9':{'sessions':[3],'declared':{'verdict':'match'}}})
        self.assertEqual(set(seats),{'m:(workspace illisible: .tmp)','m:?abc','m:wt-9 (worktree?)'})
        self.assertEqual(seats['m:wt-9 (worktree?)']['declared']['verdict'],'match')

    @staticmethod
    def _post(ts, author, content):
        return f'### [{ts}] {author}\n[msg: {author}:ic-test]\n[tags: DONE]\n\n{content}\n\n---\n\n'

    @staticmethod
    def _dashboards(tmp, files):
        root = Path(tmp) / 'dashboards'
        for rel, text in files.items():
            p = root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding='utf-8')
        return root

    def test_handover_post_reads_as_off_for_handover_not_silent(self):
        # #1762: myia-po-2026:CoursIA-3 went off 22/12 18:09Z on the handover the user asked for; its
        # last dashboard post is [HANDOVER][DONE] at 21:22:18Z, and the board read the lane
        # "silencieuse" (lane-board.md 23/12 07:23Z). The newest post of the seat being [HANDOVER],
        # the seat gets its own state; a [HANDOVER] of another seat on the same workspace file is not
        # this seat's, and an absent dashboards directory leaves the silent flag as before.
        import tempfile
        seat = 'myia-po-2026:CoursIA-3'
        now = dt.datetime(2026, 12, 23, 7, 23, tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            root = self._dashboards(tmp, {
                'workspace-CoursIA-3.md': self._post('2026-12-23T03:52:16.124Z', 'myia-po-2028|CoursIA-3', '[HANDOVER][SECRETARY] passation de l\'autre siège'),
                'archive/workspace-CoursIA-3-2026-12-22T21-22-51.md': self._post('2026-12-22T12:41:16.356Z', 'myia-po-2026|CoursIA-3', '[INFO] travail'),
                'archive/workspace-CoursIA-3-2026-12-23T03-24-55.md': self._post('2026-12-22T21:22:18.998Z', 'myia-po-2026|CoursIA-3', '[HANDOVER][DONE] myia-po-2026:CoursIA-3 — 22/12\n\nClôture de session à la demande du user.'),
            })
            self.assertEqual(b.handover_seats([seat], now, root), {seat: '2026-12-22T21:22:18Z'})
            self.assertEqual(b.handover_seats([seat], now, root / 'absent'), {})
        page = '11,41 * * * * (30 min) · tirs 18 · mismatch'
        board = {'generated_utc': now.isoformat(), 'sources': 'test',
                 'flags': {'silencieuse': [], 'éteinte pour passation': [seat]},
                 'lanes': {seat: {'last_minutes': 541, 'cron_display': page, 'handover_utc': '2026-12-22T21:22:18Z'}}}
        md, ht = b.render(board)
        self.assertIn('éteinte pour passation : myia-po-2026:CoursIA-3 (HANDOVER 2026-12-22T21:22:18Z)', md)
        self.assertNotIn('silencieuse : myia-po-2026:CoursIA-3', md)
        self.assertIn(f'| {seat} | 541 min | {page} | 2026-12-22T21:22:18Z |', md)

    def test_a_post_after_the_handover_leaves_the_lane_silent(self):
        # Only the newest post of the seat decides: a [REPRISE] after the [HANDOVER] (or any later
        # post) is a lane whose session came back, so silence is silence again.
        import tempfile
        seat = 'myia-po-2026:CoursIA-3'
        now = dt.datetime(2026, 12, 23, 7, 23, tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            root = self._dashboards(tmp, {
                'workspace-CoursIA-3.md': self._post('2026-12-22T23:00:00Z', 'myia-po-2026|CoursIA-3', '[REPRISE] session neuve'),
                'archive/workspace-CoursIA-3-2026-12-23T03-24-55.md': self._post('2026-12-22T21:22:18.998Z', 'myia-po-2026|CoursIA-3', '[HANDOVER][DONE] clôture'),
            })
            self.assertEqual(b.handover_seats([seat], now, root), {})
        with tempfile.TemporaryDirectory() as tmp:
            root = self._dashboards(tmp, {
                'archive/workspace-CoursIA-3-2026-12-23T03-24-55.md':
                    self._post('2026-12-22T21:22:18.998Z', 'myia-po-2026|CoursIA-3', '[HANDOVER][DONE] clôture')
                    + self._post('2026-12-22T22:10:00Z', 'myia-po-2026|CoursIA-1', '[INFO] autre lane')
                    + self._post('2026-12-22T23:30:00Z', 'myia-po-2026|CoursIA-3', '[DONE] reprise du travail'),
            })
            self.assertEqual(b.handover_seats([seat], now, root), {})

    def test_the_machine_dashboard_does_not_stop_the_scan_on_a_stale_post(self):
        # Measured on the live shared state 23/12 06:37Z: machine-myia-po-2026.md still holds the
        # seat's 20:46:04Z post while its 21:22:18Z [HANDOVER] is in the workspace archive. Only the
        # workspace dashboard is read; its live+archives are one time-ordered series.
        import tempfile
        seat = 'myia-po-2026:CoursIA-3'
        now = dt.datetime(2026, 12, 23, 7, 23, tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            root = self._dashboards(tmp, {
                'machine-myia-po-2026.md': self._post('2026-12-22T20:46:04.369Z', 'myia-po-2026|CoursIA-3', '[INFO] post resté au tableau machine'),
                'workspace-CoursIA-3.md': self._post('2026-12-23T03:52:16.124Z', 'myia-po-2028|CoursIA-3', '[INFO] autre siège'),
                'archive/workspace-CoursIA-3-2026-12-23T03-24-55.md': self._post('2026-12-22T21:22:18.998Z', 'myia-po-2026|CoursIA-3', '[HANDOVER][DONE] clôture'),
            })
            self.assertEqual(b.handover_seats([seat], now, root), {seat: '2026-12-22T21:22:18Z'})

    def test_silent_or_off_for_handover_are_two_states(self):
        # #1762 AC: the board must tell a lane off for handover from a silent one (one flag each).
        seat = 'myia-po-2026:CoursIA-3'
        self.assertEqual(b.silent_flags(['m:a', seat], {seat: '2026-12-22T21:22:18Z'}),
                         {'silencieuse': ['m:a'], 'éteinte pour passation': [seat]})
        self.assertEqual(b.silent_flags([seat], {}), {'silencieuse': [seat], 'éteinte pour passation': []})


if __name__ == '__main__': unittest.main()
