#!/usr/bin/env python3
"""Inference on a hand-built chain: each rule's accept and reject cases, the holdout, and ingest reruns."""
import csv
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import duckdb
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import landscape_owners_infer as infer  # noqa: E402


def events(transactions):
    """Event rows as address_coverage_extract writes them, from (height, index, inputs, outputs)."""
    rows = []
    for height, index, inputs, outputs in transactions:
        txid = hashlib.sha256(f"{height}:{index}".encode()).digest()
        for direction, items in (("in", inputs), ("out", outputs)):
            for item in items:
                address, sats = item if isinstance(item, tuple) else (item, 1000)
                rows.append(dict(height=height, tx_index=index, txid=txid, coinbase=index == 0, direction=direction,
                                 address=address, satoshi=sats))
    return rows


CHAIN = [
    (100, 1, ["X1", "a1"], ["o"]),                      # a1 is spent with ExA's X1
    (100, 2, ["a1", "a2"], ["o"]),                      # and a2 with a1, a second hop
    (100, 3, ["X1", "c"], ["o"]),                       # c is spent with ExA
    (100, 4, ["Y1", "c"], ["o"]),                       # and with ExB: contested
    (100, 5, ["X1", "b1"], ["o"]),                      # b1 joins ExA,
    (100, 6, ["Y1", "b2"], ["o"]),                      # b2 joins ExB,
    (100, 7, ["b1", "b2"], ["o"]),                      # and the two are spent together: both branches are suspect
    (100, 8, ["X1", "j1", "j2"], ["p", "q", "s"]),      # three equal outputs from three addresses: a CoinJoin shape
    (100, 9, ["X1", "X2"], ["o"]),                      # X2 is listed for ExA later than X1
    (101, 1, ["d1", "d2", "d3", "d4", "d5"], ["HUB"]),  # a sweep into ExA's wallet
    (101, 2, ["e1", "e2", "e3", "e4", "e5"], ["HUB", (None, 0)]),     # with a data output
    (101, 3, ["f1", "f2", "f3", "f4", "f5"], ["HUB", (None, 500)]),   # value leaves to a script without an address
    (101, 4, ["g1", "g2", "g3", "g4"], ["HUB"]),        # too few input addresses
    (101, 5, ["h1", "h2", "h3", "h4", "h5"], ["HUB", "u"]),           # also pays someone else
    (102, 1, ["d5"], ["z"]),                            # d5 also spends elsewhere: not only a deposit address
    (103, 1, ["d1", "d2", "d3", "d4", "e1"], ["HEIR"]),  # known sweep sources consolidate into a new wallet
    (103, 2, ["N1", "n2"], ["o"]),                      # n2 is spent with a custodian's address
]
EMPTY = (104, 0, [], ["miner"])                         # a block holding its coinbase transaction and nothing else
LABELS = [("X1", "ExA", "service_disclosure", "2024-01-01"), ("X2", "ExA", "service_disclosure", "2026-06-01"),
          ("HUB", "ExA", "third_party_exact_tag", "2024-01-01"), ("Y1", "ExB", "third_party_exact_tag", "2024-01-01")]


class InferTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        for name, heights in (("one", (100, 101)), ("two", (102, 104))):
            (self.root / name).mkdir()
            pq.write_table(pa.Table.from_pylist(events([tx for tx in (*CHAIN, EMPTY) if heights[0] <= tx[0] <= heights[1]])),
                           self.root / name / f"{heights[0]}-{heights[1]}.parquet")
        with (self.root / "labels.csv").open("w", newline="") as stream:
            csv.writer(stream).writerows([("address", "entity", "evidence_type", "observed_date"), *LABELS])
        (self.root / "negatives.csv").write_text("address,name\nN1,Custodian\n")
        patcher = mock.patch.object(infer, "log")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def ingest(self, db, *folders, extra=()):
        self.assertEqual(infer.main(["ingest", "--db", str(self.root / db), *extra,
                                     *[part for folder in folders for part in ("--events", str(self.root / folder))]]), 0)

    def infer(self, db, out, *extra):
        self.assertEqual(infer.main([
            "infer", "--db", str(self.root / db), "--labels", str(self.root / "labels.csv"), "--negatives",
            str(self.root / "negatives.csv"), "--out", str(self.root / out), "--min-hub-sweeps", "1", "--min-heir-txs", "1",
            "--min-heir-sources", "5", *extra]), 0)
        found = duckdb.sql(f"SELECT address, entity, method, status, hop, seed_tier FROM '{self.root / out / 'claims.parquet'}'").fetchall()
        return {(address, method.removeprefix("onchain_")): (entity, status, hop, tier)
                for address, entity, method, status, hop, tier in found}

    def test_each_rule_accepts_and_rejects(self):
        self.ingest("db", "one", "two")
        claims = self.infer("db", "out")
        common = {address: value for (address, method), value in claims.items() if method == "common_input"}
        self.assertEqual(common["a1"], ("ExA", "accepted", 1, "operator"))
        self.assertEqual(common["a2"], ("ExA", "accepted", 2, "operator"))
        self.assertEqual(common["c"][:2], ("?", "contested"))
        self.assertEqual((common["b1"][:2], common["b2"][:2]), (("ExA", "quarantined"), ("ExB", "quarantined")))
        self.assertEqual(common["n2"][:2], ("!Custodian", "negative"))
        self.assertFalse({"j1", "j2"} & set(common))
        swept = {address: status for (address, method), (_, status, _, _) in claims.items() if method == "deposit_sweep"}
        # d1-d4 and e1 also consolidate into HEIR, which only counts as a sweep once HEIR is inherited
        self.assertEqual({address for address, status in swept.items() if status == "accepted"},
                         {"d1", "d2", "d3", "d4", "e1", "e2", "e3", "e4", "e5"})
        self.assertEqual(swept["d5"], "candidate")
        self.assertFalse({"f1", "g1", "h1"} & set(swept))
        self.assertEqual(claims[("HEIR", "hot_wallet_succession")][:2], ("ExA", "proposed"))
        summary = json.loads((self.root / "out" / "summary.json").read_text())
        self.assertEqual(summary["range"], dict(low=100, high=104, transactions=len(CHAIN)))
        # every transaction but the suspect pair's, d5's own spend and the custodian's, once each
        self.assertEqual(summary["transactions_by_strongest_evidence"],
                         dict(listed=12, onchain_common_input=1, onchain_deposit_sweep=1))

    def test_hidden_seeds_are_not_used_and_judge_the_claims(self):
        self.ingest("db", "one", "two")
        claims = self.infer("db", "out", "--seeds-before", "2025-01-01")
        self.assertEqual(claims[("X2", "common_input")][:3], ("ExA", "accepted", 1))
        validation = json.loads((self.root / "out" / "validation.json").read_text())
        self.assertEqual(validation["holdout"]["hidden"], 1)
        self.assertEqual([(row["method"], row["entity"], row["same"], row["other"]) for row in validation["agreement"]],
                         [("onchain_common_input", "ExA", 1, 0), ("onchain_common_input", "all", 1, 0)])
        self.assertEqual(validation["hidden_spent_with_another_address"], {"ExA": 1})
        everything = self.infer("db", "hidden", "--holdout-share", "1")
        self.assertEqual({entity for entity, _, _, _ in everything.values()}, {"!Custodian"})

    def test_ingest_in_steps_reruns_and_reorganisations_match_one_pass(self):
        self.ingest("whole", "one", "two")
        self.ingest("steps", "one")
        self.ingest("steps", "one", "two")
        self.ingest("steps", "one", "two")
        self.ingest("steps", "one", "two", extra=("--replace-from", "103"))
        self.assertEqual(self.infer("whole", "a"), self.infer("steps", "b"))
        con = duckdb.connect(str(self.root / "steps"), read_only=True)
        self.assertEqual(con.execute("SELECT count(*), min(low), max(high) FROM files").fetchone(), (2, 100, 104))
        self.assertEqual(con.execute("SELECT count(*) FROM txs").fetchone()[0], len(CHAIN))
        # every input of the transactions spending from two or more addresses, but for the CoinJoin shape
        self.assertEqual(con.execute("SELECT count(*), count(DISTINCT tx_key) FROM cospent").fetchone(), (47, 15))


if __name__ == "__main__":
    unittest.main()
