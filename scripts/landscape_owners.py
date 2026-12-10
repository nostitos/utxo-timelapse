#!/usr/bin/env python3
"""Owner highlight data for the 3D landscape (docs/landscape-owners.md).

  fetch-sources    exchanges' published address lists -> exact-address label supplements
                   (landscape_owners_sources.py, registry landscape_owners_sources.json)
  coverage-report  a built label catalog summarised per entity
  preflight        history of addresses new to the extraction, cached, and the work still to do
  extract          every output paying the spec's exact addresses, from Fulcrum history and
                   Bitcoin Core REST transactions, verified against Fulcrum's listunspent
  advance          an extraction's records carried through the blocks after it, read from Bitcoin
                   Core REST; the addresses they touch are checked against Fulcrum's listunspent
  build            records cut at a landscape tip -> owner dataset read by the replay worker

No clustering: only the catalog's addresses are followed. Standard library only, apart
from the address decoding shared with address_coverage_labels.py (which needs PyYAML).
"""
from __future__ import annotations

import argparse
import concurrent.futures
import csv
import datetime as dt
import gzip
import hashlib
import http.client
import itertools
import json
import os
import queue
import random
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from collections import defaultdict, deque
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import address_coverage_labels as labels  # noqa: E402
import landscape_owners_sources as sources  # noqa: E402

SHORT_LIFE = 4032
MAGIC = b"BUVOWN1\0"
MAX_SATS = 2_100_000_000_000_000
MAX_ENTITIES = 254
PAGE_ITEMS = 30_000        # ~3 MB of JSON per history page, well under Fulcrum's 10 MB client buffer
MAX_SPAN = 16_128          # blocks per page; bounds a page that runs from sparse into dense history
REORG_DEPTH = 6            # cached history this close to the previous tip is fetched again
REST_RETRY_SECONDS = 900   # long enough to restart a dropped tunnel
FLAG_ITEMS = 4_000_000     # histories this long approach Fulcrum's MAX_HISTORY of 5,000,000
RECORD_FIELDS = ("txid", "vout", "address", "entity", "created", "spent", "sats")
METHOD = ("Exact addresses only: those a list names and the wallets accepted from on-chain inference, each "
          "counted by its evidence. Nothing is clustered here. Every output paying them is traced from "
          "Fulcrum's address history and Bitcoin Core's transactions, and the unspent set is "
          "checked against Fulcrum's listunspent.")
ADVANCE_METHOD = ("Exact addresses only: those a list names and the wallets accepted from on-chain inference, each "
                  "counted by its evidence. Nothing is clustered here. Every output paying them is traced from "
                  "Fulcrum's address history and Bitcoin Core's transactions up to the extraction, then from "
                  "every block after it, and the unspent set of each address those blocks touched is checked "
                  "against Fulcrum's listunspent.")


def log(message: str) -> None:
    print(f"{dt.datetime.now():%H:%M:%S} {message}", flush=True)


def write_json(path: Path, value) -> None:
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n")
    os.replace(temporary, path)


# --- Fulcrum and Bitcoin Core REST -----------------------------------------------------

class FulcrumError(RuntimeError):
    """An error reply; the connection stays usable."""


class Fulcrum:
    """Electrum protocol over plain TCP, one request at a time."""

    def __init__(self, address: str, timeout: float = 180):
        host, _, port = address.rpartition(":")
        self.address, self.timeout = (host, int(port)), timeout
        self.sock = self.stream = None
        self.next_id = 0

    def close(self) -> None:
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = self.stream = None

    def request(self, method: str, *params):
        """One call; a dropped connection raises OSError or ValueError and is reopened next time."""
        try:
            if self.stream is None:
                self.sock = socket.create_connection(self.address, timeout=self.timeout)
                self.stream = self.sock.makefile("rwb")
                self._exchange("server.version", ["utxo-landscape-owners", "1.6"])
            return self._exchange(method, list(params))
        except (OSError, ValueError):
            self.close()
            raise

    def _exchange(self, method: str, params: list):
        self.next_id += 1
        self.stream.write(json.dumps(dict(jsonrpc="2.0", id=self.next_id, method=method,
                                          params=params)).encode() + b"\n")
        self.stream.flush()
        while True:
            line = self.stream.readline()
            if not line.endswith(b"\n"):
                raise ConnectionError("Fulcrum closed the connection")
            reply = json.loads(line)
            if reply.get("id") == self.next_id:  # subscription notifications carry no id
                break
        if reply.get("error"):
            raise FulcrumError(f"{method}: {reply['error']}")
        return reply["result"]

    def call(self, method: str, *params):
        """request(), reconnecting after dropped connections."""
        for attempt in range(8):
            try:
                return self.request(method, *params)
            except (OSError, ValueError) as exc:
                if attempt == 7:
                    raise
                log(f"Fulcrum {method}: {exc!r}; reconnecting")
                time.sleep(min(60, 2 ** attempt))

    def tip(self) -> tuple[int, str]:
        header = self.call("blockchain.headers.subscribe")
        raw = bytes.fromhex(header["hex"])
        return header["height"], hashlib.sha256(hashlib.sha256(raw).digest()).digest()[::-1].hex()


class Rest:
    """Bitcoin Core REST with one keep-alive connection per thread."""

    def __init__(self, base: str):
        parsed = urllib.parse.urlsplit(base)
        if parsed.scheme != "http" or not parsed.hostname:
            raise ValueError("--rest must look like http://127.0.0.1:18352")
        self.host, self.port, self.prefix = parsed.hostname, parsed.port or 80, parsed.path.rstrip("/")
        self.local = threading.local()

    def get(self, path: str, missing_ok: bool = False) -> bytes | None:
        """Body of a 200 reply; retries 503s and connection errors for up to REST_RETRY_SECONDS."""
        delay, deadline = 0.1, time.monotonic() + REST_RETRY_SECONDS
        while True:
            connection = getattr(self.local, "connection", None)
            if connection is None:
                connection = self.local.connection = http.client.HTTPConnection(self.host, self.port, timeout=60)
            try:
                connection.request("GET", self.prefix + path)
                response = connection.getresponse()
                body = response.read()
            except (OSError, http.client.HTTPException) as exc:
                connection.close()
                self.local.connection = None
                problem = repr(exc)
            else:
                if response.status == 200:
                    return body
                if response.status == 404 and missing_ok:
                    return None
                if response.status != 503:
                    raise RuntimeError(f"REST {path}: HTTP {response.status} {body[:200]!r}")
                problem = "HTTP 503"
            if time.monotonic() > deadline:
                raise RuntimeError(f"REST {path}: still failing after {REST_RETRY_SECONDS} s ({problem})")
            time.sleep(delay)
            delay = min(delay * 2, 10)


def read_varint(raw: bytes, pos: int) -> tuple[int, int]:
    first = raw[pos]
    if first < 0xFD:
        return first, pos + 1
    size = {0xFD: 2, 0xFE: 4, 0xFF: 8}[first]
    return int.from_bytes(raw[pos + 1:pos + 1 + size], "little"), pos + 1 + size


def parse_tx(raw: bytes) -> tuple[str, list[tuple[str, int]], list[tuple[int, bytes]]]:
    """(txid, inputs as (previous txid, vout), outputs as (sats, scriptPubKey)) of a serialized transaction."""
    segwit = len(raw) > 6 and raw[4] == 0 and raw[5] != 0
    pos = 6 if segwit else 4
    count, pos = read_varint(raw, pos)
    inputs = []
    for _ in range(count):
        inputs.append((raw[pos:pos + 32][::-1].hex(), int.from_bytes(raw[pos + 32:pos + 36], "little")))
        length, pos = read_varint(raw, pos + 36)
        pos += length + 4
    count, pos = read_varint(raw, pos)
    outputs = []
    for _ in range(count):
        sats = int.from_bytes(raw[pos:pos + 8], "little")
        length, pos = read_varint(raw, pos + 8)
        outputs.append((sats, raw[pos:pos + length]))
        pos += length
    body_end = pos
    if segwit:
        for _ in inputs:
            items, pos = read_varint(raw, pos)
            for _ in range(items):
                length, pos = read_varint(raw, pos)
                pos += length
    if pos + 4 != len(raw):
        raise ValueError("transaction length does not match its contents")
    stripped = raw[:4] + raw[6:body_end] + raw[pos:] if segwit else raw
    return hashlib.sha256(hashlib.sha256(stripped).digest()).digest()[::-1].hex(), inputs, outputs


def cache_entry(txid: str, height: int, raw: bytes, scripts: dict[bytes, int], history: dict) -> dict:
    """What the records need from one transaction: outputs paying listed scripts, inputs spending history txs."""
    parsed, inputs, outputs = parse_tx(raw)
    if parsed != txid:
        raise ValueError(f"REST returned transaction {parsed} for {txid}")
    return dict(t=txid, h=height, g=len(scripts),
                o=[[vout, sats, scripts[script]] for vout, (sats, script) in enumerate(outputs) if script in scripts],
                i=[[sys.intern(prev), vout] for prev, vout in inputs if prev in history])


# --- extraction ------------------------------------------------------------------------

def load_spec(path: Path) -> list[dict]:
    entities = json.loads(path.read_text())["entities"]
    if not 1 <= len(entities) <= MAX_ENTITIES:
        raise ValueError(f"the spec needs 1 to {MAX_ENTITIES} entities")
    seen = set()
    for entity in entities:
        if not re.fullmatch(r"[a-z0-9-]{1,32}", entity["id"]) or entity["id"] in seen:
            raise ValueError(f"bad or repeated entity id {entity['id']!r}")
        if not re.fullmatch(r"#[0-9A-Fa-f]{6}", entity["color"]):
            raise ValueError(f"{entity['id']}: color must be #RRGGBB")
        if not (entity["name"] and entity["catalogEntity"] and entity["evidenceTypes"]):
            raise ValueError(f"{entity['id']}: name, catalogEntity and evidenceTypes are required")
        seen.add(entity["id"])
    return entities


def select_addresses(entities: list[dict], labels_csv: Path) -> dict[str, dict]:
    """Catalog rows matching a spec entity and one of its evidence types, with their evidence."""
    wanted = {(entity["catalogEntity"], kind): entity["id"] for entity in entities for kind in entity["evidenceTypes"]}
    selected = {}
    with labels_csv.open(newline="", encoding="utf-8") as stream:
        for row in csv.DictReader(stream):
            entity = wanted.get((row["entity"], row["evidence_type"]))
            if entity is None:
                continue
            address = labels.normalize_address(row["address"])
            item = selected.setdefault(address, dict(address=address, entity=entity, evidence=[]))
            if item["entity"] != entity:
                raise ValueError(f"{address} is listed for both {item['entity']} and {entity}")
            evidence = dict(type=row["evidence_type"], source=row["source"], observed=row["observed_date"])
            if evidence not in item["evidence"]:
                item["evidence"].append(evidence)
    return selected


def scripthash(script: bytes) -> str:
    return hashlib.sha256(script).digest()[::-1].hex()


def fetch_history(client, sh: str, start: int, end: int, on_page) -> None:
    """Confirmed history with start <= height < end, in height pages that adapt to its density."""
    lo, span = start, max(1, min(end - start, MAX_SPAN))
    while lo < end:
        hi = min(end, lo + span)
        try:
            items = client.request("blockchain.scripthash.get_history", sh, lo, hi)
        except (FulcrumError, OSError, ValueError) as exc:
            if hi - lo == 1:
                raise RuntimeError(f"history of {sh} at block {lo} keeps failing: {exc!r}") from exc
            span = (hi - lo) // 2
            log(f"history [{lo}, {hi}) failed ({exc!r}); retrying with {span} blocks")
            if not isinstance(exc, FulcrumError):
                time.sleep(1)
            continue
        page = [(item["height"], item["tx_hash"]) for item in items if item["height"] > 0]
        if any(not lo <= height < hi for height, _ in page):
            raise RuntimeError(f"Fulcrum returned history outside [{lo}, {hi}) for {sh}")
        on_page(hi, page)
        lo = hi
        if len(page) > PAGE_ITEMS:
            span = max(1, span * PAGE_ITEMS // len(page))
        elif len(page) < PAGE_ITEMS // 2:
            span = min(MAX_SPAN, span * 2)


def whole_history(client, address: str, sh: str, end: int) -> list[tuple[int, str]] | None:
    """An uncached address's confirmed history below end from one unranged request, or None when
    Fulcrum refuses or drops it (a history too big for its client buffer), so it is paged instead."""
    try:
        reply = client.request("blockchain.scripthash.get_history", sh)
    except (FulcrumError, OSError, ValueError) as exc:
        log(f"{address}: whole history refused ({exc!r}); paging it")
        return None
    return sorted((item["height"], item["tx_hash"]) for item in reply if 0 < item["height"] < end)


def update_history(client, folder: Path, address: str, sh: str, end: int) -> tuple[list[tuple[int, str]], int | None]:
    """Cached confirmed history below end; only blocks the cache lacks are fetched."""
    meta_path, items_path = folder / f"{sh}.json", folder / f"{sh}.tsv"
    if not meta_path.exists():  # most histories are small: one request instead of a page per 16,128 blocks
        whole = whole_history(client, address, sh, end)
        if whole is not None:
            with items_path.open("w") as stream:
                stream.writelines(f"{height}\t{txid}\n" for height, txid in whole)
            first = whole[0][0] if whole else None
            write_json(meta_path, dict(address=address, firstUse=first, through=end))
            return whole, first
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else dict(address=address, firstUse=None, through=0)
    if meta["firstUse"] is None:
        first = client.call("blockchain.scripthash.get_first_use", sh)
        if first and first.get("height", 0) > 0:
            meta["firstUse"] = first["height"]
    start = min(end, max(meta["through"] - REORG_DEPTH, meta["firstUse"] if meta["firstUse"] is not None else end))
    # Lines at or above start are fetched again: recent blocks may reorganise, and an
    # interrupted page can leave lines past the recorded "through" height.
    items, rewrite = [], False
    if items_path.exists():
        with items_path.open() as stream:
            for line in stream:
                height, txid = line.split()
                if int(height) < min(start, meta["through"]):
                    items.append((int(height), txid))
                else:
                    rewrite = True
    if rewrite:
        with items_path.open("w") as stream:
            stream.writelines(f"{height}\t{txid}\n" for height, txid in items)
    meta["through"] = start
    write_json(meta_path, meta)
    pages = [0]

    def on_page(hi: int, page: list) -> None:
        with items_path.open("a") as stream:
            stream.writelines(f"{height}\t{txid}\n" for height, txid in page)
        items.extend(page)
        meta["through"] = hi
        write_json(meta_path, meta)
        pages[0] += 1

    fetch_history(client, sh, start, end, on_page)
    meta["through"] = end
    write_json(meta_path, meta)
    if pages[0] > 1:
        log(f"{address}: {len(items)} history items ({pages[0]} pages)")
    return items, meta["firstUse"]


def load_cache(path: Path) -> dict[str, tuple]:
    """txid -> compact(entry); a line cut off by an interrupted run is dropped."""
    cache = {}
    if not path.exists():
        return cache
    with path.open("rb+") as stream:
        good = 0
        for line in stream:
            if not line.endswith(b"\n"):
                break
            entry = json.loads(line)
            cache[sys.intern(entry["t"])] = compact(entry)
            good += len(line)
        stream.truncate(good)
    return cache


SHARED_INTS: dict[int, int] = {}  # one object per repeated int: generations, script indexes, heights


def compact(entry: dict) -> tuple:
    """A cache entry as held in memory: (generation, outputs as flat (vout, sats, script index, ...),
    inputs as flat (prev txid, vout, ...)). With one str per txid, shared by histories, cache keys
    and inputs, a transaction and a history item take 430 bytes on the existing cache, against 728
    as lists of lists and 1,030 as plain JSON values."""
    share = SHARED_INTS.setdefault
    return (share(entry["g"], entry["g"]),
            tuple(x for vout, sats, index in entry["o"] for x in (vout, sats, share(index, index))),
            tuple(x for prev, vout in entry["i"] for x in (sys.intern(prev), vout)))


def fulcrum_map(make_client, items: list, work, connections: int):
    """work(client, item) for each item, in order, over that many Fulcrum clients (one per thread).
    A request costs about one network round trip, so parallel connections cut the wall time."""
    if connections <= 1:
        client = make_client()
        yield from (work(client, item) for item in items)
        return
    local = threading.local()

    def run(item):
        if getattr(local, "client", None) is None:
            local.client = make_client()
        return work(local.client, item)

    with concurrent.futures.ThreadPoolExecutor(max_workers=connections) as pool:
        for start in range(0, len(items), 4096):  # bounded memory for hundreds of thousands of addresses
            yield from pool.map(run, items[start:start + 4096])


def fetch_transactions(rest: Rest, wanted: list[tuple[str, int]], concurrency: int, entry_for, write) -> None:
    """Fetch and parse wanted (txid, height) pairs on worker threads; write() runs on this thread."""
    lock, items, stop = threading.Lock(), iter(wanted), threading.Event()
    results = queue.Queue(maxsize=concurrency * 64)

    def worker() -> None:
        try:
            while not stop.is_set():
                with lock:
                    item = next(items, None)
                if item is None:
                    break
                txid, height = item
                results.put(("entry", entry_for(txid, height, rest.get(f"/rest/tx/{txid}.bin"))))
        except BaseException as exc:  # noqa: BLE001 - reported on the main thread
            results.put(("error", exc))
        finally:
            results.put(("done", None))

    threads = [threading.Thread(target=worker, daemon=True) for _ in range(max(1, concurrency))]
    for thread in threads:
        thread.start()
    finished = done = 0
    started = last = time.monotonic()
    while finished < len(threads):
        kind, value = results.get()
        if kind == "done":
            finished += 1
        elif kind == "error":
            stop.set()
            raise value
        else:
            write(value)
            done += 1
            now = time.monotonic()
            if now - last >= 30:
                rate = done / (now - started)
                log(f"transactions {done}/{len(wanted)} ({rate:.0f}/s, {(len(wanted) - done) / rate / 60:.1f} min left)")
                last = now


class Extraction:
    """Histories, transaction cache and records for one work directory."""

    def __init__(self, work: Path, selected: dict[str, dict], rest, concurrency: int, make_client, connections: int):
        self.work, self.selected, self.rest, self.concurrency = work, selected, rest, concurrency
        self.make_client, self.connections = make_client, connections
        (work / "history").mkdir(parents=True, exist_ok=True)
        scripts_path = work / "scripts.json"
        # Append-only so cached script indexes stay valid when addresses are added.
        self.scripts_list = json.loads(scripts_path.read_text()) if scripts_path.exists() else []
        known = {item["address"] for item in self.scripts_list}
        self.scripts_list += [dict(address=address, script=labels.address_script(address).hex())
                              for address in sorted(selected) if address not in known]
        write_json(scripts_path, self.scripts_list)
        self.scripts = {bytes.fromhex(item["script"]): index for index, item in enumerate(self.scripts_list)}
        self.index = {item["address"]: index for index, item in enumerate(self.scripts_list)}
        self.sh = {address: scripthash(labels.address_script(address)) for address in selected}
        self.cache = load_cache(work / "txs.jsonl")
        self.history, self.first_use = {}, {}

    def update(self, tip: int) -> None:
        """Bring every history and the transaction cache up to tip."""
        addresses = sorted(self.selected)
        histories = fulcrum_map(self.make_client, addresses, lambda client, address: update_history(
            client, self.work / "history", address, self.sh[address], tip + 1), self.connections)
        for address, (items, first) in zip(addresses, histories, strict=True):
            self.history[address] = [(SHARED_INTS.setdefault(height, height), sys.intern(txid)) for height, txid in items]
            self.first_use[address] = first
        height_of, required = {}, {}
        for address, items in self.history.items():
            generation = self.index[address] + 1
            for height, txid in items:
                height_of[txid] = height
                required[txid] = max(required.get(txid, 0), generation)
        wanted = sorted(((txid, height_of[txid]) for txid, generation in required.items()
                         if self.cache.get(txid, (0,))[0] < generation), key=lambda item: item[1])
        log(f"tip {tip}: {sum(map(len, self.history.values()))} history items, "
            f"{len(height_of)} transactions, {len(wanted)} to fetch")
        if not wanted:
            return
        with (self.work / "txs.jsonl").open("a") as stream:
            def write(entry: dict) -> None:
                stream.write(json.dumps(entry, separators=(",", ":")) + "\n")
                self.cache[entry["t"]] = compact(entry)
            fetch_transactions(self.rest, wanted, self.concurrency,
                               lambda txid, height, raw: cache_entry(txid, height, raw, self.scripts, height_of), write)


def build_records(history: dict[str, list], cache: dict[str, tuple], scripts_list: list[dict],
                  selected: dict[str, dict], tip: int) -> tuple[list[tuple], list[str]]:
    """(txid, vout, address, entity, created, spent or None, sats) for every listed output up to tip, plus problems."""
    problems, height_of = [], {}
    for items in history.values():
        for height, txid in items:
            if height <= tip and height_of.setdefault(txid, height) != height:
                problems.append(f"{txid} appears at heights {height_of[txid]} and {height}")
    spender = {}
    for txid in height_of:
        if txid not in cache:
            problems.append(f"{txid} was never fetched")
            continue
        inputs = cache[txid][2]
        for k in range(0, len(inputs), 2):
            prev, vout = inputs[k], inputs[k + 1]
            if spender.setdefault((prev, vout), txid) != txid:
                problems.append(f"{prev}:{vout} is spent by {spender[(prev, vout)]} and {txid}")
    if problems:
        return [], problems
    records, explained = [], defaultdict(set)
    for txid, height in height_of.items():
        outputs = cache[txid][1]
        for k in range(0, len(outputs), 3):
            vout, sats, index = outputs[k], outputs[k + 1], outputs[k + 2]
            address = scripts_list[index]["address"]
            if address not in selected:
                continue
            spend = spender.get((txid, vout))
            records.append((txid, vout, address, selected[address]["entity"], height,
                            height_of[spend] if spend else None, sats))
            explained[address].add(txid)
            if spend:
                explained[address].add(spend)
    for address, items in history.items():
        listed = {txid for height, txid in items if height <= tip}
        if listed != explained[address]:
            problems.append(f"{address}: {len(listed - explained[address])} history transactions neither pay nor "
                            f"spend it; {len(explained[address] - listed)} of its spends are missing from its history")
    records.sort(key=lambda record: (record[4], record[0], record[1]))
    return records, problems


def verify(client, rest: Rest, records: list[tuple], sh: dict[str, str], tip: int,
           make_client=None, connections: int = 1) -> tuple[dict, list[dict]]:
    """Compare the records' unspent outputs at tip with confirmed listunspent now, which may be later.
    Outputs confirmed above tip are ignored; a record missing from listunspent must be spent by a
    transaction in the address's history above tip or in its mempool. Returns (per address, mismatches)."""
    unspent = defaultdict(dict)
    for txid, vout, address, _, _, spent, sats in records:
        if spent is None:
            unspent[address][(txid, vout)] = sats

    def check(client, address: str):
        listed = {}
        for item in client.call("blockchain.scripthash.listunspent", sh[address]):
            if 0 < item["height"] <= tip:
                listed[(item["tx_hash"], item["tx_pos"])] = item["value"]
        ours = unspent[address]
        missing, spent_later = ours.keys() - listed.keys(), set()
        if missing:
            later = client.call("blockchain.scripthash.get_history", sh[address], tip + 1, 2 ** 31 - 1)
            for entry in later + client.call("blockchain.scripthash.get_mempool", sh[address]):
                raw = rest.get(f"/rest/tx/{entry['tx_hash']}.bin", missing_ok=True)
                if raw is not None:  # a mempool transaction can leave before it is read
                    spent_later.update(parse_tx(raw)[1])
        unexplained = sorted(missing - spent_later)
        extra = sorted(listed.keys() - ours.keys())
        wrong = sorted(key for key in listed.keys() & ours.keys() if listed[key] != ours[key])
        result = dict(verified=not (unexplained or extra or wrong), listunspent=len(listed),
                      spentAfterTip=len(missing & spent_later))
        mismatch = dict(address=address, recordsNotInListunspent=[f"{t}:{n}" for t, n in unexplained[:50]],
                        listunspentNotInRecords=[f"{t}:{n}" for t, n in extra[:50]],
                        amountDiffers=[f"{t}:{n}" for t, n in wrong[:50]],
                        counts=[len(unexplained), len(extra), len(wrong)]) if unexplained or extra or wrong else None
        return result, mismatch

    results, mismatches = {}, []
    addresses = sorted(sh)
    for address, (result, mismatch) in zip(addresses, fulcrum_map(
            make_client or (lambda: client), addresses, check, connections if make_client else 1), strict=True):
        results[address] = result
        mismatches += [mismatch] if mismatch else []
    return results, mismatches


def extract(args) -> int:
    entities = load_spec(args.spec)
    selected = select_addresses(entities, args.labels)
    if not selected:
        raise SystemExit("no catalog address matches the spec")
    log(f"{len(selected)} addresses from {args.labels.name}")
    client, rest = Fulcrum(args.fulcrum), Rest(args.rest)
    clients = lambda: Fulcrum(args.fulcrum)  # noqa: E731 - one more connection per thread
    run = Extraction(args.work, selected, rest, args.concurrency, clients, args.fulcrum_connections)
    # One frozen tip: a pass over hundreds of thousands of addresses outlasts several blocks, so the
    # records are built at this tip and the check accounts for later blocks address by address.
    tip, tip_hash = client.tip()
    log(f"Fulcrum tip {tip} {tip_hash}")
    run.update(tip)
    records, problems = build_records(run.history, run.cache, run.scripts_list, selected, tip)
    run.cache.clear()  # the records hold what verification needs; this frees most of the memory
    if problems:
        write_json(args.work / "extract-problems.json", problems)
        log(f"{len(problems)} consistency problems, first: {problems[0]}")
        return 1
    history = {address: len(items) for address, items in run.history.items()}
    transactions = len({txid for items in run.history.values() for _, txid in items})
    run.history.clear()  # verification needs only the records; this frees the rest of the histories
    results, mismatches = verify(client, rest, records, run.sh, tip, clients, args.fulcrum_connections)
    header = bytes.fromhex(client.call("blockchain.block.header", tip))
    if hashlib.sha256(hashlib.sha256(header).digest()).digest()[::-1].hex() != tip_hash:
        log(f"block {tip} was reorganised during the run; run extract again")
        return 1
    if mismatches:
        write_json(args.work / "verify-failures.json", dict(tip=tip, mismatches=mismatches))
        log(f"listunspent disagrees for {len(mismatches)} addresses; see verify-failures.json")
        return 1
    with gzip.open(args.work / "records.csv.gz", "wt", newline="", compresslevel=6) as stream:
        writer = csv.writer(stream)
        writer.writerow(RECORD_FIELDS)
        writer.writerows((*record[:5], "" if record[5] is None else record[5], record[6]) for record in records)
    per_address = defaultdict(lambda: dict(records=0, unspent=0, unspentSats=0))
    for _, _, address, _, _, spent, sats in records:
        per_address[address]["records"] += 1
        if spent is None:
            per_address[address]["unspent"] += 1
            per_address[address]["unspentSats"] += sats
    addresses = [dict(address=address, entity=selected[address]["entity"], scripthash=run.sh[address],
                      evidence=selected[address]["evidence"], history=history[address],
                      firstUse=run.first_use[address], **per_address[address], **results[address])
                 for address in sorted(selected)]
    totals = dict(addresses=len(addresses), historyItems=sum(item["history"] for item in addresses),
                  transactions=transactions,
                  records=len(records), unspent=sum(item["unspent"] for item in addresses),
                  unspentSats=sum(item["unspentSats"] for item in addresses),
                  verified=all(item["verified"] for item in addresses))
    write_json(args.work / "extract.json", dict(
        format="utxo-landscape-owner-extract-1", createdUtc=dt.datetime.now(dt.timezone.utc).isoformat(),
        startTip=tip, fulcrumTip=tip, fulcrumTipHash=tip_hash,
        labels=dict(file=args.labels.name, path=str(args.labels.resolve()), sha256=labels.sha256(args.labels)),
        entities=entities, totals=totals, addresses=addresses))
    log(f"{totals['records']} records, {totals['unspent']} unspent; listunspent matches every address at {tip}")
    return 0


# --- preflight ---------------------------------------------------------------------------

def running_jobs(folder: Path) -> list[str]:
    """pid files in folder whose process is a live landscape_owners.py run other than this one."""
    alive = []
    for path in sorted(folder.glob("*.pid")):
        try:
            pid = int(path.read_text().split()[0])
        except (ValueError, IndexError):
            continue
        command = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True).stdout
        if pid != os.getpid() and "landscape_owners.py" in command:
            alive.append(f"{path.name} ({pid})")
    return alive


class CountingClient:
    """A Fulcrum client that counts its calls and the whole-history requests Fulcrum refused."""

    def __init__(self, client):
        self.client, self.calls, self.refused = client, 0, 0

    def request(self, method: str, *params):
        self.calls += 1
        try:
            return self.client.request(method, *params)
        except (FulcrumError, OSError, ValueError):
            self.refused += method == "blockchain.scripthash.get_history" and len(params) == 1
            raise

    def call(self, method: str, *params):
        self.calls += 1
        return self.client.call(method, *params)


def preflight(args) -> int:
    """Cache the history of every spec address the extraction does not know yet and estimate the
    node work left. Fulcrum only: no transactions are fetched and scripts.json is not touched."""
    jobs = running_jobs(args.work.parent)
    if jobs:
        raise SystemExit(f"an owner job is running ({', '.join(jobs)}); leave the node alone until it ends")
    entities = load_spec(args.spec)
    selected = select_addresses(entities, args.labels)
    scripts_path = args.work / "scripts.json"
    known = {item["address"] for item in json.loads(scripts_path.read_text())} if scripts_path.exists() else set()
    cached = set()
    if (args.work / "txs.jsonl").exists():
        with (args.work / "txs.jsonl").open("rb") as stream:  # lines start {"t":"<txid>"; a cut-off last line is skipped
            cached = {int(line[6:22], 16) for line in stream if line.endswith(b"\n")}
    tip, tip_hash = Fulcrum(args.fulcrum).tip()
    folder = args.work / "history"
    folder.mkdir(parents=True, exist_ok=True)
    stats = {entity["id"]: dict(addresses=0, cached=0, new=0, empty=0, history=0, calls=0, refused=0,
                                seconds=0.0, pagerCallsBefore=0) for entity in entities}
    flagged, wanted = [], set()
    uncached = [address for address in sorted(selected) if address not in known]
    log(f"tip {tip}: {len(selected)} addresses, {len(uncached)} new, {len(cached)} cached transactions")
    for address in sorted(set(selected) & known):  # the extraction updates these from its cache
        item = stats[selected[address]["entity"]]
        item["addresses"] += 1
        item["cached"] += 1
        tsv = folder / f"{scripthash(labels.address_script(address))}.tsv"
        lines = tsv.stat().st_size // 72 if tsv.exists() else 0
        if lines >= FLAG_ITEMS:
            flagged.append(dict(address=address, entity=selected[address]["entity"], history=lines, cached=True))

    def one(client, address: str):
        calls, refused, began = client.calls, client.refused, time.monotonic()
        items, first = update_history(client, folder, address, scripthash(labels.address_script(address)), tip + 1)
        return items, first, client.calls - calls, client.refused - refused, time.monotonic() - began

    calls = refused = 0
    started = last = time.monotonic()
    results = fulcrum_map(lambda: CountingClient(Fulcrum(args.fulcrum)), uncached, one, args.fulcrum_connections)
    for number, (address, (items, first, spent_calls, spent_refused, seconds)) in enumerate(
            zip(uncached, results, strict=True), 1):
        item = stats[selected[address]["entity"]]
        item["addresses"] += 1
        item["new"] += 1
        item["empty"] += not items
        item["history"] += len(items)
        item["calls"] += spent_calls
        item["refused"] += spent_refused
        item["seconds"] += seconds
        calls, refused = calls + spent_calls, refused + spent_refused
        if first is not None:  # what the page-per-16,128-blocks pager would have needed
            item["pagerCallsBefore"] += 1 + -(-(tip + 1 - first) // MAX_SPAN)
        if len(items) >= FLAG_ITEMS:
            flagged.append(dict(address=address, entity=selected[address]["entity"], history=len(items)))
        wanted.update(int(txid[:16], 16) for _, txid in items)
        if time.monotonic() - last >= 60:
            last = time.monotonic()
            log(f"{number}/{len(uncached)} new addresses, {len(wanted)} transactions, {calls} calls")
            jobs = running_jobs(args.work.parent)
            if jobs:  # each address's cache files are complete, so a later run resumes here
                raise SystemExit(f"an owner job started ({', '.join(jobs)}); stopped after {number} addresses")
    for item in stats.values():
        item["seconds"] = round(item["seconds"], 1)
    new = sum(item["new"] for item in stats.values())
    history = sum(item["history"] for item in stats.values())
    totals = dict(addresses=len(selected), cached=len(selected) - new, new=new, historyItems=history,
                  transactions=len(wanted), transactionsInCache=len(wanted & cached), calls=calls,
                  refusedWholeHistories=refused, seconds=round(time.monotonic() - started, 1),
                  connections=args.fulcrum_connections,
                  pagerCallsBefore=sum(item["pagerCallsBefore"] for item in stats.values()))
    write_json(args.out, dict(
        format="utxo-landscape-owner-preflight-1", createdUtc=dt.datetime.now(dt.timezone.utc).isoformat(),
        tip=tip, tipHash=tip_hash, spec=str(args.spec.resolve()),
        labels=dict(file=args.labels.name, path=str(args.labels.resolve()), sha256=labels.sha256(args.labels)),
        entities=stats, totals=totals, flagged=flagged,
        estimate=dict(
            note=("Every transaction in a new address's history is fetched, cached or not: a cached entry records "
                  "only the outputs paying the addresses known when it was parsed. Addresses already in the "
                  "extraction add only the blocks since its last tip."),
            transactions=len(wanted), hoursAt440=round(len(wanted) / 440 / 3600, 2),
            hoursAt650=round(len(wanted) / 650 / 3600, 2), txCacheBytes=len(wanted) * 190,
            historyCacheBytes=history * 72)))
    log(f"{new} new addresses: {history} history items, {len(wanted)} transactions "
        f"({len(wanted & cached)} already cached), {calls} calls in {totals['seconds']} s; "
        f"{len(flagged)} flagged; wrote {args.out}")
    return 0


# --- owner dataset -------------------------------------------------------------------

def varuint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte, value = value & 0x7F, value >> 7
        if not value:
            out.append(byte)
            return bytes(out)
        out.append(byte | 0x80)


def encode_records(records: list[tuple[int, int, int, int]]) -> bytes:
    """Record file bytes for (created, entity, sats, life) tuples, sorted in that order."""
    records = sorted(records)
    out, previous = bytearray(MAGIC + struct.pack("<II", 1, len(records))), 0
    for created, entity, sats, life in records:
        if not (0 < sats <= MAX_SATS and 0 <= entity < MAX_ENTITIES and life >= 0
                and created + life < 0xFFFFFFFF):
            raise ValueError(f"record out of range: {(created, entity, sats, life)}")
        out += varuint(created - previous) + varuint(life) + varuint(sats) + varuint(entity)
        previous = created
    return bytes(out)


def evidence_summary(addresses: list[dict], entity: dict) -> list[dict]:
    summary = {kind: dict(addresses=set(), sources=set(), dates=[]) for kind in entity["evidenceTypes"]}
    for item in addresses:
        if item["entity"] == entity["id"]:
            for evidence in item["evidence"]:
                kind = summary[evidence["type"]]
                kind["addresses"].add(item["address"])
                kind["sources"].add(urllib.parse.urlsplit(evidence["source"]).hostname)
                kind["dates"].append(evidence["observed"])
    return [dict(type=kind, addresses=len(value["addresses"]), sources=sorted(value["sources"]),
                 firstObserved=min(value["dates"]), lastObserved=max(value["dates"]))
            for kind, value in summary.items() if value["dates"]]


def write_dataset(rows, extract_info: dict, tip: int, tip_hash: str, ident: str, out_root: Path) -> Path:
    """Write the owner dataset for (txid, vout, address, entity id, created, spent or None, sats) rows."""
    out = out_root / ident
    if out.exists() and any(out.iterdir()):
        raise SystemExit(f"{out} exists and is not empty")
    entities = extract_info["entities"]
    index = {entity["id"]: number for number, entity in enumerate(entities)}
    totals = [dict(records=0, unspent=0, unspentSats=0) for _ in entities]
    long, short = [], defaultdict(list)
    for _, _, _, entity_id, created, spent, sats in rows:
        if spent is not None and spent < created:
            raise ValueError(f"record spent at {spent} before its creation at {created}")
        if created > tip or sats == 0 or spent == created:
            continue
        life = 0 if spent is None or spent > tip else spent - created
        entity = index[entity_id]
        (long if life == 0 or life > SHORT_LIFE else short[created // SHORT_LIFE]).append((created, entity, sats, life))
        totals[entity]["records"] += 1
        if life == 0:
            totals[entity]["unspent"] += 1
            totals[entity]["unspentSats"] += sats
    out_root.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{ident}.", dir=out_root))
    try:
        staging.chmod(0o755)  # mkdtemp makes it private; the dataset is served and uploaded
        (staging / "short").mkdir()

        def save(name: str, records: list) -> dict:
            data = encode_records(records)
            (staging / name).write_bytes(data)
            return dict(file=name, records=len(records), bytes=len(data), sha256=hashlib.sha256(data).hexdigest())

        files = dict(long=save("long.bin", long),
                     short=[dict(chunk=chunk, **save(f"short/{chunk:04d}.bin", short[chunk])) for chunk in sorted(short)])
        summary = [dict(id=entity["id"], name=entity["name"], color=entity["color"],
                        addresses=sum(item["entity"] == entity["id"] for item in extract_info["addresses"]),
                        **totals[number], evidence=evidence_summary(extract_info["addresses"], entity))
                   for number, entity in enumerate(entities)]
        write_json(staging / "owners.json", dict(
            format="utxo-landscape-owners-1", id=ident,
            createdUtc=dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            tip=tip, tipHash=tip_hash, shortLife=SHORT_LIFE, entities=summary, files=files,
            source=dict(fulcrumTip=extract_info["fulcrumTip"],
                        labels=dict(file=extract_info["labels"]["file"], sha256=extract_info["labels"]["sha256"]),
                        method=extract_info.get("method", METHOD))))  # landscape_types.py states its own
        if out.exists():
            out.rmdir()
        staging.rename(out)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return out


def read_records(path: Path):
    with gzip.open(path, "rt", newline="") as stream:
        for row in csv.DictReader(stream):
            yield (row["txid"], int(row["vout"]), row["address"], row["entity"], int(row["created"]),
                   int(row["spent"]) if row["spent"] else None, int(row["sats"]))


def build(args) -> int:
    extract_info = json.loads((args.work / "extract.json").read_text())
    limit = extract_info.get("tip", extract_info["fulcrumTip"])  # an advance moves the records past Fulcrum's tip
    if not 0 <= args.tip <= limit:
        raise SystemExit(f"--tip must be at most the records' tip {limit}; run advance or extract")
    ident = args.id or f"o{args.tip}-{dt.date.today():%Y%m%d}"
    if not re.fullmatch(r"o\d{1,7}-\d{8}", ident):  # the form landscape/web/replay/owners.js accepts
        raise SystemExit(f"dataset id {ident!r} must look like o<tip>-<YYYYMMDD>")
    tip_hash = Rest(args.rest).get(f"/rest/blockhashbyheight/{args.tip}.hex").decode().strip()
    if not re.fullmatch(r"[0-9a-f]{64}", tip_hash):
        raise SystemExit(f"unexpected block hash reply {tip_hash[:80]!r}")
    out = write_dataset(read_records(args.work / "records.csv.gz"), extract_info, args.tip, tip_hash,
                        ident, args.out_root)
    manifest = json.loads((out / "owners.json").read_text())
    log(f"wrote {out}: long {manifest['files']['long']['records']} records, "
        f"{len(manifest['files']['short'])} short chunks")
    return 0


# --- advance ---------------------------------------------------------------------------

def outpoint_key(txid: str, vout: int) -> bytes:
    """An outpoint as a transaction input serializes it: the txid in internal byte order, then vout."""
    return bytes.fromhex(txid)[::-1] + vout.to_bytes(4, "little")


def record_rows(path: Path):
    """records.csv.gz rows as lists of strings, in RECORD_FIELDS order."""
    with gzip.open(path, "rt", newline="") as stream:
        reader = csv.reader(stream)
        if tuple(next(reader)) != RECORD_FIELDS:
            raise SystemExit(f"{path} does not start with the record header {','.join(RECORD_FIELDS)}")
        yield from reader


def scan_block(raw: bytes, scripts: dict[bytes, int], unspent: dict):
    """For each transaction of a serialized block that spends a key of unspent or pays a listed script:
    (txid in internal byte order, spent keys, paid outputs as (vout, sats, script index)). The caller
    updates unspent before the next transaction is read, so spends within the block are found."""
    count, pos = read_varint(raw, 80)
    for _ in range(count):
        start = pos
        segwit = raw[pos + 4] == 0 and raw[pos + 5] != 0
        inputs, pos = read_varint(raw, pos + (6 if segwit else 4))
        spends = []
        for _ in range(inputs):
            key = raw[pos:pos + 36]
            if key in unspent:
                spends.append(key)
            length, pos = read_varint(raw, pos + 36)
            pos += length + 4
        outputs, pos = read_varint(raw, pos)
        paid = []
        for vout in range(outputs):
            length, script = read_varint(raw, pos + 8)
            index = scripts.get(raw[script:script + length])
            if index is not None:
                paid.append((vout, int.from_bytes(raw[pos:pos + 8], "little"), index))
            pos = script + length
        body_end = pos
        if segwit:
            for _ in range(inputs):
                items, pos = read_varint(raw, pos)
                for _ in range(items):
                    length, pos = read_varint(raw, pos)
                    pos += length
        pos += 4
        if spends or paid:
            body = raw[start:start + 4] + raw[start + 6:body_end] + raw[pos - 4:pos] if segwit else raw[start:pos]
            yield hashlib.sha256(hashlib.sha256(body).digest()).digest(), spends, paid
    if pos != len(raw):
        raise ValueError("block length does not match its transactions")


def read_blocks(rest: Rest, first: int, last: int, parent: str, workers: int):
    """(height, hash, raw block) for first..last in order, fetched ahead on worker threads. Each block
    must extend the one before it and the first must extend parent, so a replaced base stops the run."""
    def fetch(height: int) -> tuple[str, bytes]:
        block_hash = rest.get(f"/rest/blockhashbyheight/{height}.hex").decode().strip()
        return block_hash, rest.get(f"/rest/block/{block_hash}.bin")

    heights = iter(range(first, last + 1))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        ahead = deque((height, pool.submit(fetch, height)) for height in itertools.islice(heights, workers * 4))
        while ahead:
            height, future = ahead.popleft()
            ahead.extend((h, pool.submit(fetch, h)) for h in itertools.islice(heights, 1))
            block_hash, raw = future.result()
            if raw[4:36][::-1].hex() != parent:
                raise SystemExit(f"block {height} does not extend {parent}: the chain changed at or below the "
                                 "records' tip; advance from an earlier extraction")
            if hashlib.sha256(hashlib.sha256(raw[:80]).digest()).digest()[::-1].hex() != block_hash:
                raise ValueError(f"block {height}: REST returned a block that does not hash to {block_hash}")
            parent = block_hash
            yield height, block_hash, raw


def advance(args) -> int:
    """Carry an extraction's records (or an earlier advance's) through the blocks after its tip."""
    started = time.monotonic()
    info = json.loads((args.work / "extract.json").read_text())
    if info.get("method") not in (None, ADVANCE_METHOD):
        raise SystemExit(f"{args.work} holds other records (its method is {info['method']!r}); advance follows addresses")
    base, base_hash = info.get("tip", info["fulcrumTip"]), info.get("tipHash", info["fulcrumTipHash"])
    rest = Rest(args.rest)
    tip = args.tip if args.tip is not None else json.loads(rest.get("/rest/chaininfo.json"))["blocks"] - REORG_DEPTH
    if tip <= base:
        raise SystemExit(f"the records already reach block {base}; nothing to advance to block {tip}")
    if args.out.exists() and any(args.out.iterdir()):
        raise SystemExit(f"{args.out} exists and is not empty")
    client = Fulcrum(args.fulcrum)
    fulcrum_tip = client.tip()[0]
    if fulcrum_tip < tip:
        raise SystemExit(f"Fulcrum is at block {fulcrum_tip}, below {tip}; its listunspent cannot check the result")
    addresses = info["addresses"]
    number = {item["address"]: index for index, item in enumerate(addresses)}
    scripts = {labels.address_script(item["address"]): index for index, item in enumerate(addresses)}
    unspent = {}  # outpoint key -> (address number, sats, the new record, or None for an earlier one)
    for row in record_rows(args.work / "records.csv.gz"):
        if not row[5]:
            unspent[outpoint_key(row[0], int(row[1]))] = (number[row[2]], int(row[6]), None)
    log(f"{len(addresses)} addresses, {len(unspent)} unspent records at block {base}; reading blocks to {tip}")

    added, closed, history, first, transactions = [], {}, defaultdict(int), {}, 0
    tip_hash = base_hash
    for height, tip_hash, raw in read_blocks(rest, base + 1, tip, base_hash, args.block_workers):
        for txid, spends, paid in scan_block(raw, scripts, unspent):
            touched = set()
            for key in spends:
                index, _, record = unspent.pop(key)
                touched.add(index)
                if record is None:
                    closed[key] = height
                else:
                    record[5] = height
            for vout, sats, index in paid:
                item = addresses[index]
                record = [txid[::-1].hex(), vout, item["address"], item["entity"], height, None, sats]
                added.append(record)
                unspent[txid + vout.to_bytes(4, "little")] = (index, sats, record)
                touched.add(index)
            transactions += 1
            for index in touched:
                history[index] += 1
                first.setdefault(index, height)
        if height % 500 == 0 or height == tip:
            log(f"block {height}: {len(added)} new records, {len(closed)} earlier ones spent, {len(history)} addresses touched")

    # Every touched address and a sample of the others against listunspent: an untouched address keeps
    # the unspent set its earlier check confirmed, unless the scan missed a transaction.
    untouched = [index for index in range(len(addresses)) if index not in history]
    check = set(history) | set(random.Random(tip).sample(untouched, min(args.sample, len(untouched))))
    rows = [(key[:32][::-1].hex(), int.from_bytes(key[32:], "little"), addresses[index]["address"], None, None, None, sats)
            for key, (index, sats, _) in unspent.items() if index in check]
    sh = {addresses[index]["address"]: addresses[index]["scripthash"] for index in check}
    results, mismatches = verify(client, rest, rows, sh, tip, lambda: Fulcrum(args.fulcrum), args.fulcrum_connections)
    args.out.mkdir(parents=True, exist_ok=True)
    if mismatches:
        write_json(args.out / "verify-failures.json", dict(tip=tip, mismatches=mismatches))
        log(f"listunspent disagrees for {len(mismatches)} of {len(check)} addresses; see verify-failures.json")
        return 1
    if rest.get(f"/rest/blockhashbyheight/{tip}.hex").decode().strip() != tip_hash:
        log(f"block {tip} was reorganised during the run; run advance again")
        return 1

    added.sort(key=lambda record: (record[4], record[0], record[1]))
    temporary, written, replaced = args.out / "records.csv.gz.tmp", 0, 0
    with gzip.open(temporary, "wt", newline="", compresslevel=6) as stream:
        writer = csv.writer(stream)
        writer.writerow(RECORD_FIELDS)
        for row in record_rows(args.work / "records.csv.gz"):
            if not row[5] and (spent := closed.get(outpoint_key(row[0], int(row[1])))) is not None:
                row[5], replaced = spent, replaced + 1
            writer.writerow(row)
            written += 1
        writer.writerows((*record[:5], "" if record[5] is None else record[5], record[6]) for record in added)
        written += len(added)
    if replaced != len(closed) or written != info["totals"]["records"] + len(added):
        raise RuntimeError(f"{args.work / 'records.csv.gz'} changed during the run")
    os.replace(temporary, args.out / "records.csv.gz")

    unspent_of, records_of = defaultdict(lambda: [0, 0]), defaultdict(int)
    for index, sats, _ in unspent.values():
        unspent_of[index][0] += 1
        unspent_of[index][1] += sats
    for record in added:
        records_of[number[record[2]]] += 1
    for index, item in enumerate(addresses):
        item["history"] += history.get(index, 0)
        if item["firstUse"] is None and index in first:
            item["firstUse"] = first[index]
        item["records"] += records_of.get(index, 0)
        item["unspent"], item["unspentSats"] = unspent_of.get(index, (0, 0))
        item.update(results.get(item["address"], {}))
    totals = dict(info["totals"], historyItems=sum(item["history"] for item in addresses),
                  transactions=info["totals"]["transactions"] + transactions, records=written,
                  unspent=len(unspent), unspentSats=sum(sats for _, sats, _ in unspent.values()),
                  verified=all(item["verified"] for item in addresses))
    run = dict(fromTip=base, fromHash=base_hash, tip=tip, tipHash=tip_hash, blocks=tip - base,
               transactions=transactions, newRecords=len(added),
               spentRecords=len(closed) + sum(record[5] is not None for record in added),
               touchedAddresses=len(history), checkedAddresses=len(check), seconds=round(time.monotonic() - started))
    out = dict(format=info["format"], createdUtc=dt.datetime.now(dt.timezone.utc).isoformat(),
               startTip=info["startTip"], fulcrumTip=info["fulcrumTip"], fulcrumTipHash=info["fulcrumTipHash"],
               tip=tip, tipHash=tip_hash, labels=info["labels"], method=ADVANCE_METHOD,
               advances=[*info.get("advances", []), run])
    out.update({key: value for key, value in info.items() if key not in out}, totals=totals)
    write_json(args.out / "extract.json", out)
    log(f"block {tip}: {written} records, {len(unspent)} unspent; {len(added)} new and {run['spentRecords']} spent "
        f"in {run['blocks']} blocks; listunspent matches all {len(check)} checked addresses; {run['seconds']} s")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    fetch = commands.add_parser("fetch-sources", help="archive exchanges' published address lists as supplements")
    fetch.add_argument("--registry", type=Path, default=sources.REGISTRY)
    fetch.add_argument("--out", type=Path, required=True, help="research folder, e.g. labels-YYYYMMDD/research")
    fetch.add_argument("--source", action="append", default=[], help="source id to run (repeatable; default: all active)")
    fetch.add_argument("--reuse", type=Path, action="append", default=[],
                       help="earlier research folder whose recorded archives are linked instead of downloaded")
    fetch.add_argument("--discover", action="store_true", help="instead, archive the seed lists into candidates.json")
    fetch.add_argument("--tagpacks-dir", type=Path, help="GraphSense checkout, for --discover")
    fetch.add_argument("--catalog", type=Path, help="current catalog folder, for --discover")
    report = commands.add_parser("coverage-report", help="summarise a built label catalog per entity")
    report.add_argument("--labels", type=Path, required=True, help="catalog folder, labels-YYYYMMDD")
    report.add_argument("--registry", type=Path, default=sources.REGISTRY)
    report.add_argument("--research", type=Path, required=True)
    report.add_argument("--out", type=Path, required=True, help="JSON path; the Markdown is written beside it")
    pre = commands.add_parser("preflight", help="cache new addresses' histories and estimate the extraction")
    ext = commands.add_parser("extract", help="trace every output paying the spec's addresses")
    for command in (pre, ext):
        command.add_argument("--spec", type=Path, required=True)
        command.add_argument("--labels", type=Path, required=True,
                             help="resolved catalog CSV, e.g. labels_extended_resolved.csv")
        command.add_argument("--fulcrum", required=True, help="host:port of a plaintext Fulcrum server")
        command.add_argument("--work", type=Path, required=True)
        # Each request waits about one network round trip; 8 connections stay under Fulcrum's per-client limit.
        command.add_argument("--fulcrum-connections", type=int, default=8,
                             help="parallel Fulcrum connections for histories and listunspent (default 8)")
    pre.add_argument("--out", type=Path, required=True, help="preflight JSON")
    ext.add_argument("--rest", required=True, help="Bitcoin Core REST base URL")
    # The node is disk-bound: more parallel reads only queue in bitcoind's work queue.
    ext.add_argument("--concurrency", type=int, default=12, help="parallel REST requests (default 12)")
    adv = commands.add_parser("advance", help="carry the records through the blocks after their tip")
    adv.add_argument("--work", type=Path, required=True, help="folder with extract.json and records.csv.gz")
    adv.add_argument("--out", type=Path, required=True, help="new folder for the advanced pair")
    adv.add_argument("--rest", required=True, help="Bitcoin Core REST base URL")
    adv.add_argument("--fulcrum", required=True, help="host:port of a plaintext Fulcrum server")
    adv.add_argument("--tip", type=int, help=f"last block to read (default: the node's tip less {REORG_DEPTH})")
    adv.add_argument("--sample", type=int, default=2000,
                     help="untouched addresses also checked against listunspent (default 2000)")
    adv.add_argument("--fulcrum-connections", type=int, default=8)
    adv.add_argument("--block-workers", type=int, default=4, help="blocks fetched ahead in parallel (default 4)")
    bld = commands.add_parser("build", help="cut the records at a landscape tip into an owner dataset")
    bld.add_argument("--work", type=Path, required=True)
    bld.add_argument("--tip", type=int, required=True)
    bld.add_argument("--rest", required=True)
    bld.add_argument("--out-root", type=Path, required=True)
    bld.add_argument("--id", help="dataset id; default o<tip>-<today>")
    args = parser.parse_args(argv)
    if args.command == "fetch-sources" and args.discover:
        print(json.dumps(sources.discover(args.registry, args.out, args.tagpacks_dir, catalog=args.catalog), indent=2))
        return 0
    if args.command == "fetch-sources":
        return sources.fetch_sources(args.registry, args.out, args.source, args.reuse)
    if args.command == "coverage-report":
        print(json.dumps(sources.coverage_report(args.labels, args.registry, args.research, args.out), indent=2))
        return 0
    return dict(preflight=preflight, extract=extract, advance=advance, build=build)[args.command](args)


if __name__ == "__main__":
    sys.exit(main())

