import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import blk_chunk_hashes as chunks  # noqa: E402
import landscape_auto_update as auto  # noqa: E402


class RemountTest(unittest.TestCase):
    """The working BLK's chunk manifest after the drive remounts with a new device number."""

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
        self.assertEqual(auto.refresh_after_remount(self.blk, self.manifest), 'unchanged')

    def test_device_only_rescans_and_keeps_hashes(self):
        old = self.recorded(dev=12345)
        self.assertIn('rescanned after a remount', auto.refresh_after_remount(self.blk, self.manifest))
        new = json.loads(self.manifest.read_text())
        self.assertEqual(new['hashes'], old['hashes'])
        self.assertEqual(new['source'], chunks.snapshot(self.blk))
        self.assertEqual(auto.refresh_after_remount(self.blk, self.manifest), 'unchanged')

    def test_other_identity_changes_stop(self):
        for field in ('ino', 'size', 'mtime_ns', 'ctime_ns'):
            m = json.loads(self.manifest.read_text())
            self.recorded(dev=12345, **{field: m['source'][field] + 1})
            with self.assertRaises(auto.Gate) as e:
                auto.refresh_after_remount(self.blk, self.manifest)
            self.assertEqual(e.exception.gate, 'BLK identity')
            chunks.refresh(self.blk, self.manifest, scan=True, chunk_bytes=1024)

    def test_changed_hashes_stop_and_keep_the_manifest(self):
        m = self.recorded(dev=12345)
        m['hashes'][1] = '0' * 64
        self.manifest.write_text(json.dumps(m))
        with self.assertRaises(auto.Gate) as e:
            auto.refresh_after_remount(self.blk, self.manifest)
        self.assertIn('hashes changed', e.exception.detail)
        self.assertEqual(json.loads(self.manifest.read_text()), m)


class TotalsTest(unittest.TestCase):
    def test_subsidy(self):
        self.assertEqual(auto.subsidy(0), 5_000_000_000)
        self.assertEqual(auto.subsidy(839_999), 625_000_000)
        self.assertEqual(auto.subsidy(840_000), 312_500_000)
        self.assertEqual(auto.subsidy(64 * 210_000), 0)
        # November 4: 140 blocks after 974,481 added exactly 43,750,000,000 sat.
        self.assertEqual(sum(auto.subsidy(h) for h in range(974_482, 974_622)), 43_750_000_000)

    def test_totals_gate(self):
        with tempfile.TemporaryDirectory() as d:
            def manifest(name, tip, sats):
                p = Path(d) / name
                p.mkdir()
                (p / 'manifest.json').write_text(json.dumps({'tip': tip, 'tipTotals': {'countSmall': 1, 'countLarge': 1, 'satsSmall': sats, 'satsLarge': 0}}))
                return str(p)
            state = {'dataset': {'id': 'd10-20261204', 'dir': manifest('old', 974_481, 10**15)}}
            new = manifest('new', 974_621, 10**15 + 43_750_000_000)
            run = mock.Mock(record={'stages': {'build': {'dir': new}}})
            self.assertEqual(auto.stage_totals(auto.DEFAULT_CONFIG, state, run, None)['grewSat'], 43_750_000_000)
            (Path(new) / 'manifest.json').write_text(json.dumps({'tip': 974_621, 'tipTotals': {'countSmall': 1, 'countLarge': 1, 'satsSmall': 10**15, 'satsLarge': 1}}))
            with self.assertRaises(auto.Gate):
                auto.stage_totals(auto.DEFAULT_CONFIG, state, run, None)


if __name__ == '__main__':
    unittest.main()
