#!/usr/bin/env python3
import csv
import gzip
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import landscape_types as types  # noqa: E402

A, B, C = (bytes([n]) * 32 for n in (1, 2, 3))


class Catalog(unittest.TestCase):
    def test_type_of_a_transaction(self):
        self.assertEqual(types.resolve_type(["whirlpool", "whirlpool_1M"]), "whirlpool")
        self.assertEqual(types.resolve_type(["wasabi2", "wasabi2_others", "wasabi2_kruw"]), "wasabi2")
        self.assertEqual(types.resolve_type(["wasabi1", "wasabi1_zksnacks"]), "wasabi1")
        # Wasabi 1's other coordinators are JoinMarket when that list names them too.
        self.assertEqual(types.resolve_type(["joinmarket_all", "wasabi1", "wasabi1_others"]), "joinmarket")
        self.assertEqual(types.resolve_type(["wasabi1", "wasabi1_others"]), "wasabi1")
        self.assertEqual(types.resolve_type([types.DOUBTFUL]), "")
        self.assertEqual(types.resolve_type([types.DOUBTFUL, "joinmarket_all"]), "joinmarket")
        self.assertEqual({kind for _, kind in types.PRECEDENCE}, set(types.PROTOCOLS))

    def test_export_and_catalog(self):
        rows = lambda *txids: {"m": {"d": {"rs": [dict(tx=txid.hex(), bt="2026-11-18 10:00:00.000") for txid in txids]}}}  # noqa: E731
        data = dict(months={"whirlpool": rows(A), "whirlpool_1M": rows(A), "joinmarket_all": rows(B), types.DOUBTFUL: rows(C)})
        with tempfile.TemporaryDirectory() as folder:
            source, work = Path(folder) / "crocs", Path(folder) / "work"
            source.mkdir()
            with zipfile.ZipFile(source / "x.html.zip", "w") as archive:
                archive.writestr("x.html", '<script type="application/json" id="embedded-static-data">' + json.dumps(data) + "</script>")
            self.assertEqual(sorted(types.read_export(source / "x.html.zip"))[0], (A.hex(), "whirlpool", "2026-11-18 10:00:00.000"))
            for _ in range(2):  # loading an export again changes nothing
                self.assertEqual(types.main(["catalog", "--source", str(source), "--work", str(work)]), 0)
            db = types.connect(work)
            self.assertEqual(db.execute("SELECT txid, type, lists FROM tx ORDER BY txid").fetchall(),
                             [(A, "whirlpool", "whirlpool,whirlpool_1M"), (B, "joinmarket", "joinmarket_all"), (C, "", types.DOUBTFUL)])
            self.assertEqual(types.meta(db, "source")["through"], "2026-11-18")


class Spender(unittest.TestCase):
    def test_candidates_of_a_script_history(self):
        history = [(90, C), (100, A), (100, B), (120, C), (130, B)]
        # Created at 100 by A: catalog transactions (their spends are known) and earlier ones are out.
        self.assertEqual(types.pick_spender(history, 100, {A}), [(100, B), (120, C), (130, B)])
        self.assertEqual(types.pick_spender(history, 100, {A, B}), [(120, C)])
        self.assertEqual(types.pick_spender(history + [(120, C)], 121, {A}), [(130, B)])


class Entities(unittest.TestCase):
    def test_mixed_or_change(self):
        self.assertIn(5000, types.WASABI2_DENOMINATIONS)
        self.assertTrue({6561, 8192, 13122, 20000, 50000, 100_000_000, 2 ** 36} <= types.WASABI2_DENOMINATIONS)
        self.assertFalse({4096, 3 ** 8 * 4, 30000, 2 ** 37} & types.WASABI2_DENOMINATIONS)
        self.assertEqual(types.entity_of("wasabi2", 8192, 1), "wasabi2")           # a denomination, even alone
        self.assertEqual(types.entity_of("wasabi2", 8193, 5), "wasabi2-change")    # equal amounts are not enough
        self.assertEqual(types.entity_of("wasabi1", 10_000_123, 2), "wasabi1")
        self.assertEqual(types.entity_of("joinmarket", 10_000_123, 1), "joinmarket-change")
        self.assertEqual(types.entity_of("whirlpool", 1_000_000, 1), "whirlpool")
        ids = {kind["id"] for kind in types.TYPES}
        self.assertEqual(ids, {p + s for p in types.PROTOCOLS for s in ("-in", "", "-change")} - {"whirlpool-change"})

    def test_export_splits_entrants_mixed_and_change(self):
        outside = bytes([9]) * 32
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            db = types.connect(work)
            # A (Wasabi 2, block 100) spends an outside coin and an output of the untyped C; B remixes A's 8192.
            db.executemany("INSERT INTO tx VALUES (?, ?, '', ?, 2)", [(A, "wasabi2", 100), (B, "wasabi2", 110), (C, "", 90)])
            db.executemany("INSERT INTO out VALUES (?, ?, ?, x'51', ?)",
                           [(A, 0, 8192, 110), (A, 1, 777, 0), (B, 0, 5000, 0), (C, 0, 4000, 100), (C, 1, 6000, 0)])
            db.executemany("INSERT INTO spend VALUES (?, ?, ?)", [(A, 0, B), (C, 0, A)])
            db.execute("INSERT INTO inp VALUES (?, 3, ?, 9000, 80)", (outside, A))
            types.set_meta(db, "tip", [120, "00" * 32])
            types.set_meta(db, "source", dict(file="x", sha256="y", through="2026-11-18"))
            db.commit()
            rest = type("Rest", (), dict(get=lambda self, path: b"00" * 32))()
            self.assertEqual(types.export(db, rest, work), 0)
            with gzip.open(work / "records.csv.gz", "rt", newline="") as stream:
                rows = sorted((r["txid"][:2], r["vout"], r["entity"], r["created"], r["spent"], r["sats"]) for r in csv.DictReader(stream))
            self.assertEqual(rows, [("01", "0", "wasabi2", "100", "110", "8192"), ("01", "1", "wasabi2-change", "100", "", "777"),
                                    ("02", "0", "wasabi2", "110", "", "5000"), ("03", "0", "wasabi2-in", "90", "100", "4000"),
                                    ("09", "3", "wasabi2-in", "80", "100", "9000")])
            info = json.loads((work / "extract.json").read_text())
            self.assertEqual(info["totals"]["wasabi2-in"], dict(records=2, unspent=0))
            self.assertEqual([kind["id"] for kind in info["entities"]], [kind["id"] for kind in types.TYPES])
            db.execute("UPDATE inp SET sats = NULL")
            self.assertEqual(types.export(db, rest, work), 1, "an outside coin without its amount stops the export")


if __name__ == "__main__":
    unittest.main()
