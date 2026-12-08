# Landscape type data

The 3D landscape's Owners menu has a second section, **Types**, that lights the coins of coinjoin
transactions by protocol: Whirlpool, Wasabi 1, Wasabi 2 and JoinMarket. Each protocol has up to
three rows:

| Row | Id | Coins |
| --- | --- | --- |
| New entrants | `<protocol>-in` | Coins from outside the lists that one of its coinjoins spends, lit from their creation to that coinjoin. Their spend is fresh money entering |
| Mixed | `<protocol>` | A coinjoin's outputs in WabiSabi's standard denominations for Wasabi 2, and in an amount shared with another output of the transaction for the rest. These are the coins that remix |
| Change | `<protocol>-change` | Its other outputs: change and coordinator fees. A Whirlpool mix has none |

It works like the
owner highlight ([landscape-owners.md](landscape-owners.md)): each coin is followed from the
block that created it to the block that spent it, so the highlight is exact at every block. Type
data is a second dataset in the owner format, served at `/types/`. Owners and types are lit one
kind at a time, so the browser holds one dataset's records.

## Source

The transaction list is the [CRoCS CoinJoin dataset](https://www.fi.muni.cz/~xsvenda/cjs/interactive/coinjoin-explorer-offline.html)
(Centre for Research on Cryptography and Security, Masaryk University), which runs
[Dumplings](https://github.com/nopara73/Dumplings) over the chain and removes false positives
([coinjoin-analysis](https://github.com/crocs-muni/coinjoin-analysis)). One offline export per
protocol, `coinjoin-explorer-offline_all_<protocol>.html.zip`, embeds every transaction id with the
lists (coordinator or pool) naming it. The export of 2026-11-19 lists 852,314 transactions.

| Type | Transactions | How CRoCS finds them |
| --- | ---: | --- |
| Whirlpool | 541,940 | Fixed pool amounts and equal input and output counts; no false positives reported |
| Wasabi 1 | 33,674 | The zkSNACKs coordinator's rounds near 0.1 BTC |
| Wasabi 2 | 110,714 | WabiSabi rounds of zkSNACKs and the coordinators that followed |
| JoinMarket | 157,124 | Transaction shape only, so the list includes look-alikes |

A transaction takes one type (`PRECEDENCE` in [`scripts/landscape_types.py`](../scripts/landscape_types.py)).
The 1,774 transactions in both the JoinMarket list and Wasabi 1's list for coordinators other than
zkSNACKs count as JoinMarket. The 8,862 that CRoCS's own filter sets aside as doubtful
(`wasabi2_unknown_stdenom_rbf_notap_onechange`) stay in the database without a type and are never lit.
PayJoin and similar two-party transactions look like ordinary payments and are in no list.

A new entrant is defined against the whole catalog: an output of one listed coinjoin spent by a
coinjoin of another protocol stays under the protocol that created it, as mixed or change. Outputs
of the untyped transactions count as new entrants when a typed coinjoin spends them. For Whirlpool
the new entrants are the premix outputs of its Tx0 transactions. WabiSabi's denominations are the 78
values Dumplings lists (`WASABI2_DENOMINATIONS`): powers of 2 and of 3, twice the powers of 3 and the
1-2-5 decimal series, from 5,000 sats up. A Wasabi 2 output in a denomination counts as mixed even
when it is the only one of that amount in its transaction; for the other protocols a change output
that happens to equal another output counts as mixed.

A coin is a new entrant only once a listed coinjoin has spent it, so the row is exact in hindsight
and thins out toward the end of the lists: a coin waiting to enter after the last listed coinjoin
is not known yet. A later export fills that in.

The first extraction, on 2026-11-19, took about two and a half hours: 26.7 million outputs, of which
20.3 million were spent by another listed transaction, 5.5 million took their height from a script
history, 64,912 sat on reused scripts (93 of them needed the API pointer) and 346,000 were unspent at
block 976,632.

The new entrants were added on 2026-11-21 in about an hour and a half: the listed transactions were
read again for their inputs (816,000 at about 400 a second with `--concurrency 24`), which named
2,670,478 outside coins from 1,394,151 transactions, each then read once. The dataset at tip 974,621,
`o974621-20261121`, holds 28,608,362 records in 184 MB; `long.bin` is 15 MB.

| Protocol | New entrants | Mixed | Change |
| --- | ---: | ---: | ---: |
| Whirlpool | 1,136,069 | 2,878,177 | |
| Wasabi 1 | 394,057 | 2,562,417 | 1,269,147 |
| Wasabi 2 | 736,105 | 17,135,518 | 337,182 |
| JoinMarket | 321,815 | 947,257 | 890,618 |

## Commands

Run from the repository root with the coverage Python, as for owner data. The node requirements are
the same: Fulcrum 2.x over plaintext TCP and Bitcoin Core REST with `txindex` through the tunnel.

```sh
PY='/Volumes/4T Data/buv_coverage/.venv/bin/python'
TYPES='/Volumes/4T Data/buv_types'

# 1. The four exports into a dated folder, then into the transaction table.
for p in wasabi1 wasabi2 whirlpool joinmarket; do
  curl -sSL -o "$TYPES/sources/crocs-$DATE/coinjoin-explorer-offline_all_$p.html.zip" \
    "https://www.fi.muni.cz/~xsvenda/cjs/interactive/coinjoin-explorer-offline_all_$p.html.zip"
done
"$PY" scripts/landscape_types.py catalog --source "$TYPES/sources/crocs-$DATE" --work "$TYPES/extract"

# 2. Every output of those transactions. Run it detached; add --refresh on a later day so the
#    outputs that were unspent are looked up again.
python3 '/Volumes/4T Data/buv_owners/daemon.py' "$TYPES/extract.log" "$TYPES/extract.pid" "$PWD" -- \
  "$PY" scripts/landscape_types.py extract --work "$TYPES/extract" \
  --fulcrum 192.168.8.234:50002 --rest http://127.0.0.1:18352 --outspend-api https://mempool.space/api \
  --concurrency 24

# 3. The dataset at the landscape tip, with the owner tools, and its check against that dataset.
"$PY" scripts/landscape_owners.py build --work "$TYPES/extract" --tip <tip> \
  --rest http://127.0.0.1:18352 --out-root "$TYPES"
node landscape/tools/owners-check.mjs --data "/Volumes/4T Data/buv_render/landscape_<tip>" \
  --owners "$TYPES/o<tip>-$DATE"

# 4. Look at it.
node landscape/tools/serve.mjs --data "/Volumes/4T Data/buv_render/landscape_<tip>" --types "$TYPES/o<tip>-$DATE"
```

## How the extraction finds each spend

`extract` keeps everything in `types.sqlite` and resumes from it after an interruption.

1. Each listed transaction is read from `/rest/tx/<txid>.bin`: its outputs (amount and script),
   which listed outputs its inputs spend and which outside coins. OP_RETURN outputs are left out.
   Heights come from Fulcrum's `blockchain.transaction.get_height`.
2. An output spent by another listed transaction (a remix) takes that transaction's height.
3. The rest are looked up in Core's UTXO set, 15 outpoints per `/rest/getutxos` request. The first
   reply's block is the extraction tip. An output unspent in a later reply was unspent at the tip too.
4. A spent output's spender is in its script's Fulcrum history, read after step 3 in batches of 20
   over 8 connections. When that history holds one transaction outside the list at or after the
   output's height, it is the spender. With several (a reused script), those transactions are read
   in height order from the output's creation, in rounds that double, until one's inputs name the
   output. A few outputs sit on exchange hot wallets with a million later transactions; with
   `--outspend-api https://mempool.space/api` the run asks that API for their spender once the rounds
   are at full size, and accepts an answer only when the named transaction is in the script's
   history and, read from the node, spends the output. Without the option it reads on, up to
   `--candidate-limit` transactions.
5. Each outside coin's amount comes from the transaction that created it, read once, and its
   creation height from Fulcrum. It was spent in its coinjoin's block.
6. Any output left without a spend height, or outside coin without its amount and height, stops the run before `records.csv.gz` and `extract.json`
   are written. `owners-check.mjs` then matches every creation and spend against the landscape
   dataset's own change log, which does not depend on steps 2 to 5.

## Files

| Path | Contents |
| --- | --- |
| `sources/crocs-<date>/` | The four exports as downloaded |
| `extract/types.sqlite` | `tx`: txid, type, lists, height. `out`: txid, vout, sats, script, spent (0 unspent at the tip, else the height). `spend`: listed outputs spent by listed transactions. `inp`: outside coins (txid, vout) with the listed transaction spending each, their sats and creation height. `meta`: the source and the tip |
| `extract/records.csv.gz`, `extract.json` | The rows and summary `landscape_owners.py build` reads; the address column is empty, the scripts are in the database |
| `o<tip>-<date>/` | `owners.json`, `long.bin` and `short/NNNN.bin`, the owner record format (landscape/SPEC.md §4) |

Generated data lives under `/Volumes/4T Data/buv_types/` and is never committed. Publishing follows
"Publish type data" in [cloudflare/utxo-landscape-worker/README.md](../cloudflare/utxo-landscape-worker/README.md).

Tests: `"$PY" -m unittest scripts/tests/test_landscape_types.py`; the app's Types section has the
`types` browser check (`landscape/tests/shell-browser-checks.mjs --only types`).
