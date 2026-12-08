#!/usr/bin/env python3
"""Type highlight data for the 3D landscape (docs/landscape-types.md): the coins of coinjoin
transactions by protocol, split into new entrants (the outside coins a coinjoin spends), mixed
outputs (equal amounts or standard denominations, which remix) and change.

  catalog  the CRoCS CoinJoin dataset's offline exports (one zip per protocol) -> the transaction
           table of types.sqlite: every listed transaction, the lists naming it and its type
  extract  every output of those transactions (amount, script, creation and spend height) and
           every outside coin they spend, from Bitcoin Core REST and Fulcrum into types.sqlite,
           then records.csv.gz and extract.json in the form "landscape_owners.py build" cuts
           into a dataset

Runs with the coverage Python, like landscape_owners.py, whose node clients it uses. Every step
resumes from the database.
"""
from __future__ import annotations

import argparse
import collections
import concurrent.futures
import csv
import datetime as dt
import gzip
import hashlib
import itertools
import json
import re
import sqlite3
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import landscape_owners as owners  # noqa: E402

PROTOCOLS = dict(whirlpool="Whirlpool", wasabi1="Wasabi 1", wasabi2="Wasabi 2", joinmarket="JoinMarket")
# The dataset's entities, in menu order. <protocol>-in: outside coins one of its coinjoins spends,
# from their creation to that coinjoin. <protocol>: its mixed outputs. <protocol>-change: the rest
# of its outputs (Whirlpool mixes have none).
TYPES = [
    dict(id="whirlpool-in", name="Whirlpool new entrants", color="#3B82F6"),
    dict(id="whirlpool", name="Whirlpool mixed", color="#22D3EE"),
    dict(id="wasabi1-in", name="Wasabi 1 new entrants", color="#FACC15"),
    dict(id="wasabi1", name="Wasabi 1 mixed", color="#84CC16"),
    dict(id="wasabi1-change", name="Wasabi 1 change", color="#15803D"),
    dict(id="wasabi2-in", name="Wasabi 2 new entrants", color="#FB923C"),
    dict(id="wasabi2", name="Wasabi 2 mixed", color="#C084FC"),
    dict(id="wasabi2-change", name="Wasabi 2 change", color="#6D28D9"),
    dict(id="joinmarket-in", name="JoinMarket new entrants", color="#EF4444"),
    dict(id="joinmarket", name="JoinMarket mixed", color="#F472B6"),
    dict(id="joinmarket-change", name="JoinMarket change", color="#9D174D"),
]
# WabiSabi's standard denominations, as Dumplings lists them (Scanner.cs CreateWasabi2Denominations):
# powers of 2 and of 3, twice the powers of 3 and the 1-2-5 decimal series, from 5,000 sats to 1,343.75 BTC.
WASABI2_DENOMINATIONS = frozenset(
    factor * base ** power for base, factor in ((2, 1), (3, 1), (3, 2), (10, 1), (10, 2), (10, 5))
    for power in range(38) if 5000 <= factor * base ** power <= 134_375_000_000)
# A transaction takes the type of the first prefix one of its lists starts with. Wasabi 1's
# "others" (not the zkSNACKs coordinator) are mostly also in the JoinMarket list, which wins.
PRECEDENCE = (("whirlpool", "whirlpool"), ("wasabi2", "wasabi2"), ("wasabi1_zksnacks", "wasabi1"),
              ("joinmarket", "joinmarket"), ("wasabi1", "wasabi1"))
DOUBTFUL = "wasabi2_unknown_stdenom_rbf_notap_onechange"  # set aside by CRoCS's own false-positive filter
EMBEDDED = re.compile(rb'<script type="application/json" id="embedded-static-data">(.*?)</script>', re.S)
SPENT, CANDIDATES = -1, -2  # out.spent: NULL unknown, 0 unspent at the tip, a height, or one of these
BATCH = 20                  # requests per Fulcrum batch; 50 are refused
WINDOW = 150_000            # outputs handled per database read
SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tx(txid BLOB PRIMARY KEY, type TEXT NOT NULL, lists TEXT NOT NULL,
                              height INTEGER, fetched INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS out(txid BLOB, vout INTEGER, sats INTEGER NOT NULL, script BLOB NOT NULL,
                               spent INTEGER, PRIMARY KEY(txid, vout)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS spend(txid BLOB, vout INTEGER, by BLOB NOT NULL, PRIMARY KEY(txid, vout)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS inp(txid BLOB, vout INTEGER, by BLOB NOT NULL, sats INTEGER, height INTEGER,
                               PRIMARY KEY(txid, vout)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS cand(script BLOB, by BLOB, height INTEGER NOT NULL, PRIMARY KEY(script, by)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS out_spent_script ON out(script) WHERE spent = -1;
"""
log = owners.log


def connect(work: Path) -> sqlite3.Connection:
    work.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(work / "types.sqlite")
    db.execute("PRAGMA journal_mode = WAL")
    db.execute("PRAGMA synchronous = NORMAL")
    db.execute("PRAGMA cache_size = -2000000")  # 2 GB: the tables are read and written in txid order, which is random
    db.executescript(SCHEMA)
    return db


def meta(db, key: str, default=None):
    row = db.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def set_meta(db, key: str, value) -> None:
    db.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, json.dumps(value)))


# --- catalog -----------------------------------------------------------------------------

def resolve_type(lists) -> str:
    """The type id of a transaction named by these lists, or '' when only the doubtful list names it."""
    names = [name for name in lists if name != DOUBTFUL]
    return next((kind for prefix, kind in PRECEDENCE if any(name.startswith(prefix) for name in names)), "")


def read_export(path: Path):
    """(txid, list name, block time) for every transaction of one offline export zip."""
    with zipfile.ZipFile(path) as archive:
        (name,) = archive.namelist()
        found = EMBEDDED.search(archive.read(name))
    if not found:
        raise ValueError(f"{path.name}: no embedded-static-data block")
    for list_name, months in json.loads(found.group(1))["months"].items():
        for month in months.values():
            for row in month["d"]["rs"]:
                if not re.fullmatch(r"[0-9a-f]{64}", row["tx"]):
                    raise ValueError(f"{path.name}: bad transaction id {row['tx']!r}")
                yield row["tx"], list_name, row["bt"]


def catalog(args) -> int:
    files = sorted(args.source.glob("*.zip"))
    if not files:
        raise SystemExit(f"no export zips in {args.source}")
    lists, last = {}, ""
    for path in files:
        for txid, name, when in read_export(path):
            lists.setdefault(txid, set()).add(name)
            last = max(last, when)
    db = connect(args.work)
    with db:
        # A transaction an earlier export listed and this one dropped keeps its outputs but loses its type.
        db.execute("UPDATE tx SET type = '', lists = ''")
        db.executemany("INSERT INTO tx(txid, type, lists) VALUES (?, ?, ?) ON CONFLICT(txid) DO UPDATE SET "
                       "type = excluded.type, lists = excluded.lists",
                       ((bytes.fromhex(txid), resolve_type(names), ",".join(sorted(names))) for txid, names in lists.items()))
        digest = hashlib.sha256("".join(f"{owners.labels.sha256(path)}  {path.name}\n" for path in files).encode())
        set_meta(db, "source", dict(file=f"{args.source.name} ({len(files)} CRoCS CoinJoin dataset exports)",
                                    sha256=digest.hexdigest(), through=last[:10], files=[path.name for path in files]))
    counts = dict(db.execute("SELECT type, count(*) FROM tx GROUP BY type"))
    log(f"{len(lists)} transactions through {last[:10]}: " + ", ".join(f"{kind or 'untyped'} {n}" for kind, n in sorted(counts.items())))
    return 0


# --- extraction --------------------------------------------------------------------------

def batch(client, method: str, params: list[list]) -> list:
    """Results of one JSON-RPC batch, in order; None where Fulcrum answered an error, found the
    batch too heavy or kept dropping it."""
    for attempt in range(5):
        try:
            if client.stream is None:
                client.request("server.ping")  # opens the connection and agrees on the protocol
            client.stream.write(json.dumps([dict(jsonrpc="2.0", id=number, method=method, params=item)
                                            for number, item in enumerate(params)]).encode() + b"\n")
            client.stream.flush()
            replies = json.loads(client.stream.readline())
            if isinstance(replies, dict) and replies.get("error"):
                # "Batch limit exceeded" or "Batch request timed out": a request in it is too heavy for
                # a batch, and sending it again fails the same way. The caller asks one by one.
                client.close()
                return [None] * len(params)
            if not isinstance(replies, list) or len(replies) != len(params):
                raise ValueError(f"unexpected batch reply {str(replies)[:200]}")
            results = [None] * len(params)
            for reply in replies:
                if not reply.get("error"):
                    results[reply["id"]] = reply["result"]
            return results
        except (OSError, ValueError) as exc:
            client.close()
            log(f"Fulcrum {method} batch: {exc!r}; reconnecting")
            time.sleep(2 ** attempt)
    return [None] * len(params)


def chunked(items: list, size: int) -> list[list]:
    return [items[start:start + size] for start in range(0, len(items), size)]


def fetch(db, rest, concurrency: int) -> None:
    """Outputs of every catalog transaction, which catalog outputs its inputs spend (spend) and
    which outside coins (inp)."""
    listed = {txid for (txid,) in db.execute("SELECT txid FROM tx")}
    # fetched: 1 from a run that kept no outside inputs, 2 with them
    wanted = [(txid.hex(), fetched) for txid, fetched in db.execute("SELECT txid, fetched FROM tx WHERE fetched < 2")]
    log(f"{len(wanted)} of {len(listed)} transactions to fetch")
    done = 0

    def entry(txid: str, fetched: int, raw: bytes):
        parsed, inputs, outputs = owners.parse_tx(raw)
        if parsed != txid:
            raise ValueError(f"REST returned transaction {parsed} for {txid}")
        return bytes.fromhex(txid), fetched, inputs, outputs

    def write(value) -> None:
        nonlocal done
        txid, fetched, inputs, outputs = value
        if not fetched:
            # OP_RETURN outputs are never unspent outputs, so they are no part of the landscape.
            db.executemany("INSERT INTO out(txid, vout, sats, script) VALUES (?, ?, ?, ?)",
                           ((txid, vout, sats, script) for vout, (sats, script) in enumerate(outputs) if script[:1] != b"\x6a"))
        for prev, vout in inputs:
            prev = bytes.fromhex(prev)
            if prev not in listed:
                db.execute("INSERT OR IGNORE INTO inp(txid, vout, by) VALUES (?, ?, ?)", (prev, vout, txid))
            elif not fetched:  # an earlier run wrote the rest; writing 20 million rows again takes hours
                db.execute("INSERT OR REPLACE INTO spend VALUES (?, ?, ?)", (prev, vout, txid))
        db.execute("UPDATE tx SET fetched = 2 WHERE txid = ?", (txid,))
        done += 1
        if done % 2000 == 0:
            db.commit()

    owners.fetch_transactions(rest, wanted, concurrency, entry, write)
    with db:  # a transaction that joined the catalog since its spenders were read is no outside coin any more
        db.execute("INSERT OR REPLACE INTO spend SELECT i.txid, i.vout, i.by FROM inp i JOIN tx t ON t.txid = i.txid")
        db.execute("DELETE FROM inp WHERE txid IN (SELECT txid FROM tx)")


def heights(db, fulcrum: str, connections: int, table: str = "tx") -> None:
    """Block height of every transaction of tx, or of every transaction an outside coin of inp comes from."""
    chunks = chunked([txid for (txid,) in db.execute(f"SELECT DISTINCT txid FROM {table} WHERE height IS NULL")], BATCH)
    replies = owners.fulcrum_map(lambda: owners.Fulcrum(fulcrum), chunks, lambda client, chunk: batch(
        client, "blockchain.transaction.get_height", [[txid.hex()] for txid in chunk]), connections)
    for chunk, reply in zip(chunks, replies, strict=True):
        db.executemany(f"UPDATE {table} SET height = ? WHERE txid = ?", ((height, txid) for txid, height in zip(chunk, reply) if height and height > 0))
    db.commit()
    missing = db.execute(f"SELECT count(*) FROM {table} WHERE height IS NULL").fetchone()[0]
    log(f"{table}: heights for {sum(map(len, chunks))} transactions; {missing} rows have none")


def entrants(db, rest, fulcrum: str, concurrency: int, connections: int) -> None:
    """Amount and creation height of every outside coin a catalog transaction spends."""
    wanted = [(txid.hex(), 0) for (txid,) in db.execute("SELECT DISTINCT txid FROM inp WHERE sats IS NULL")]
    log(f"{len(wanted)} transactions to fetch for the outside coins")
    done = 0

    def entry(txid: str, _, raw: bytes):
        parsed, _, outputs = owners.parse_tx(raw)
        if parsed != txid:
            raise ValueError(f"REST returned transaction {parsed} for {txid}")
        return bytes.fromhex(txid), outputs

    def write(value) -> None:
        nonlocal done
        txid, outputs = value
        for (vout,) in db.execute("SELECT vout FROM inp WHERE txid = ?", (txid,)).fetchall():
            db.execute("UPDATE inp SET sats = ? WHERE txid = ? AND vout = ?", (outputs[vout][0], txid, vout))
        done += 1
        if done % 2000 == 0:
            db.commit()

    owners.fetch_transactions(rest, wanted, concurrency, entry, write)
    db.commit()
    heights(db, fulcrum, connections, "inp")


def unspent(db, rest, concurrency: int) -> None:
    """Marks every output no catalog transaction spends as unspent at the tip or spent, from Core's UTXO set."""
    last, done, tip = (b"", -1), 0, meta(db, "tip")
    with concurrent.futures.ThreadPoolExecutor(concurrency) as pool:
        while True:
            rows = db.execute("SELECT o.txid, o.vout FROM out o JOIN tx t ON t.txid = o.txid WHERE o.spent IS NULL "
                              "AND t.height > 0 AND (o.txid, o.vout) > (?, ?) ORDER BY o.txid, o.vout LIMIT ?", (*last, WINDOW)).fetchall()
            if not rows:
                break
            last, chunks = rows[-1], chunked(rows, 15)  # getutxos takes 15 outpoints
            replies = pool.map(lambda chunk: json.loads(rest.get(
                "/rest/getutxos/" + "/".join(f"{txid.hex()}-{vout}" for txid, vout in chunk) + ".json")), chunks)
            for chunk, reply in zip(chunks, replies, strict=True):
                if tip is None:
                    # Later replies describe later blocks: unspent then means unspent at this tip too,
                    # and a spend after it keeps its true height.
                    tip = [reply["chainHeight"], reply["chaintipHash"]]
                    set_meta(db, "tip", tip)
                if len(reply["bitmap"]) != len(chunk):
                    raise RuntimeError(f"getutxos answered {reply['bitmap']!r} for {len(chunk)} outpoints")
                db.executemany("UPDATE out SET spent = ? WHERE txid = ? AND vout = ?",
                               ((0 if bit == "1" else SPENT, txid, vout) for (txid, vout), bit in zip(chunk, reply["bitmap"])))
            db.commit()
            done += len(rows)
            log(f"UTXO set checked for {done} outputs")


def pick_spender(items, created: int, listed: set) -> list[tuple[int, bytes]]:
    """The transactions of a script's history that can have spent an output created at that height:
    confirmed at or after it and outside the catalog, whose spends are already known from its inputs."""
    return sorted({(height, txid) for height, txid in items if height >= created and txid not in listed})


def spenders(db, fulcrum: str, connections: int) -> None:
    """Spend height of every output a transaction outside the catalog spent, from its script's history:
    the spender is in that history, so a single candidate is the spender; several are kept for candidates()."""
    listed = {txid for (txid,) in db.execute("SELECT txid FROM tx")}
    end = owners.Fulcrum(fulcrum).tip()[0] + 1

    def histories(client, chunk):
        replies = batch(client, "blockchain.scripthash.get_history", [[owners.scripthash(script), start, 2 ** 31 - 1] for script, start in chunk])
        out = []
        for (script, start), reply in zip(chunk, replies):
            if reply is None:  # too heavy for a batch: ask alone, and page it when that fails too
                try:
                    reply = [(item["height"], item["tx_hash"]) for item in client.request(
                        "blockchain.scripthash.get_history", owners.scripthash(script), start, 2 ** 31 - 1) if item["height"] > 0]
                except (owners.FulcrumError, OSError, ValueError):
                    reply = []
                    owners.fetch_history(client, owners.scripthash(script), start, end, lambda _, page: reply.extend(page))
            else:
                reply = [(item["height"], item["tx_hash"]) for item in reply if item["height"] > 0]
            out.append([(height, bytes.fromhex(txid)) for height, txid in reply])
        return out

    last, done = b"", 0
    while True:
        query = ("SELECT o.script, o.txid, o.vout, t.height FROM out o JOIN tx t ON t.txid = o.txid "
                 "WHERE o.spent = -1 AND o.script {} ? ORDER BY o.script LIMIT ?")
        rows = db.execute(query.format(">"), (last, WINDOW)).fetchall()
        if not rows:
            break
        if len(rows) == WINDOW:  # the last script's outputs may continue past the window
            tail = rows[-1][0]
            rows = [row for row in rows if row[0] != tail] or db.execute(query.format("="), (tail, -1)).fetchall()
        last, groups = rows[-1][0], {}
        for script, txid, vout, created in rows:
            groups.setdefault(script, []).append((txid, vout, created))
        chunks = chunked([(script, min(created for _, _, created in outputs)) for script, outputs in groups.items()], BATCH)
        for chunk, reply in zip(chunks, owners.fulcrum_map(lambda: owners.Fulcrum(fulcrum), chunks, histories, connections), strict=True):
            for (script, _), items in zip(chunk, reply):
                unclear = False
                for txid, vout, created in groups[script]:
                    found = pick_spender(items, created, listed)
                    if len(found) == 1:
                        db.execute("UPDATE out SET spent = ? WHERE txid = ? AND vout = ?", (found[0][0], txid, vout))
                    else:  # none is a contradiction that the final check reports
                        unclear = True
                        db.execute("UPDATE out SET spent = ? WHERE txid = ? AND vout = ?", (CANDIDATES, txid, vout))
                if unclear:
                    db.executemany("INSERT OR REPLACE INTO cand VALUES (?, ?, ?)",
                                   ((script, by, height) for height, by in pick_spender(items, 0, listed)))
        db.commit()
        done += len(rows)
        log(f"histories read for {done} spent outputs")


def hinted(db, rest, api: str, pending: dict) -> None:
    """Asks an Esplora-style API which transaction spent each pending output. Its answer is only a
    pointer: the output is settled when that transaction is a candidate of the script, which gives
    the height, and, read from the node, spends the output."""
    for script, outputs in list(pending.items()):
        for txid, vout in list(outputs):
            try:
                with urllib.request.urlopen(f"{api.rstrip('/')}/tx/{txid.hex()}/outspend/{vout}", timeout=30) as reply:
                    by = str(json.load(reply).get("txid"))
            except (OSError, ValueError) as exc:
                log(f"outspend of {txid.hex()}:{vout}: {exc!r}")
                continue
            row = re.fullmatch(r"[0-9a-f]{64}", by) and db.execute(
                "SELECT height FROM cand WHERE script = ? AND by = ?", (script, bytes.fromhex(by))).fetchone()
            if row and (txid.hex(), vout) in owners.parse_tx(rest.get(f"/rest/tx/{by}.bin"))[1]:
                db.execute("UPDATE out SET spent = ? WHERE txid = ? AND vout = ?", (row[0], txid, vout))
                del outputs[(txid, vout)]
            time.sleep(0.25)
        if not outputs:
            del pending[script]
    db.commit()
    log(f"after the outspend hints, {sum(map(len, pending.values()))} outputs on {len(pending)} scripts left")


def candidates(db, rest, concurrency: int, limit: int, api: str | None = None) -> None:
    """Settles outputs with several possible spenders (reused scripts) by reading those transactions'
    inputs, in height order from the output's creation and in rounds that double, so an exchange's
    hot wallet with a million later transactions is read only as far as the spend. What is left when
    the rounds are at full size, the outputs such a wallet kept for long, takes hinted() first."""
    pending, script_of = {}, {}  # script -> {outpoint: created}; outpoint -> script
    for script, txid, vout, created in db.execute(
            "SELECT o.script, o.txid, o.vout, t.height FROM out o JOIN tx t ON t.txid = o.txid WHERE o.spent = ?", (CANDIDATES,)):
        pending.setdefault(script, {})[(txid, vout)] = created
        script_of[(txid, vout)] = script
    db.execute("CREATE INDEX IF NOT EXISTS cand_height ON cand(script, height, by)")
    last = {script: (0, b"") for script in pending}  # the last candidate read of each script
    size, read = 16, 0
    log(f"{len(script_of)} outputs on {len(pending)} reused scripts")

    def inputs(row):
        return row[0], owners.parse_tx(rest.get(f"/rest/tx/{row[1].hex()}.bin"))[1]

    with concurrent.futures.ThreadPoolExecutor(concurrency) as pool:
        while pending:
            if api and size == 4096:
                hinted(db, rest, api, pending)
                api = None
            wanted = set()
            for script in list(pending):
                start = max(last[script], (min(pending[script].values()), b""))
                rows = db.execute("SELECT height, by FROM cand WHERE script = ? AND (height, by) > (?, ?) ORDER BY height, by LIMIT ?",
                                  (script, *start, size)).fetchall()
                if rows:
                    last[script] = rows[-1]
                    wanted.update(rows)
                else:  # no candidate left: the final check reports its outputs
                    del pending[script]
            read += len(wanted)
            if read > limit:
                raise SystemExit(f"more than --candidate-limit {limit} candidate transactions to read")
            for height, spent in pool.map(inputs, sorted(wanted)):
                for prev, vout in spent:
                    key = (bytes.fromhex(prev), vout)
                    script = script_of.get(key)
                    if script in pending and key in pending[script]:
                        db.execute("UPDATE out SET spent = ? WHERE txid = ? AND vout = ?", (height, *key))
                        del pending[script][key]
                        if not pending[script]:
                            del pending[script]
            db.commit()
            log(f"{read} candidate transactions read, {sum(map(len, pending.values()))} outputs on {len(pending)} scripts left")
            size = min(size * 2, 4096)
    if not db.execute("SELECT 1 FROM out WHERE spent = ? LIMIT 1", (CANDIDATES,)).fetchone():
        with db:
            db.execute("DELETE FROM cand")


def entity_of(kind: str, sats: int, same: int) -> str:
    """The entity of a coinjoin output: mixed (the protocol's id) or change. WabiSabi mixes into its
    standard denominations; the others into equal amounts, so same counts the transaction's outputs
    of this amount. Every output of a Whirlpool mix is mixed."""
    mixed = sats in WASABI2_DENOMINATIONS if kind == "wasabi2" else same > 1 or kind == "whirlpool"
    return kind if mixed else kind + "-change"


def export(db, rest, work: Path) -> int:
    lost = db.execute("SELECT count(*) FROM tx WHERE type != '' AND height IS NULL").fetchone()[0]
    if lost:  # the lists hold confirmed transactions, so this is a Fulcrum failure, not an unconfirmed one
        log(f"{lost} listed transactions have no height; run extract again")
        return 1
    unsettled = db.execute("SELECT count(*) FROM out o JOIN tx t ON t.txid = o.txid WHERE t.type != '' AND t.height > 0 "
                           "AND (o.spent IS NULL OR o.spent < 0)").fetchone()[0]
    unknown = db.execute("SELECT count(*) FROM inp WHERE sats IS NULL OR height IS NULL").fetchone()[0]
    if unsettled or unknown:
        log(f"{unsettled} outputs have no spend height (out.spent in types.sqlite); "
            f"{unknown} outside coins have no amount or height (inp)")
        return 1
    tip, tip_hash = meta(db, "tip")
    if rest.get(f"/rest/blockhashbyheight/{tip}.hex").decode().strip() != tip_hash:
        log(f"block {tip} was reorganised since the run began; run extract --refresh")
        return 1
    transactions = dict(db.execute("SELECT type, count(*) FROM tx WHERE type != '' AND height > 0 GROUP BY type"))
    totals = {kind["id"]: dict(records=0, unspent=0) for kind in TYPES}
    with gzip.open(work / "records.csv.gz", "wt", newline="", compresslevel=6) as stream:
        writer = csv.writer(stream)
        writer.writerow(owners.RECORD_FIELDS)

        def record(txid: bytes, vout: int, entity: str, created: int, spent: int, sats: int) -> None:
            writer.writerow((txid.hex(), vout, "", entity, created, spent or "", sats))  # scripts stay in the database
            totals[entity]["records"] += 1
            totals[entity]["unspent"] += not spent

        outputs = db.execute("SELECT o.txid, o.vout, t.type, t.height, o.spent, o.sats FROM out o JOIN tx t ON t.txid = o.txid "
                             "WHERE t.type != '' AND t.height > 0 ORDER BY o.txid")
        for _, rows in itertools.groupby(outputs, key=lambda row: row[0]):
            rows = list(rows)
            same = collections.Counter(row[5] for row in rows)
            for txid, vout, kind, created, spent, sats in rows:
                record(txid, vout, entity_of(kind, sats, same[sats]), created, spent, sats)
        # New entrants: the coins from outside the typed lists, including the outputs of the
        # catalog's untyped transactions, that a typed transaction spends.
        for row in db.execute(
                "SELECT i.txid, i.vout, t.type || '-in', i.height, t.height, i.sats FROM inp i JOIN tx t ON t.txid = i.by "
                "WHERE t.type != '' AND t.height > 0 "
                "UNION ALL SELECT o.txid, o.vout, t.type || '-in', p.height, t.height, o.sats FROM spend s "
                "JOIN tx p ON p.txid = s.txid JOIN tx t ON t.txid = s.by JOIN out o ON o.txid = s.txid AND o.vout = s.vout "
                "WHERE p.type = '' AND p.height > 0 AND t.type != '' AND t.height > 0"):
            record(*row)
    source = meta(db, "source")
    method = ("The coins of the transactions the CRoCS CoinJoin dataset lists as coinjoins through " + source["through"] + ": "
              + ", ".join(f"{name} {transactions.get(kind, 0):,}" for kind, name in PROTOCOLS.items())
              + ". New entrants are the coins from outside those lists that a coinjoin spends, from their creation to that "
              "coinjoin. Mixed are a coinjoin's outputs in WabiSabi's standard denominations for Wasabi 2 and in an amount "
              "shared with another output for the rest; they are what remixes. Change is its other outputs. Each coin is "
              "followed from the block that created it to the block that spent it, from Bitcoin Core's transactions and "
              "UTXO set and Fulcrum's script histories. JoinMarket is matched by transaction shape, so it includes look-alikes.")
    owners.write_json(work / "extract.json", dict(
        format="utxo-landscape-type-extract-1", createdUtc=dt.datetime.now(dt.timezone.utc).isoformat(),
        startTip=tip, fulcrumTip=tip, fulcrumTipHash=tip_hash, labels=dict(file=source["file"], sha256=source["sha256"]),
        method=method, entities=[dict(kind, evidenceTypes=[]) for kind in TYPES], transactions=transactions,
        totals=totals, addresses=[]))
    log(f"records at tip {tip}: " + ", ".join(f"{kind} {value['records']} ({value['unspent']} unspent)" for kind, value in totals.items()))
    return 0


def extract(args) -> int:
    db, rest = connect(args.work), owners.Rest(args.rest)
    if args.refresh:  # a later tip: outputs that were unspent are looked up again
        with db:
            db.execute("UPDATE out SET spent = NULL WHERE spent = 0")
            db.execute("DELETE FROM meta WHERE key = 'tip'")
    fetch(db, rest, args.concurrency)
    heights(db, args.fulcrum, args.fulcrum_connections)
    with db:
        db.execute("UPDATE out SET spent = t.height FROM spend s JOIN tx t ON t.txid = s.by "
                   "WHERE out.txid = s.txid AND out.vout = s.vout AND out.spent IS NULL AND t.height > 0")
    unspent(db, rest, args.concurrency)
    spenders(db, args.fulcrum, args.fulcrum_connections)
    candidates(db, rest, args.concurrency, args.candidate_limit, args.outspend_api)
    entrants(db, rest, args.fulcrum, args.concurrency, args.fulcrum_connections)
    return export(db, rest, args.work)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    cat = commands.add_parser("catalog", help="load the CRoCS exports into the transaction table")
    cat.add_argument("--source", type=Path, required=True, help="folder holding coinjoin-explorer-offline_all_*.html.zip")
    ext = commands.add_parser("extract", help="follow every output of the catalog's transactions and every outside coin they spend")
    ext.add_argument("--fulcrum", required=True, help="host:port of a plaintext Fulcrum server")
    ext.add_argument("--rest", required=True, help="Bitcoin Core REST base URL")
    ext.add_argument("--concurrency", type=int, default=12, help="parallel REST requests (default 12)")
    ext.add_argument("--fulcrum-connections", type=int, default=8, help="parallel Fulcrum connections (default 8)")
    ext.add_argument("--candidate-limit", type=int, default=2_000_000,
                     help="stop rather than read more transactions than this for reused scripts (default 2,000,000)")
    ext.add_argument("--refresh", action="store_true", help="move to the current tip: check the unspent outputs again")
    ext.add_argument("--outspend-api", help="Esplora-style API (https://mempool.space/api) that points to the spender of the few "
                                            "outputs on very busy scripts; each answer is checked against the node")
    for command in (cat, ext):
        command.add_argument("--work", type=Path, required=True, help="folder of types.sqlite and the extraction files")
    args = parser.parse_args(argv)
    return dict(catalog=catalog, extract=extract)[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
