import datetime
import fcntl
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import blk_chunk_hashes as chunks  # noqa: E402
import landscape_local_update as local  # noqa: E402
import landscape_node_update as node  # noqa: E402


class RemountTest(unittest.TestCase):
    """The working BLK's chunk manifest after the 4T drive remounts with a new device number."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.blk = Path(self.dir.name) / 'changes.blk1'
        self.blk.write_bytes(os.urandom(3000))
        self.manifest = Path(self.dir.name) / 'changes.blk1.chunks.json'
        chunks.refresh(self.blk, self.manifest, scan=True, chunk_bytes=1024)

    def tearDown(self):
        self.dir.cleanup()

    def recorded(self, **source):
        m = json.loads(self.manifest.read_text())
        m['source'].update(source)
        self.manifest.write_text(json.dumps(m))
        return m

    def test_unchanged(self):
        self.assertEqual(local.refresh_after_remount(self.blk, self.manifest), 'unchanged')

    def test_device_only_rescans_and_keeps_hashes(self):
        old = self.recorded(dev=12345)
        self.assertIn('rescanned after a remount', local.refresh_after_remount(self.blk, self.manifest))
        new = json.loads(self.manifest.read_text())
        self.assertEqual(new['hashes'], old['hashes'])
        self.assertEqual(new['source'], chunks.snapshot(self.blk))
        self.assertEqual(local.refresh_after_remount(self.blk, self.manifest), 'unchanged')

    def test_other_identity_changes_stop(self):
        for field in ('ino', 'size', 'mtime_ns', 'ctime_ns'):
            m = json.loads(self.manifest.read_text())
            self.recorded(dev=12345, **{field: m['source'][field] + 1})
            with self.assertRaises(local.Stop):
                local.refresh_after_remount(self.blk, self.manifest)
            chunks.refresh(self.blk, self.manifest, scan=True, chunk_bytes=1024)

    def test_changed_hashes_stop_and_keep_the_manifest(self):
        m = self.recorded(dev=12345)
        m['hashes'][1] = '0' * 64
        self.manifest.write_text(json.dumps(m))
        with self.assertRaisesRegex(local.Stop, 'hashes changed'):
            local.refresh_after_remount(self.blk, self.manifest)
        self.assertEqual(json.loads(self.manifest.read_text()), m)


class NodeTest(unittest.TestCase):
    def test_subsidy(self):
        self.assertEqual(node.subsidy(0), 5_000_000_000)
        self.assertEqual(node.subsidy(839_999), 625_000_000)
        self.assertEqual(node.subsidy(840_000), 312_500_000)
        self.assertEqual(node.subsidy(64 * 210_000), 0)
        # November 4: 140 blocks after 974,481 added exactly 43,750,000,000 sat.
        self.assertEqual(sum(node.subsidy(h) for h in range(974_482, 974_622)), 43_750_000_000)

    def test_schedule(self):
        s = node.DEFAULTS['schedule']
        utc = datetime.timezone.utc
        at = lambda *a: datetime.datetime(*a, tzinfo=utc)
        self.assertEqual(node.next_time(s, at(2026, 12, 5, 3, 0)), at(2026, 12, 7, 10, 0))   # Saturday -> Monday
        self.assertEqual(node.next_time(s, at(2026, 12, 7, 9, 59)), at(2026, 12, 7, 10, 0))  # Monday before the hour
        self.assertEqual(node.next_time(s, at(2026, 12, 7, 10, 0)), at(2026, 12, 10, 10, 0))  # Monday at the hour -> Thursday
        self.assertEqual(node.next_time(s, at(2026, 12, 10, 12, 0)), at(2026, 12, 14, 10, 0))  # Thursday after -> Monday


class FakeR2:
    """The pointer object in R2."""

    class exceptions:
        class NoSuchKey(Exception):
            pass

    def __init__(self, pointer):
        self.objects = {node.POINTER_KEY: json.dumps(pointer).encode()}

    def get_object(self, Bucket, Key):
        if Key not in self.objects:
            raise self.exceptions.NoSuchKey()
        return {'Body': io.BytesIO(self.objects[Key])}

    def put_object(self, Bucket, Key, Body, **kwargs):
        self.objects[Key] = Body

    def current(self):
        return json.loads(self.objects[node.POINTER_KEY])['dataset']


class RollbackTest(unittest.TestCase):
    """A run released d978814, then failed its live check; the site is rolled back to d974621 by hand."""
    BASE, NEW = {'id': 'd974621-20261104', 'tip': 974621}, {'id': 'd978814-20261205', 'tip': 978814}

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.r2 = FakeR2({'format': node.POINTER_FORMAT, 'serial': 1, 'dataset': self.NEW, 'retainedDatasetIds': [self.BASE['id']]})
        for name, value in [('WORK', Path(self.dir.name)), ('r2', lambda: self.r2), ('published', lambda cfg: self.r2.current()),
                            ('fetch', lambda url, timeout=60: json.dumps({'tip': self.BASE['tip']}).encode()),
                            ('live_check', lambda cfg, dataset_id, manifest: None), ('preflight', lambda cfg: 'only 0 new blocks')]:
            patcher = mock.patch.object(node, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.run_ = node.Run.create()
        for stage in ('extract', 'build', 'check', 'publish'):
            self.run_.mark(stage, {**self.NEW, 'base': self.BASE['id']} if stage == 'build' else {})
        self.run_.fail('live', 'a hostname did not name the dataset')
        node.save(node.WORK / 'state.json', {'run': self.run_.record['name']})

    def tearDown(self):
        self.dir.cleanup()

    def test_rollback_abandons_the_unfinished_run(self):
        self.assertEqual(node.cmd_rollback(None), 0)
        self.assertEqual(self.r2.current()['id'], self.BASE['id'])
        self.assertEqual(node.read_json(node.WORK / 'state.json'), {'run': None})
        self.assertEqual(node.read_json(self.run_.dir / 'run.json')['failed']['gate'], 'rollback')
        # The next scheduled run starts afresh instead of resuming the release, which named d978814 again.
        self.assertEqual(node.run_once(), 0)
        self.assertEqual(self.r2.current()['id'], self.BASE['id'])

    def test_refused_while_a_run_holds_the_lock(self):
        with open(node.WORK / 'run.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(node.cmd_rollback(None), 1)
        self.assertEqual(self.r2.current()['id'], self.NEW['id'])
        self.assertEqual(node.read_json(node.WORK / 'state.json'), {'run': self.run_.record['name']})

class LiveCheckTest(unittest.TestCase):
    """The release's live check (December 10: a Worker still holding the previous pointer answered 404)."""

    ID = 'd979522-20261210'
    MANIFEST = b'{"tip": 979522}'

    def check(self, manifest_404s):
        cfg = {**node.DEFAULTS, 'liveHosts': ['https://a.example', 'https://b.example'], 'liveWaitSeconds': 30}
        calls = []
        clock = [0.0]

        def fetch(url, timeout=60):
            if url.endswith('/dataset/index.json'):
                return json.dumps({'current': {'id': self.ID}}).encode()
            calls.append(url)
            if len(calls) <= manifest_404s:
                raise urllib.error.HTTPError(url, 404, 'Not Found', None, None)
            return self.MANIFEST

        def sleep(seconds):
            clock[0] += seconds

        with mock.patch.object(node, 'fetch', fetch), mock.patch.object(node.time, 'sleep', sleep), \
                mock.patch.object(node.time, 'monotonic', lambda: clock[0]):
            node.live_check(cfg, self.ID, self.MANIFEST)
        return calls

    def test_a_404_is_retried(self):
        self.assertEqual(len(self.check(manifest_404s=3)), 4)

    def test_a_manifest_that_never_loads_stops_at_the_live_gate(self):
        with self.assertRaises(node.Gate) as e:
            self.check(manifest_404s=10 ** 6)
        self.assertEqual(e.exception.gate, 'live')
        self.assertIn('404', e.exception.detail)


if __name__ == '__main__':
    unittest.main()
