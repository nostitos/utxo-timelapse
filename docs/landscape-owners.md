# Landscape owner data

The 3D landscape's **Owners** view lights the outputs that pay an exchange's known
addresses at the current block and dims everything else, laid flat under the lit exchanges'
hills (Flatten the rest, on by default) or left at its own height, or hides it with Hide the rest; only the lit exchanges' spends
flash. It follows each output from the
block that created it to the block that spent it, so the highlight stays exact while you
step or play through history. The data is built offline by `scripts/landscape_owners.py`
from exact addresses: the ones a list names, and a few wallets accepted from the chain inference
(the inferred tier below). The extraction clusters nothing: an address the catalog does not name is
never followed, and change outputs go dark the moment they leave a catalog address.

## Sources and evidence tiers

The entity spec, [`scripts/landscape_owners_entities.json`](../scripts/landscape_owners_entities.json),
names each entity's id, display name, colour, the entity name in the label catalog and the
evidence types it accepts. Every exchange accepts all the types the catalog holds for it: its own
disclosures and the addresses others attribute to it (the reported tier), so suspected addresses are
lit too and the app says which kind each count is. Eight historic exchanges that GraphSense files
under services (AllCoin, BitNZ, BitoEX, BtcExchange.ro, Coin-Swap, Cryptorush, HaoBTC, MPEx) were
added by name. Okcoin's lists count as OKX's: Okcoin was OKX's US arm, and both exchanges' lists name
the same 2,324 wallets. The spec contains no addresses. Addresses come
from the label catalog that `scripts/address_coverage_labels.py` builds (see
[address-coverage-labels.md](address-coverage-labels.md)); the extraction reads its
`labels_extended_resolved.csv`, in which conflicting addresses are already excluded.

| `evidence_type` | Tier | Meaning |
| --- | --- | --- |
| `service_disclosure` | operator | Exact address in a file the operator published, archived from the operator or, when it no longer serves the file, from the Wayback Machine |
| `service_disclosure_via_graphsense` | operator | An operator disclosure as transcribed in the pinned GraphSense packs |
| `service_disclosure_via_aggregator` | operator | DefiLlama's list for an exchange whose cited wallet page is the operator's own, when the operator publishes a list |
| `third_party_exact_tag` | reported | An exact tag from another provider: DefiLlama citing another page or none, and the BitcoinTemporalGraph dataset |
| `third_party_exact_tag_via_graphsense` | reported | WalletExplorer, Chain.info and BitInfoCharts tags in the pinned GraphSense snapshot |
| `onchain_hot_wallet_succession` | inferred | A wallet that an exchange's known deposit addresses consolidate into: proposed by `landscape_owners_infer.py`, accepted by a person, with its witness transaction archived ([landscape-owner-inference.md](landscape-owner-inference.md)). No list names it |

An entity lights inferred addresses only when its spec entry accepts the type; Binance and Kraken do.
The catalog takes an inferred address only where no list names it for someone else, and the app counts
it apart: "1 inferred from its transactions".

The sources are listed in [`scripts/landscape_owners_sources.json`](../scripts/landscape_owners_sources.json),
one entry per source: id, canonical entity, how its files are found (`fetch`) and read (`parse`), URL
or pattern, cadence, evidence type, stated licence, the hosts that count as the operator's own,
status and a note. Exchanges with no usable list stay in it with the reason, as `no_public_list`,
`reported_only`, `blocked_login`, `blocked_antibot` or `deferred`. `fetch-sources`
([`landscape_owners_sources.py`](../scripts/landscape_owners_sources.py)) runs
the active ones, and a deferred source that has an adapter only when it is named: Bitget's API serves 10
wallet rows per request with no coin filter and lists Bitcoin rows in runs of about 500 among the other
coins, so `--source bitget` samples a page every 250 ids of the newest snapshot, reads on from each page
that holds Bitcoin rows until one holds none, and keeps every reply in `research/bitget/<audit>.jsonl`. That is hours at one request a second; a rerun asks only for the pages
it lacks, and the supplement records the BTC it read beside the total Bitget states.
Each source archives every file it reads under `research/<id>/` with its URL, fetch time,
SHA-256 and licence, keeps Bitcoin mainnet rows only, and writes `<id>_labels.csv`,
`<id>_rejected.csv` and `<id>_supplement.json`, the manifest the label script loads. A file without a
recognisable address table fails its source; `fetch_report.json` records every outcome and the other
sources still run.

- Every published snapshot is read: monthly patterns (Binance, Bybit), every link on OKX's download
  page and its Wayback captures (plus eight March–May 2024 files that neither lists, found by trying
  every hour of those months on its file host), APIs that list files (Okcoin, KuCoin), every version of a file in Git
  (HTX, Bitfinex, SwissBorg), daily lists (Korbit, MEXC), every page (Bitstamp) and every Wayback capture
  of pages edited in place (NBX, BingX, CEX.IO, Deribit, Coinbase's cbBTC reserves). A 403 or 404 is
  recorded as not published. Files an operator withdrew come from the Wayback Machine: BitMEX's
  2021 reserves (the exchange closed in 2026), Gemini's Trust Center list and Deribit's page.
- A run also reads every file the previous run archived for the same source (the `--reuse` folders),
  so a list the operator rewrites or withdraws keeps the addresses it named. When the Wayback Machine
  does not answer, the source's counts say `wayback: unavailable` and it reads no new captures that run.
- Rows naming a third-party custodian, such as Ceffu, are excluded and listed, as is WOO X's only
  disclosed BTC address, which a custodian holds. BTC on other networks (BEP20, TRC20, Lightning,
  layer 2s) is counted and dropped. Strings that are not Bitcoin mainnet addresses are rejected with
  the reason.
- Each address keeps the rows of the first and last files of a source that list it, and the note says
  how many files did; the manifest lists every file. This keeps OKX's lists, which name 20,000 to
  135,000 BTC addresses each, from multiplying the catalog.
- Labels from paid analytics platforms are never used: DefiLlama entries whose wallet page or list is
  on Arkham or Nansen (Coinsquare, CoinDCX) are excluded, as is GraphSense's Nansen-sourced SwissBorg pack.

A listed address counts as the entity's across its whole history, before and after the list that
names it. A snapshot is not proof of control outside it, and customer deposit addresses and wallets
known only by inference are absent, so the highlight shows a lower bound of what the exchange holds.
The app's provenance note says the same. `coverage-report` writes the per-entity summary of a built
catalog (addresses by evidence type, operator and reported counts, observed dates, snapshot months
and gaps, script types and sources) with its conflicts, rejections, custodian exclusions and the
candidates that have no usable public addresses. `fetch-sources --discover` archives the candidate
seed lists (DefiLlama, CoinGecko, CoinMarketCap, GraphSense exchange actors, Glassnode's documented
exchanges and the current catalog) into `research/candidates.json`.

Binance's main hot wallet, `bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h`, went quiet around block
973,750 (late October 2026). No published list names its successor yet. The inference proposed
`bc1qhp7n…`, which 18,913 of Binance's deposit addresses consolidate into from block 974,354, and it
was accepted on 16 November 2026 as an inferred address, as was a Kraken wallet (`bc1qx9n8…`) that
322,393 Kraken-attributed addresses pay.

## Requirements

- **Fulcrum** 2.x over plaintext TCP, with ranged history,
  `blockchain.scripthash.get_history(scripthash, from_height, to_height)` (items with
  from ≤ height < to), and `blockchain.scripthash.get_first_use`. The largest histories are HTX's
  `1HckjUp…` (~3.70 million items) and Binance's `bc1qm34l…` (~2.37 million), so Fulcrum's history
  cap must be at least 5,000,000. On Umbrel set it in the Fulcrum app's settings as the custom
  environment variable `MAX_HISTORY=5000000`; the `max-history` lines in `fulcrum.conf` are ignored because
  Umbrel starts Fulcrum from environment settings. Fulcrum's client buffer is 10 MB. The first request
  for an address the cache lacks asks for its whole confirmed history: most histories are small, and
  one request replaces a page per 16,128 blocks. Fulcrum refuses or drops it when the reply would not
  fit (a big hot wallet), and that address is then read in height pages of at most 30,000 items and
  16,128 blocks. A page that fails or times out is halved, and pages grow again where history is
  sparse. Cached addresses are only extended by range. Do not subscribe to hot-wallet scripthashes.
- **Bitcoin Core REST** with `txindex`, through a dedicated tunnel at `http://127.0.0.1:18352`.
  Transactions are fetched as `/rest/tx/<txid>.bin` over 12 keep-alive connections (`--concurrency`)
  at 330 to 655 per second: the first extraction of all 185 exchanges fetched 21.5 million uncached
  transactions in about nine hours. The node's disk is the limit: at 48 connections its load average
  rose from 2.5 to 11.6 with 76% iowait for only about 20% more throughput, so keep the default. 503 replies and
  dropped connections are retried for up to 15 minutes, which leaves time to restart the tunnel:
  ```sh
  python3 '/Volumes/4T Data/buv_owners/daemon.py' '/Volumes/4T Data/buv_owners/tunnel.log' \
    '/Volumes/4T Data/buv_owners/tunnel.pid' '/Volumes/4T Data/buv_owners' -- \
    python3 '/Volumes/4T Data/buv_owners/tunnel.py' -C
  ```
- Python 3.10+ with PyYAML, which the label script needs: `'/Volumes/4T Data/buv_coverage/.venv/bin/python'`,
  and `pdftotext` (Poppler) for KuCoin's PDF reports.
- **Memory**: `extract` holds every history, the transaction cache and the records at once. A pass over
  the 687,047 addresses selected from `labels-20261103` (29.1 million transactions, 41.5 million history
  items) needs about 24 GB at its peak, while it builds the records, estimated from the measured 366 bytes
  per cached transaction and 64 per history item. Check `memory_pressure` first and quit large apps:
  macOS moves what does not fit to swap on the startup disk.

## Commands

Run from the repository root; `PY` is the coverage Python, `DATE` the build date.

```sh
PY='/Volumes/4T Data/buv_coverage/.venv/bin/python'
OWNERS='/Volumes/4T Data/buv_owners'

# 1. Every active registry source -> one supplement each, reusing archives an earlier run recorded.
#    Reruns fetch only new or changed files; --source <id> runs one source. The arrays keep the
#    space in these paths inside one argument.
reuse=(); for d in "$OWNERS/labels-<previous date>/research"/*/; do reuse+=(--reuse "$d"); done
"$PY" scripts/landscape_owners.py fetch-sources --out "$OWNERS/labels-$DATE/research" "${reuse[@]}"
"$PY" scripts/landscape_owners.py fetch-sources --discover --out "$OWNERS/labels-$DATE/research" \
  --tagpacks-dir '/Volumes/4T Data/buv_coverage/916828-966827/labels/sources/graphsense-tagpacks' \
  --catalog "$OWNERS/labels-<previous date>"

# 2. The label catalog, with the reported tier, the older primary supplement and every new one,
#    then its coverage report.
supplements=(); for f in "$OWNERS/labels-$DATE"/research/*/*_supplement.json; do supplements+=(--supplement "$f"); done
"$PY" scripts/address_coverage_labels.py --output "$OWNERS/labels-$DATE" \
  --tagpacks-dir '/Volumes/4T Data/buv_coverage/916828-966827/labels/sources/graphsense-tagpacks' \
  --include-reported \
  --supplement '/Volumes/4T Data/buv_coverage/916828-966827/labels/research/primary_exchange_supplement.json' \
  "${supplements[@]}"
"$PY" scripts/landscape_owners.py coverage-report --labels "$OWNERS/labels-$DATE" \
  --research "$OWNERS/labels-$DATE/research" --out "$OWNERS/labels-$DATE/coverage_report.json"

# 2b. History of the addresses new to the extraction, into its cache, and the work left (Fulcrum
#     only; refuses to start while another owner job runs).
"$PY" scripts/landscape_owners.py preflight --spec scripts/landscape_owners_entities.json \
  --labels "$OWNERS/labels-$DATE/labels_extended_resolved.csv" --fulcrum 192.168.8.234:50002 \
  --work "$OWNERS/extract" --out "$OWNERS/labels-$DATE/preflight.json"

# 3. Every output paying the selected addresses, verified at Fulcrum's tip (about 12 hours for the 687,047
#    addresses of labels-20261103, 21.5 million transactions at 330 to 655 a second).
"$PY" scripts/landscape_owners.py extract --spec scripts/landscape_owners_entities.json \
  --labels "$OWNERS/labels-$DATE/labels_extended_resolved.csv" \
  --fulcrum 192.168.8.234:50002 --rest http://127.0.0.1:18352 --work "$OWNERS/extract"

# 3b. Or, with the same addresses, the newest records carried through the blocks after them
#     (about 18 minutes for 3,027 blocks); --work is the extraction or the last advance folder.
"$PY" scripts/landscape_owners.py advance --work "$OWNERS/extract" --out "$OWNERS/advance-$DATE" \
  --rest http://127.0.0.1:18352 --fulcrum 192.168.8.234:50002

# 4. The owner dataset at the landscape release's tip from the newest records (the extraction or the
#    last advance), then its check against that dataset.
"$PY" scripts/landscape_owners.py build --work "$OWNERS/advance-$DATE" --tip <tip> \
  --rest http://127.0.0.1:18352 --out-root "$OWNERS"
node landscape/tools/owners-check.mjs --data "/Volumes/4T Data/buv_render/landscape_<tip>" \
  --owners "$OWNERS/o<tip>-$DATE"
```

Run the extraction detached so it outlives the shell, for example with
`python3 "$OWNERS/daemon.py" "$OWNERS/extract.log" "$OWNERS/extract.pid" "$PWD" -- "$PY" scripts/landscape_owners.py extract …`.

`extract` freezes Fulcrum's tip, reads every address's confirmed history up to it (as above, over
`--fulcrum-connections` connections, default 8, since each request costs about one network round
trip), and fetches each history transaction once. Its append-only cache keeps, per transaction, its
height, the outputs paying listed scripts (vout, sats, script index) and the inputs that spend any
history transaction. It builds one record per output at that tip: txid, vout, address, entity,
created, spent (empty when unspent) and sats, in `records.csv.gz`. A run over hundreds of thousands
of addresses outlasts several blocks, so it does not chase the tip; rerun it to move forward.

`advance` moves those records to a later block without asking Fulcrum about every address. It holds
only the unspent records of `--work` (an extraction or an earlier advance) and reads every block after
their tip, up to `--tip` (default: the node's tip less 6), whole from `/rest/block/<hash>.bin`. In
each transaction an input that spends an unspent record closes it at that block, and an output paying
a listed script becomes a new record, so outputs created and spent inside the range are kept too. It
then checks every address the blocks touched, and `--sample` others (2,000), against Fulcrum's
`listunspent` exactly as `extract` does, and writes `records.csv.gz` and `extract.json` into the new
`--out` folder; `--work` is left as it was. `extract.json` keeps the extraction's `fulcrumTip`, adds
`tip`, `tipHash` and one `advances` entry per run, and updates each address's history, first use,
records and unspent outputs. `build` reads that folder as it reads an extraction. Addresses new to the
catalog still need `preflight` and `extract`, which read their whole history.

On December 10, 2026 `advance` carried the November 18 extraction (710,170 addresses at block
976,524) through 3,027 blocks to 979,551 in 17.5 minutes, peaking at 5.1 GB: 13.5 minutes reading
blocks, 3.5 minutes checking 15,072 addresses and writing. The Mac's CPU stays almost idle; the link
to the node sets the pace, about 4 blocks (8 MB) a second through the tunnel with its `-C`
compression (3 a second without it), and 8 parallel fetches instead of the default 4 hardly help.
`build` then took 2 minutes and 7.4 GB, and `owners-check` 78 s.

`build --tip T` keeps records created at or below T with more than 0 sats, drops records spent in
the block that created them, and counts outputs spent after T as unspent. It reads T's hash from
`/rest/blockhashbyheight/T.hex` and writes `o<T>-<YYYYMMDD>` (or `--id`): `owners.json`, `long.bin`
for outputs unspent at T or alive longer than 4,032 blocks, and `short/NNNN.bin` for the rest, grouped
by `floor(created / 4032)`. Empty chunks are omitted. The record format is in
[landscape/SPEC.md](../landscape/SPEC.md) §4 (owner files). An existing non-empty output directory is
never overwritten; files are written into a staging directory that is renamed when complete.

The app downloads `long.bin` whole as soon as any owner is lit, and the short chunks around the
current block. For `o974310-20261104` that is an 81 MB file of 11.2 million records, and the tab holds about
470 MB more while owners are lit (measured in Chrome), whichever owners they are.

## Verification

- Every transaction's txid is recomputed from the bytes REST returned.
- Each address's history must equal the set of transactions that pay it or spend its outputs.
  A transaction seen at two heights, an outpoint spent twice or a transaction never fetched
  stops the run with `extract-problems.json`.
- Each address's unspent records at the frozen tip must equal its confirmed `listunspent`, read
  afterwards, exactly: same outpoints, same amounts. Outputs confirmed above the tip are ignored,
  and a record missing from `listunspent` must be spent by a transaction in that address's history
  above the tip or in its mempool. Any other difference writes `verify-failures.json` and exits
  with status 1, as does a tip block that was reorganised during the run.
- `advance` requires each block to extend the one before it, and the first to extend the records'
  tip; when the chain has replaced that block it stops before writing anything, and the next run
  starts from an earlier folder. An address no new block touched keeps the unspent set its earlier
  check confirmed, so it checks the touched addresses and a random sample of the rest the same way.
- `extract.json` records, per address, its evidence, history size, first use, records, unspent
  outputs and sats, and whether it verified, plus the totals, both tips and the label file's SHA-256.
- `owners-check.mjs` matches every owner creation and spend against that block's landscape
  changes, the tip hash against the dataset, and every owned cell against the cell's own totals.

Tests: `"$PY" -m unittest scripts/tests/test_landscape_owners.py scripts/tests/test_landscape_owners_sources.py scripts/tests/test_address_coverage_labels.py`.

## Refreshing the owner data

The owner refresh is not part of a routine site or 3D update: ask the founder before running `advance`,
`extract`, `build` or the publish steps. A landscape release keeps the published owner data, which can
end at an earlier block. To bring the same addresses to a newer block, run `advance` from the newest
records (the `extract` work folder or the last `advance-<date>` folder), then step 4 below: about
half an hour in all for a month of blocks. To change the addresses (`extract` rereads every address's
history: 1 h 48 min for the 710,170 of `labels-20261116` on November 18):

1. Run `fetch-sources` into a new `labels-$DATE/research` with `--reuse` pointing at the previous run's
   research folders (it reads every `*.json` manifest there), so archived files are linked instead of
   downloaded, files the previous run read are read again, and only new months, new captures and
   changed live lists are fetched. Two sources need their new files added to the registry by hand:
   CoinEx's listing API refuses connections from Canada, and Phemex names its script bundle per deployment.
2. Carry the accepted inferences forward: against a current inference run,
   `landscape_owners_infer.py accept --carry <previous>/research/inferred/inferred_supplement.json --out
   labels-$DATE/research/inferred` keeps the ones the run still claims and lists the ones it dropped
   ([landscape-owner-inference.md](landscape-owner-inference.md)). Then rebuild the catalog into
   `labels-$DATE` and write its coverage report.
3. Run `preflight`, then `extract` with the same `--work`. It fetches only history pages newer than each
   address's cached height, from six blocks before it to allow for reorganisations, and only new
   transactions. A newly listed address gets its whole history, and every transaction in it is
   fetched again so outputs paying it are recorded.
4. `build --tip` the current landscape tip, run `owners-check`, then publish.

## Adding an exchange

1. Get its exact addresses into the label catalog: a registry entry using an existing `fetch` and
   `parse`, or a new parser in `landscape_owners_sources.py` with a test on a trimmed layout of the real
   file. Add its spelling variants to `ALIASES` in `address_coverage_labels.py`.
2. Append an entity to the spec: `id` (`[a-z0-9-]{1,32}`, used in links as `#own=<id>`), `name`,
   `color` (`#RRGGBB`), `catalogEntity` and `evidenceTypes` (every type the catalog holds for it).
   Up to 254 entities fit the record format; the spec's order is the entity index, so new entities go
   at the end. Pick a colour far from the others, from white (shared cells) and from every look's
   spend-flash colour (warm white, gold, red in Paper), and from the grey the app lights its small
   owners in together (Other exchanges, landscape/SPEC.md §8); the spec test checks the distances. `build`
   copies the colours from the extraction summary, so a colour change needs `extract` (which then
   fetches nothing new) before `build`.
3. Rerun `preflight` and `extract` with the same work directory, then `build`. An address whose history
   exceeds Fulcrum's history cap fails loudly; raise the cap rather than skipping it.

## Publishing and rollback

Follow "Publish owner data" in [cloudflare/utxo-landscape-worker/README.md](../cloudflare/utxo-landscape-worker/README.md).

## Files

| Path | Contents |
| --- | --- |
| `<work>/scripts.json` | Address and scriptPubKey list; append-only so cached script indexes stay valid |
| `<work>/history/<scripthash>.tsv`, `.json` | Confirmed history (height, txid), and the height it is complete through |
| `<work>/txs.jsonl` | Transaction cache: `t` txid, `h` height, `g` script count when parsed, `o` listed outputs, `i` history inputs |
| `<work>/records.csv.gz`, `extract.json` | One row per output, and the extraction summary |
| `advance-<date>/records.csv.gz`, `extract.json` | The same pair carried to a later block by `advance`; the input of the next `advance` or `build` |
| `labels-<date>/research/<id>/` | One source's archives, `fetch_state.json`, `<id>_labels.csv`, `<id>_rejected.csv` and `<id>_supplement.json` |
| `labels-<date>/research/fetch_report.json`, `candidates.json` | Each source's last outcome; the candidate exchanges and their seed lists |
| `labels-<date>/coverage_report.json`, `.md`, `preflight.json` | Per-entity coverage of the catalog; the node work left for the new addresses |
| `o<tip>-<date>/` | `owners.json`, `long.bin` and `short/NNNN.bin` (230 MB for `o974310-20261104`: 185 exchanges, 33.4 million records) |

Generated data lives under `/Volumes/4T Data/buv_owners/` and is never committed.
