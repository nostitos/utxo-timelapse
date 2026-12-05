import datetime
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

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


if __name__ == '__main__':
    unittest.main()
