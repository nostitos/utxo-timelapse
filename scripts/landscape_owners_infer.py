#!/usr/bin/env python3
"""Exchange addresses inferred from the chain, for research (docs/landscape-owner-discovery-plan.md).

  ingest    event Parquet files written by address_coverage_extract.py -> one DuckDB file, once per file
  infer     common-input ownership, deposit sweeps and hot-wallet succession, seeded by the label catalog
  balances  confirmed balance of chosen claims, from Fulcrum
  compare   WalletExplorer's wallet name for chosen claims, as an outside opinion
  accept    a label supplement for the claims a person accepted, each with its witness transaction

Claims are evidence of a different kind from a published list. They are written beside the catalog, and
only the ones a person names to accept reach it, as their own evidence type. Python 3.10+ with DuckDB.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import json
import math
import re
import resource
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import duckdb

METHODS = ("onchain_common_input", "onchain_deposit_sweep", "onchain_hot_wallet_succession")
CONTESTED = "?"   # reached from two entities at once: never claimed, and it blocks every transaction it funds
NEGATIVE = "!"    # prefix of a name that must never be claimed, such as a custodian shared by exchanges


def log(message: str) -> None:
    print(f"{dt.datetime.now():%H:%M:%S} {message}", flush=True)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def wilson_low(good: int, total: int, z: float = 1.96) -> float | None:
    """Lower end of the 95% Wilson interval of good/total."""
    if not total:
        return None
    p = good / total
    return (p + z * z / (2 * total) - z * math.sqrt(p * (1 - p) / total + z * z / (4 * total * total))) / (1 + z * z / total)


def settings(con, args) -> None:
    con.execute(f"SET memory_limit='{args.memory}'")
    con.execute(f"SET threads={args.threads}")
    con.execute("SET preserve_insertion_order=false")
    if args.temp:
        args.temp.mkdir(parents=True, exist_ok=True)
        con.execute(f"SET temp_directory='{args.temp}'")
        con.execute(f"SET max_temp_directory_size='{args.max_temp}'")


# --- ingest -----------------------------------------------------------------------------------

SCHEMA = """
CREATE TABLE IF NOT EXISTS files(name VARCHAR PRIMARY KEY, bytes BIGINT, low UINTEGER, high UINTEGER, events BIGINT);
-- one row per non-coinbase transaction and address: how often and for how much it was spent from and paid
CREATE TABLE IF NOT EXISTS roles(tx_key UBIGINT, address VARCHAR, n_in UINTEGER, n_out UINTEGER, sats_in BIGINT, sats_out BIGINT);
-- loose: value paid to a script without an address; equal3: three or more outputs of one positive amount
CREATE TABLE IF NOT EXISTS txs(tx_key UBIGINT, txid BLOB, in_addrs UINTEGER, out_addrs UINTEGER, loose BOOLEAN, equal3 BOOLEAN);
"""


def ingest(args) -> int:
    """Add event files the database lacks. tx_key is height << 32 | index in block, as in address_coverage_analyze."""
    con = duckdb.connect(str(args.db))
    settings(con, args)
    con.execute(SCHEMA)
    if args.replace_from is not None:  # a reorganisation: drop every file reaching that height, whole
        low = con.execute("SELECT min(low) FROM files WHERE high >= ?", [args.replace_from]).fetchone()[0]
        if low is not None:
            for table in ("roles", "txs"):
                con.execute(f"DELETE FROM {table} WHERE tx_key >= ?", [low << 32])
            con.execute("DELETE FROM files WHERE low >= ?", [low])
            log(f"dropped everything from block {low}")
    known = dict(con.execute("SELECT name, bytes FROM files").fetchall())
    added = 0
    for path in sorted(path for folder in args.events for path in Path(folder).glob("*.parquet")):
        size = path.stat().st_size
        if path.name in known:
            if known[path.name] != size:
                raise SystemExit(f"{path.name} changed since it was ingested; rerun with --replace-from its first block")
            continue
        started = time.time()
        con.execute("BEGIN")
        con.execute("""CREATE OR REPLACE TEMP TABLE f AS SELECT (height::UBIGINT << 32) | tx_index AS tx_key, txid,
            direction = 'in' AS spent, nullif(address, '') AS address, satoshi FROM read_parquet(?) WHERE NOT coinbase""",
                    [str(path)])
        # the block range comes from every row: a block can hold a coinbase transaction and nothing else
        low, high = con.execute("SELECT min(height), max(height) FROM read_parquet(?)", [str(path)]).fetchone()
        events = con.execute("SELECT count(*) FROM f").fetchone()[0]
        con.execute("""INSERT INTO roles SELECT tx_key, address, count(*) FILTER (spent), count(*) FILTER (NOT spent),
            coalesce(sum(satoshi) FILTER (spent), 0), coalesce(sum(satoshi) FILTER (NOT spent), 0)
            FROM f WHERE address IS NOT NULL GROUP BY tx_key, address ORDER BY tx_key""")
        con.execute("""INSERT INTO txs SELECT a.*, e.tx_key IS NOT NULL FROM (
              SELECT tx_key, any_value(txid), count(DISTINCT address) FILTER (spent), count(DISTINCT address) FILTER (NOT spent),
                     coalesce(bool_or(NOT spent AND address IS NULL AND satoshi > 0), false) FROM f GROUP BY tx_key) a
            LEFT JOIN (SELECT DISTINCT tx_key FROM (SELECT tx_key FROM f WHERE NOT spent AND satoshi > 0
                       GROUP BY tx_key, satoshi HAVING count(*) >= 3)) e USING (tx_key) ORDER BY a.tx_key""")
        con.execute("INSERT INTO files VALUES (?, ?, ?, ?, ?)", [path.name, size, low, high, events])
        con.execute("COMMIT")
        added += 1
        log(f"{path.name}: {events} events, blocks {low}-{high}, {time.time() - started:.1f} s")
    spans = con.execute("SELECT low, high FROM files ORDER BY low").fetchall()
    for (_, high), (low, _) in zip(spans, spans[1:]):
        if low != high + 1:
            raise SystemExit(f"blocks {high + 1} to {low - 1} are missing or held twice")
    if added or args.replace_from is not None or not con.execute("SELECT count(*) FROM duckdb_tables() WHERE table_name = 'cospent'").fetchone()[0]:
        # The inputs common-input ownership may use: spent with another address, outside a CoinJoin shape (three
        # or more input addresses and three or more equal outputs). A twelfth of roles, so each round reads little.
        con.execute("""CREATE OR REPLACE TABLE cospent AS SELECT r.tx_key, r.address FROM roles r JOIN txs x USING (tx_key)
            WHERE r.n_in > 0 AND x.in_addrs >= 2 AND NOT (x.equal3 AND x.in_addrs >= 3)""")
    log(f"{added} files added; {len(spans)} held, blocks {spans[0][0]}-{spans[-1][1]}" if spans else "no files")
    return 0


# --- infer ------------------------------------------------------------------------------------

def sweeps(con, name: str, lab: str, args) -> None:
    """Table name: addresses outside lab spent into a transaction that pays only one entity's lab addresses
    from at least args.min_inputs input addresses. ok when every spend of the address in the range was such a
    sweep for that one entity and one of its sweeps paid a wallet that args.min_hub_sweeps sweeps paid."""
    con.execute(f"""CREATE OR REPLACE TEMP TABLE paid AS SELECT r.tx_key, min(l.entity) entity, count(DISTINCT l.entity) n,
        count(*) labelled FROM r JOIN {lab} l USING (address) WHERE r.n_out > 0 GROUP BY r.tx_key""")
    con.execute(f"""CREATE OR REPLACE TEMP TABLE sweep AS SELECT p.tx_key, p.entity FROM paid p JOIN x USING (tx_key)
        WHERE p.n = 1 AND p.labelled = x.out_addrs AND NOT x.loose AND x.in_addrs >= {args.min_inputs}""")
    con.execute("CREATE OR REPLACE TEMP TABLE sr AS SELECT r.tx_key, r.address, r.n_in, r.n_out FROM r SEMI JOIN sweep USING (tx_key)")
    con.execute(f"""DELETE FROM sweep WHERE tx_key IN (SELECT sr.tx_key FROM sr JOIN sweep s USING (tx_key)
        JOIN {lab} l USING (address) WHERE sr.n_in > 0 AND l.entity <> s.entity)""")
    con.execute("""CREATE OR REPLACE TEMP TABLE hub AS SELECT sr.address, count(*) sweeps FROM sr JOIN sweep USING (tx_key)
        WHERE sr.n_out > 0 GROUP BY sr.address""")
    con.execute("""CREATE OR REPLACE TEMP TABLE sweep_hub AS SELECT sr.tx_key, max(h.sweeps) hub_sweeps,
        arg_max(h.address, h.sweeps) hub FROM sr JOIN sweep USING (tx_key) JOIN hub h USING (address)
        WHERE sr.n_out > 0 GROUP BY sr.tx_key""")
    con.execute(f"""CREATE OR REPLACE TEMP TABLE swept AS SELECT sr.address, min(s.entity) entity, count(DISTINCT s.entity) n,
        count(*) sweeps, min(sr.tx_key) via_tx, max(h.hub_sweeps) hub_sweeps, arg_max(h.hub, h.hub_sweeps) hub
        FROM sr JOIN sweep s USING (tx_key) JOIN sweep_hub h USING (tx_key) ANTI JOIN {lab} USING (address)
        WHERE sr.n_in > 0 GROUP BY sr.address""")
    con.execute(f"""CREATE OR REPLACE TEMP TABLE {name} AS SELECT s.*, p.spends,
        s.n = 1 AND p.spends = s.sweeps AND s.hub_sweeps >= {args.min_hub_sweeps} AS ok FROM swept s JOIN (
          SELECT address, count(*) spends FROM r SEMI JOIN swept USING (address) WHERE n_in > 0 GROUP BY address) p
        USING (address)""")


def infer(args) -> int:
    started = time.time()
    args.out.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect()
    settings(con, args)
    con.execute(f"ATTACH '{args.db}' AS chain (READ_ONLY)")
    files = con.execute("SELECT name, bytes, low, high, events FROM chain.files ORDER BY low").fetchall()
    low = max(args.start if args.start is not None else 0, files[0][2])
    high = min(args.end if args.end is not None else 1 << 31, files[-1][3])
    bounds = f"tx_key >= {low << 32} AND tx_key < {(high + 1) << 32}"
    con.execute(f"CREATE TEMP VIEW r AS SELECT * FROM chain.roles WHERE {bounds}")
    con.execute(f"CREATE TEMP VIEW x AS SELECT * FROM chain.txs WHERE {bounds}")
    con.execute(f"CREATE TEMP VIEW c AS SELECT * FROM chain.cospent WHERE {bounds}")
    stages, counts = [], {}

    def stage(name: str) -> None:
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        stages.append(dict(stage=name, seconds=round(time.time() - started, 1),
                           peak_rss_mb=round(peak / (1 << 20 if sys.platform == "darwin" else 1 << 10))))
        log(f"{name}: {stages[-1]['seconds']} s, peak {stages[-1]['peak_rss_mb']} MB")

    def rows(sql: str) -> list[dict]:
        cursor = con.execute(sql)
        names = [column[0] for column in cursor.description]
        return [dict(zip(names, row)) for row in cursor.fetchall()]

    # Seeds: one entity per address (the resolved catalog), its tier and the first date a source named it.
    con.execute("""CREATE TEMP TABLE seed AS SELECT address, any_value(entity) entity,
        CASE WHEN bool_or(evidence_type LIKE 'service_disclosure%') THEN 'operator' ELSE 'reported' END tier,
        min(observed_date) first_observed FROM read_csv(?, all_varchar=true, header=true)
        GROUP BY address HAVING count(DISTINCT entity) = 1""", [str(args.labels)])
    if args.negatives:
        con.execute("""CREATE TEMP TABLE negative AS SELECT address, any_value(name) AS name
            FROM read_csv(?, all_varchar=true, header=true) GROUP BY address""", [str(args.negatives)])
        con.execute("DELETE FROM seed WHERE address IN (SELECT address FROM negative)")
        con.execute(f"INSERT INTO seed SELECT address, '{NEGATIVE}' || name, 'negative', NULL FROM negative")
    hide = ("false" if args.holdout_share is None else
            f"('0x' || substr(md5(address), 1, 8))::UINTEGER % 1000 < {int(args.holdout_share * 1000)}")
    if args.seeds_before:
        hide = f"({hide} OR first_observed > '{args.seeds_before}')"
    con.execute(f"CREATE TEMP TABLE hidden AS SELECT * FROM seed WHERE tier <> 'negative' AND {hide}")
    con.execute("DELETE FROM seed WHERE address IN (SELECT address FROM hidden)")
    counts["seeds"], counts["hidden"] = (con.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in ("seed", "hidden"))
    counts["transactions"] = con.execute("SELECT count(*) FROM x").fetchone()[0]
    stage("seeds")

    # Common input: an unlabelled address spent together with one entity's addresses joins that entity.
    con.execute("""CREATE TEMP TABLE own AS SELECT address, entity, 0::UTINYINT hop, NULL::UBIGINT via_tx,
        NULL::VARCHAR via_address, NULL::VARCHAR root, address AS seed FROM seed""")
    per_hop = []
    for hop in range(1, args.hops + 1):
        con.execute("""CREATE OR REPLACE TEMP TABLE t AS SELECT c.tx_key, min(o.entity) entity, min(o.address) via
            FROM c JOIN own o USING (address) GROUP BY c.tx_key
            HAVING count(DISTINCT o.entity) = 1 AND min(o.entity) <> ?""", [CONTESTED])
        con.execute(f"""INSERT INTO own SELECT n.address, n.entity, {hop}, n.via_tx, n.via,
              CASE WHEN {hop} = 1 THEN n.address ELSE p.root END, p.seed
            FROM (SELECT c.address, CASE WHEN count(DISTINCT t.entity) = 1 THEN min(t.entity) ELSE '{CONTESTED}' END entity,
                         min(t.tx_key) via_tx, arg_min(t.via, t.tx_key) via
                  FROM c JOIN t USING (tx_key) ANTI JOIN own USING (address) GROUP BY c.address) n
            JOIN own p ON p.address = n.via""")
        added, contested = con.execute(f"SELECT count(*), count(*) FILTER (entity = '{CONTESTED}') FROM own WHERE hop = {hop}").fetchone()
        per_hop.append(dict(hop=hop, addresses=added, contested=contested))
        stage(f"common input hop {hop}: {added} addresses, {contested} contested")
        if not added:
            break
    counts["hops"] = per_hop
    # Contradictions: a transaction spending two entities' addresses, or one spending a contested address.
    # Every inferred address in one is suspect, and so is the branch it came through, from its first hop on.
    con.execute("""CREATE TEMP TABLE mixed AS SELECT c.tx_key, list(DISTINCT o.entity ORDER BY o.entity) entities
        FROM c JOIN own o USING (address) GROUP BY c.tx_key HAVING count(DISTINCT o.entity) > 1""")
    con.execute("""CREATE TEMP TABLE bad_root AS SELECT DISTINCT o.root FROM c JOIN mixed USING (tx_key)
        JOIN own o USING (address) WHERE o.hop > 0 AND o.root IS NOT NULL""")
    con.execute(f"""CREATE TEMP TABLE lab AS SELECT address, entity FROM own
        WHERE entity <> '{CONTESTED}' AND (hop = 0 OR root NOT IN (SELECT root FROM bad_root))""")
    counts["mixed_transactions"] = con.execute("SELECT count(*) FROM mixed").fetchone()[0]
    counts["quarantined_branches"] = con.execute("SELECT count(*) FROM bad_root").fetchone()[0]
    stage("contradictions")

    # Deposit sweeps into known wallets, then wallets that inherit an entity's sweeps, then sweeps into those.
    sweeps(con, "first_sweeps", "lab", args)
    stage("deposit sweeps")
    con.execute("""CREATE TEMP TABLE src AS SELECT address, entity FROM lab
        UNION ALL SELECT address, entity FROM first_sweeps WHERE n = 1""")
    con.execute(f"""CREATE TEMP TABLE cons AS SELECT c.tx_key, min(s.entity) entity, count(*) sources
        FROM c JOIN src s USING (address) GROUP BY c.tx_key
        HAVING count(DISTINCT s.entity) = 1 AND count(*) >= {args.min_inputs}""")
    # Whom each consolidation mainly pays: an exchange that funds withdrawals from many of its addresses pays
    # its customers this way too, but a customer rarely takes half of the transaction.
    con.execute("""CREATE TEMP TABLE cr AS SELECT tx_key, address, sats_out FROM (
          SELECT r.tx_key, r.address, r.sats_out, sum(r.sats_out) OVER (PARTITION BY r.tx_key) total
          FROM r SEMI JOIN cons USING (tx_key) WHERE r.n_out > 0) WHERE 2 * sats_out >= total""")
    con.execute("""CREATE TEMP TABLE heir_all AS SELECT r.address, k.entity, count(*) txs, min(r.tx_key) first_tx,
        max(r.tx_key) last_tx, sum(r.sats_out) sats_out FROM cr r JOIN cons k USING (tx_key) ANTI JOIN src USING (address)
        GROUP BY r.address, k.entity""")
    con.execute(f"""CREATE TEMP TABLE heir AS SELECT h.address, h.entity, h.txs, h.first_tx, h.last_tx, h.sats_out,
          h.purity, d.sources, d.sources >= {args.min_heir_sources} AND h.purity >= {args.min_heir_purity} AS ok
        FROM (SELECT *, txs / sum(txs) OVER (PARTITION BY address) AS purity FROM heir_all) h JOIN (
          SELECT h.address, h.entity, count(DISTINCT i.address) sources FROM heir_all h
          JOIN cr o ON o.address = h.address JOIN cons k ON k.tx_key = o.tx_key AND k.entity = h.entity
          JOIN c i ON i.tx_key = k.tx_key SEMI JOIN src ON src.address = i.address
          WHERE h.txs >= {args.min_heir_txs} GROUP BY h.address, h.entity) d USING (address, entity)""")
    stage("hot-wallet succession")
    con.execute(f"CREATE TEMP TABLE lab2 AS SELECT * FROM lab UNION ALL SELECT address, entity FROM heir WHERE ok AND entity NOT LIKE '{NEGATIVE}%'")
    if con.execute("SELECT count(*) FROM lab2").fetchone() == con.execute("SELECT count(*) FROM lab").fetchone():
        con.execute("CREATE TEMP TABLE final_sweeps AS SELECT * FROM first_sweeps")
    else:
        sweeps(con, "final_sweeps", "lab2", args)
    stage("deposit sweeps with inherited wallets")

    # Claims, each with the transaction that links it and what it did in the range.
    con.execute(f"""CREATE TEMP TABLE claim AS SELECT * REPLACE (
          CASE WHEN entity LIKE '{NEGATIVE}%' THEN 'negative' ELSE status END AS status) FROM (
        SELECT o.address, o.entity, '{METHODS[0]}' AS method, o.hop::INTEGER AS hop,
               CASE WHEN o.entity = '{CONTESTED}' THEN 'contested' WHEN o.root IN (SELECT root FROM bad_root) THEN 'quarantined'
                    ELSE 'accepted' END AS status, o.via_tx, o.via_address, o.seed, s.tier seed_tier, NULL::BIGINT strength
        FROM own o LEFT JOIN seed s ON s.address = o.seed WHERE o.hop > 0
        UNION ALL SELECT address, entity, '{METHODS[1]}', NULL, CASE WHEN ok THEN 'accepted' ELSE 'candidate' END, via_tx, hub,
               NULL, CASE WHEN hub IN (SELECT address FROM heir WHERE ok) THEN 'inherited wallet' END, hub_sweeps FROM final_sweeps
        UNION ALL SELECT address, entity, '{METHODS[2]}', NULL, CASE WHEN ok THEN 'proposed' ELSE 'candidate' END, first_tx, NULL,
               NULL, NULL, sources FROM heir)""")
    con.execute("""CREATE TEMP TABLE activity AS SELECT r.address, count(*) txs, count(*) FILTER (r.n_in > 0) spend_txs,
        min(r.tx_key >> 32) first_height, max(r.tx_key >> 32) last_height, sum(r.sats_in) sats_spent, sum(r.sats_out) sats_received
        FROM r SEMI JOIN claim USING (address) GROUP BY r.address""")
    con.execute("""CREATE TEMP TABLE witness AS SELECT tx_key, lower(hex(txid)) txid FROM x SEMI JOIN claim ON claim.via_tx = x.tx_key""")
    con.execute(f"""COPY (SELECT c.address, c.entity, c.method, c.status, c.hop, c.seed_tier, c.seed seed_address, c.via_address,
          w.txid witness_txid, c.via_tx >> 32 witness_height, c.strength, a.txs, a.spend_txs, a.first_height, a.last_height,
          a.sats_spent, a.sats_received FROM claim c JOIN activity a USING (address) LEFT JOIN witness w ON w.tx_key = c.via_tx
        ORDER BY c.entity, c.method, a.sats_received DESC) TO '{args.out / "claims.parquet"}' (FORMAT parquet, COMPRESSION zstd)""")
    stage("claims")

    # Coverage: each transaction counts once, for the strongest evidence that touches it.
    con.execute(f"""CREATE TEMP TABLE lit AS SELECT address, entity, 0 AS level FROM seed WHERE tier <> 'negative'
        UNION ALL SELECT address, entity, CASE method WHEN '{METHODS[0]}' THEN 1 WHEN '{METHODS[1]}' THEN 2 ELSE 3 END
        FROM claim WHERE status IN ('accepted', 'proposed')""")
    if args.entities:  # the catalog also names pools, gambling sites and markets: they seed and contradict, but are not counted
        wanted = [line.strip() for line in args.entities.read_text().splitlines() if line.strip()]
        con.execute("DELETE FROM lit WHERE entity NOT IN (SELECT unnest(?))", [wanted])
    con.execute("""CREATE TEMP TABLE touched AS SELECT r.tx_key, l.entity, min(l.level) AS level FROM r JOIN lit l USING (address)
        GROUP BY r.tx_key, l.entity""")
    levels = ("listed",) + METHODS
    summary = dict(
        range=dict(low=low, high=high, transactions=counts["transactions"]),
        transactions_by_strongest_evidence={levels[level]: n for level, n in con.execute(
            "SELECT level, count(*) FROM (SELECT tx_key, min(level) AS level FROM touched GROUP BY tx_key) GROUP BY level ORDER BY level").fetchall()},
        entities=rows(f"""SELECT t.entity, t.level, t.transactions, a.addresses, a.sats_spent, a.sats_received FROM
            (SELECT entity, level, count(*) transactions FROM touched GROUP BY entity, level) t JOIN
            (SELECT l.entity, l.level, count(DISTINCT r.address) addresses, sum(r.sats_in) sats_spent, sum(r.sats_out) sats_received
             FROM r JOIN lit l USING (address) GROUP BY l.entity, l.level) a USING (entity, level)
            ORDER BY t.transactions DESC"""),
        claims=rows("SELECT method, status, count(*) addresses, count(DISTINCT entity) entities FROM claim GROUP BY method, status ORDER BY method, status"))
    for row in summary["entities"]:
        row["evidence"] = levels[row.pop("level")]
    stage("coverage")
    (args.out / "summary.json").write_text(json.dumps(summary, indent=1))
    con.execute(f"""COPY (SELECT h.*, lower(hex(w.txid)) first_txid, h.first_tx >> 32 first_height, h.last_tx >> 32 last_height
        FROM heir h LEFT JOIN x w ON w.tx_key = h.first_tx ORDER BY h.sources DESC) TO '{args.out / "heirs.csv"}' (HEADER)""")
    con.execute(f"""COPY (SELECT m.entities, count(*) transactions, lower(hex(any_value(w.txid))) example_txid
        FROM mixed m JOIN x w USING (tx_key) GROUP BY m.entities ORDER BY transactions DESC) TO '{args.out / "mixed.csv"}' (HEADER)""")

    validation = None
    if counts["hidden"]:  # what the hidden labels say about the claims made without them
        found = rows("""SELECT c.method, c.status, c.hop, h.entity truth, c.entity claimed, h.tier, count(*) addresses
            FROM claim c JOIN hidden h USING (address) GROUP BY ALL""")
        groups = {}
        for row in found:
            for key in ((row["method"], row["status"], "all"), (row["method"], row["status"], row["truth"])):
                group = groups.setdefault(key, dict(same=0, other=0))
                group["same" if row["claimed"] == row["truth"] else "other"] += row["addresses"]
        eligible = dict(con.execute("""SELECT h.entity, count(DISTINCT h.address) FROM c JOIN hidden h USING (address)
            GROUP BY h.entity""").fetchall())
        validation = dict(
            holdout=dict(share=args.holdout_share, seeds_before=args.seeds_before, hidden=counts["hidden"], seeds=counts["seeds"]),
            note=("Agreement among claims that a hidden label can judge. A claim no hidden label names is unknown, "
                  "not right; addresses of one cluster are not independent cases."),
            agreement=[dict(method=method, status=status, entity=entity, **group,
                            precision=group["same"] / (group["same"] + group["other"]),
                            wilson_low_95=wilson_low(group["same"], group["same"] + group["other"]))
                       for (method, status, entity), group in sorted(groups.items())],
            hidden_spent_with_another_address=eligible, detail=found)
        (args.out / "validation.json").write_text(json.dumps(validation, indent=1, default=str))
        stage("validation")
    (args.out / "run.json").write_text(json.dumps(dict(
        created=dt.datetime.now(dt.timezone.utc).isoformat(), script_sha256=sha256(Path(__file__)), duckdb=duckdb.__version__,
        arguments={key: str(value) if isinstance(value, Path) else value for key, value in vars(args).items() if key != "run"},
        labels_sha256=sha256(args.labels), negatives_sha256=sha256(args.negatives) if args.negatives else None,
        database=dict(path=str(args.db), files=len(files), low=files[0][2], high=files[-1][3],
                      events=sum(row[4] for row in files),
                      files_sha256=hashlib.sha256(json.dumps(files).encode()).hexdigest()),
        counts=counts, stages=stages), indent=1))
    log(f"claims: {summary['claims']}")
    return 0


# --- balances ---------------------------------------------------------------------------------

def balances(args) -> int:
    """Confirmed and unconfirmed sats of each address in a CSV with an address column, from Fulcrum."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import address_coverage_labels as labels
    import landscape_owners as owners
    client = owners.Fulcrum(args.fulcrum)
    tip = client.tip()
    with args.addresses.open(newline="") as stream:
        wanted = list(csv.DictReader(stream))
    with args.out.open("w", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(["address", "confirmed_sats", "unconfirmed_sats", "tip"])
        for number, row in enumerate(wanted, 1):
            reply = client.call("blockchain.scripthash.get_balance", owners.scripthash(labels.address_script(row["address"])))
            writer.writerow([row["address"], reply["confirmed"], reply["unconfirmed"], tip[0]])
            if number % 1000 == 0:
                log(f"{number}/{len(wanted)} balances")
    log(f"{len(wanted)} balances at block {tip[0]}")
    return 0


def compare(args) -> int:
    """WalletExplorer's wallet name for each address in a CSV with address and entity columns, one request a
    second. Its wallets are common-input clusters named mostly before 2016, so the same name is outside
    support for a claim, another name contradicts it, and no name says nothing."""
    def plain(name: str) -> str:
        return re.sub(r"[^a-z0-9]", "", name.lower().split(".")[0])

    with args.addresses.open(newline="") as stream:
        wanted = list(csv.DictReader(stream))
    with args.out.open("w", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(["address", "entity", "wallet_label", "wallet_id", "verdict"])
        for number, row in enumerate(wanted, 1):
            time.sleep(1.1)
            url = "https://www.walletexplorer.com/api/1/address-lookup?" + urllib.parse.urlencode(
                dict(address=row["address"], caller="utxo-timelapse-research"))
            request = urllib.request.Request(url, headers={"User-Agent": "utxo-landscape-owners/1"})
            with urllib.request.urlopen(request, timeout=30) as response:  # a 429 stops the run: the site asks for it
                reply = json.load(response)
            label = reply.get("label") or ""
            verdict = "unnamed" if not label else "same" if plain(label) == plain(row["entity"]) else "other"
            writer.writerow([row["address"], row["entity"], label, reply.get("wallet_id", ""), verdict])
            if number % 100 == 0:
                log(f"{number}/{len(wanted)} looked up")
    return 0


WHY = {METHODS[0]: "it is spent together with addresses attributed to {entity}, {hop} links from a listed one",
       METHODS[1]: "every spend of it is a sweep into {entity}'s wallets, {strength} sweeps into the busiest",
       METHODS[2]: "{strength} addresses attributed to {entity} consolidate into it"}


def accept(args) -> int:
    """A label supplement (address_coverage_labels.load_supplement) for accepted claims: the addresses named,
    and those of an earlier supplement (--carry) that this run still claims for the same entity. Each one's
    witness transaction is archived from a public explorer and checked against its txid."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import address_coverage_labels as labels
    import landscape_owners as owners
    import landscape_owners_sources as sources
    run = json.loads(args.manifest.read_text())
    low = run["arguments"].get("start") or run["database"]["low"]
    high = run["arguments"].get("end") or run["database"]["high"]
    carried = {row["address"]: row["entity"] for row in labels.load_supplement(args.carry)[0]} if args.carry else {}
    wanted = list(dict.fromkeys([*args.address, *carried]))
    cursor = duckdb.connect().execute("""SELECT * FROM read_parquet(?) WHERE status IN ('accepted', 'proposed')
        AND address IN (SELECT unnest(?))""", [str(args.claims), wanted])
    names = [column[0] for column in cursor.description]
    claims = {}
    for values in cursor.fetchall():
        claim = dict(zip(names, values))
        if carried.get(claim["address"], claim["entity"]) == claim["entity"]:
            claims.setdefault(claim["address"], []).append(claim)
    args.out.mkdir(parents=True, exist_ok=True)
    rows, archived, dropped = [], [], []
    for address in wanted:
        if len(claims.get(address, [])) != 1:
            if address in args.address:
                raise SystemExit(f"{address}: {len(claims.get(address, []))} accepted or proposed claims; accept needs exactly one")
            dropped.append(dict(address=address, entity=carried[address], reason="this run no longer claims it"))
            continue
        claim = claims[address][0]
        txid = claim["witness_txid"]
        url, path = f"https://mempool.space/api/tx/{txid}/hex", args.out / f"{txid}.hex"
        if not path.exists() and sources.http_get(url, path)[0] != 200:
            raise SystemExit(f"{url} is not available")
        if owners.parse_tx(bytes.fromhex(path.read_text().strip()))[0] != txid:
            raise SystemExit(f"{path} is not transaction {txid}")
        rows.append(dict(
            address=address, entity=claim["entity"], source=url, observed_date=run["created"][:10],
            confidence="inferred_onchain", evidence_type=claim["method"], historical_note=(
                f"Inferred from the chain and accepted on review; no list names it. In blocks {low} to {high} "
                + WHY[claim["method"]].format(**claim) + f"; witness transaction {txid} at block {claim['witness_height']}. "
                "An inference is not proof of control, least of all outside those blocks.")))
        archived.append(dict(
            url=url, local_path=path.name, sha256=labels.sha256(path), bytes=path.stat().st_size,
            fetched_at=dt.datetime.fromtimestamp(path.stat().st_mtime, dt.timezone.utc).isoformat(),
            license="Bitcoin block chain data, as mempool.space serves it", observed=run["created"][:10],
            claim={key: claim[key] for key in ("address", "entity", "method", "status", "hop", "seed_tier", "seed_address",
                                               "via_address", "strength", "txs", "first_height", "last_height",
                                               "sats_spent", "sats_received")}))
    labels.write_csv(args.out / "inferred_labels.csv", rows)
    sources.write_json(args.out / "inferred_supplement.json", dict(
        source_id="inferred", adapter="landscape_owners_infer accept", labels_csv="inferred_labels.csv",
        labels_sha256=labels.sha256(args.out / "inferred_labels.csv"), sources=archived, dropped=dropped,
        inference={key: run[key] for key in ("created", "script_sha256", "labels_sha256", "negatives_sha256", "database", "arguments")},
        counts=dict(unique_addresses=len(rows), dropped=len(dropped)), generated_at=sources.now(),
        policy=("Addresses a person accepted from the on-chain inference (docs/landscape-owner-inference.md). They "
                "enter the extended catalog as their own evidence type and never against a published label.")))
    log(f"{len(rows)} accepted, {len(dropped)} no longer claimed; wrote {args.out / 'inferred_supplement.json'}")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)

    def engine(command):
        command.add_argument("--db", type=Path, required=True, help="DuckDB file holding the ingested events")
        command.add_argument("--memory", default="8GB")
        command.add_argument("--threads", type=int, default=2)
        command.add_argument("--temp", type=Path, help="spill directory")
        command.add_argument("--max-temp", default="32GiB")

    one = commands.add_parser("ingest", help="add event Parquet files to the database")
    engine(one)
    one.add_argument("--events", type=Path, action="append", required=True, help="folder of event Parquet files (repeatable)")
    one.add_argument("--replace-from", type=int, help="first drop every file that reaches this block (reorganisation)")
    one.set_defaults(run=ingest)
    two = commands.add_parser("infer", help="infer addresses from the catalog's seeds")
    engine(two)
    two.add_argument("--labels", type=Path, required=True, help="the catalog's labels_extended_resolved.csv")
    two.add_argument("--negatives", type=Path, help="CSV of address,name never to claim (custodians)")
    two.add_argument("--entities", type=Path, help="catalog entity names, one a line, that the coverage summary counts")
    two.add_argument("--out", type=Path, required=True)
    two.add_argument("--start", type=int, help="first block (default: the first ingested)")
    two.add_argument("--end", type=int, help="last block (default: the last ingested)")
    two.add_argument("--hops", type=int, default=8, help="most rounds of common-input expansion")
    two.add_argument("--min-inputs", type=int, default=5, help="input addresses that make a sweep")
    two.add_argument("--min-hub-sweeps", type=int, default=20, help="sweeps a wallet must receive to count as a sweep target")
    two.add_argument("--min-heir-txs", type=int, default=20)
    two.add_argument("--min-heir-sources", type=int, default=1000, help="known source addresses that make a wallet an heir")
    two.add_argument("--min-heir-purity", type=float, default=0.99)
    two.add_argument("--holdout-share", type=float, help="hide this share of the seeds and judge the claims by them")
    two.add_argument("--seeds-before", help="hide seeds first named after this ISO date and judge the claims by them")
    two.set_defaults(run=infer)
    three = commands.add_parser("balances", help="Fulcrum balances of the addresses in a CSV")
    three.add_argument("--addresses", type=Path, required=True)
    three.add_argument("--fulcrum", default="192.168.8.234:50002")
    three.add_argument("--out", type=Path, required=True)
    three.set_defaults(run=balances)
    four = commands.add_parser("compare", help="WalletExplorer wallet names of the addresses in a CSV")
    four.add_argument("--addresses", type=Path, required=True)
    four.add_argument("--out", type=Path, required=True)
    four.set_defaults(run=compare)
    five = commands.add_parser("accept", help="a label supplement for the claims a person accepted")
    five.add_argument("--claims", type=Path, required=True, help="a run's claims.parquet")
    five.add_argument("--run", dest="manifest", type=Path, required=True, help="that run's run.json")
    five.add_argument("--address", action="append", default=[], help="an address to accept (repeatable)")
    five.add_argument("--carry", type=Path, help="an earlier inferred_supplement.json whose addresses stay while still claimed")
    five.add_argument("--out", type=Path, required=True, help="the supplement's folder, such as labels-<date>/research/inferred")
    five.set_defaults(run=accept)
    args = parser.parse_args(argv)
    return args.run(args)


if __name__ == "__main__":
    raise SystemExit(main())
