# Inferred exchange addresses (research)

`scripts/landscape_owners_infer.py` finds addresses that the chain ties to an exchange the label
catalog already knows. Its claims are a third kind of evidence, weaker than a published list. The tool
writes them beside the catalog for review, and only the ones a person accepts reach the catalog and the
Owners view (Accepting a claim, below). The plan, the validation bars and the open decisions are in
[landscape-owner-discovery-plan.md](landscape-owner-discovery-plan.md); the catalog itself is described in
[landscape-owners.md](landscape-owners.md).

## Input

- **Events**: the Parquet files `scripts/address_coverage_extract.py` writes beside Bitcoin Core, one per
  100 blocks, holding every input and output with its address ([address-coverage.md](address-coverage.md)).
  The owner extraction's `txs.jsonl` cannot be used: it keeps only the outputs paying listed scripts.
- **Seeds**: the catalog's `labels_extended_resolved.csv` (one entity per address). An address is an
  operator seed when any of its rows is a `service_disclosure*` type, else a reported seed.
- **Negatives** (`--negatives`, `address,name`): addresses that must never be claimed, such as the
  custodian rows the source adapters exclude. They spread like an entity named `!name` and their claims
  get the status `negative`.

`ingest` adds each event file once to a DuckDB file: `roles` (per transaction and address, how often and
for how much it was spent from and paid) and `txs` (txid, input and output address counts, `loose` when
value leaves to a script without an address, `equal3` when three or more outputs share one positive
amount). Coinbase transactions are left out. The files must cover a gapless block range. After new files
it rebuilds `cospent`, the inputs of transactions that spend from two or more addresses outside a CoinJoin
shape: a twelfth of `roles`, and all that the common-input rounds read.

## Rules

| `evidence_type` | Rule | Parameters |
| --- | --- | --- |
| `onchain_common_input` | An unlabelled address spent in a transaction whose labelled inputs all belong to one entity joins that entity. Repeated until nothing is added; `hop` counts the rounds, `seed_address` and `seed_tier` name the listed address the chain of links starts from, and `via_address` and `witness_txid` the last link. | `--hops` (8) |
| `onchain_deposit_sweep` | An unlabelled address spent into a transaction that has at least five input addresses, pays only one entity's labelled addresses and sends no value to a script without an address. It is `accepted` when every spend of the address in the range was such a sweep for that entity and one of them paid a wallet that 20 sweeps paid; otherwise it stays a `candidate`. | `--min-inputs` (5), `--min-hub-sweeps` (20) |
| `onchain_hot_wallet_succession` | An unlabelled address that receives at least half the value of transactions spending at least five of one entity's source addresses (labelled, or swept into its wallets at least once). It is `proposed` at 1,000 distinct sources when 99% of such transactions paying it are that entity's; sweeps into a proposed wallet then count as sweeps, and those claims carry `seed_tier` `inherited wallet`. Every proposed wallet needs a person's review. | `--min-heir-sources` (1000), `--min-heir-purity` (0.99), `--min-heir-txs` (20) |

What is left out on purpose:

- A transaction with three or more input addresses and three or more equal outputs (a CoinJoin shape) links
  nothing.
- A transaction whose labelled inputs belong to two entities links nothing. After the last round every
  such transaction is listed in `mixed.csv` by entity pair; each inferred address in one is `quarantined`
  together with the whole branch it came through, from its first hop on. Shared custodians and catalog
  names that are one company show up here.
- An address reached from two entities in the same round is `contested`: it is never claimed, it blocks
  every transaction it funds, and the branches that reach it are quarantined.
- Change outputs are not followed.

A claim holds for the block range that was read. It says nothing about the address before or after it.

## Validation

`--holdout-share 0.5` hides half of the seeds (by a hash of the address, so every source that names an
address is hidden with it) and `--seeds-before DATE` hides the addresses first named after a date. The
run then writes `validation.json`: for the claims a hidden label can judge, how many name the same entity
and how many another, with the lower end of the 95% Wilson interval, per method, status and entity, and
how many hidden addresses were spent with another address at all.

This measures confusion between labelled entities. It cannot see a private wallet wrongly attached to an
exchange, because private wallets carry no label, and addresses of one cluster are not independent
cases. `compare` asks WalletExplorer for the wallet name of chosen claims as an outside opinion: its
wallets are common-input clusters named mostly before 2016, so the same name supports a claim, another
name contradicts it and no name says nothing.

## Commands

On the node, with the coverage Python (DuckDB 1.5):

```sh
PY=/home/umbrel/buv_coverage/.venv/bin/python
R=/home/umbrel/buv_owners_research

# 1. New blocks: extract them as in address-coverage.md into a new folder, then add them.
"$PY" landscape_owners_infer.py ingest --db "$R/chain.duckdb" --threads 6 --temp "$R/tmp" \
  --events /home/umbrel/buv_coverage/916828-966827/events --events "$R/events-966828-976201/events"

# 2. Claims from the current catalog, then the two holdouts.
"$PY" landscape_owners_infer.py infer --db "$R/chain.duckdb" --labels "$R/seeds.csv" \
  --negatives "$R/negatives.csv" --entities "$R/spec-entities.txt" --out "$R/full" --temp "$R/tmp"
"$PY" landscape_owners_infer.py infer ... --out "$R/holdout" --holdout-share 0.5
"$PY" landscape_owners_infer.py infer ... --out "$R/timesplit" --seeds-before 2026-03-22
```

`--labels` needs only the catalog's `address`, `entity`, `evidence_type` and `observed_date` columns.
`--entities` lists the catalog names the coverage summary counts (the entity spec's `catalogEntity`
values); the other names still seed and contradict. From the Mac, `balances` reads the confirmed balance
of chosen claims from Fulcrum.

Each run writes `claims.parquet` (address, entity, method, status, hop, seed tier and address, witness
transaction, and the address's transactions, first and last block and sats spent and received in the
range), `summary.json` (transactions by the strongest evidence that touches them, and per entity),
`heirs.csv`, `mixed.csv`, `validation.json` for a holdout, and `run.json` (arguments, script and label
hashes, the ingested files, counts, and seconds and peak memory per stage). Claims, like addresses and
catalogs, are never committed.

## Accepting a claim

A claim reaches the catalog only when someone names its address:

```sh
"$PY" scripts/landscape_owners_infer.py accept --claims "$RUN/claims.parquet" --run "$RUN/run.json" \
  --address <address> --out "$OWNERS/labels-$DATE/research/inferred"
```

`accept` takes an address with exactly one `accepted` or `proposed` claim, archives its witness
transaction from mempool.space, checks the bytes against the txid, and writes `inferred_labels.csv` and
`inferred_supplement.json`, which the label script loads like any source's supplement. The row carries
the claim's method as its evidence type, the confidence `inferred_onchain`, and a note with the block
range, the count behind the claim and the witness. The entity lights it once its spec entry lists the
evidence type. `--carry <earlier inferred_supplement.json>` keeps earlier acceptances that the current run
still claims for the same entity and records the others under `dropped`, so an acceptance lapses when
its evidence does.

Accepted on 16 November 2026: Binance's hot wallet `bc1qhp7n…` and Kraken's `bc1qx9n8…`, both by
succession. Common-input and sweep claims are not accepted yet.

## Keeping it current

The inference reads the whole ingested range each time, so a run after new data equals a run from
scratch; there is no incremental state to drift.

| Change | Work |
| --- | --- |
| New blocks | Extract the new range beside Bitcoin Core into its own folder, `ingest` it, run `infer` again. |
| New or changed seeds | Run `infer` again with the new catalog; nothing is extracted. A newly listed address can confirm or contradict earlier claims, so compare the two `claims.parquet`. |
| A reorganisation | Extract the replaced blocks again and `ingest --replace-from HEIGHT`, which drops every file reaching that height before adding the new ones. |
| A rule or parameter change | Run `infer` and both holdouts again. |

Measured on 16 November 2026 on the node (one SATA disk reading about 320 MB/s, 26 GB of memory), for
blocks 916,828 to 976,201: 59,374 blocks, 998 million events, 232 million transactions.

| Step | Time | Space |
| --- | --- | --- |
| Extract 9,374 blocks of events, 8 workers | 13.5 min | 11 GB (the first 50,000 blocks hold 53 GB) |
| `ingest` all 594 files, 6 threads | 13 min, then 79 s for `cospent` | a 43 GB database |
| `infer`, 4 threads, 8 GB limit | 9 to 22 min, by what the disk cache holds | 8.3 GB peak, nothing spilled |
| Each holdout run | 11 to 13 min | the same |
| `ingest --replace-from` for the last file | 2 min | none |

The disk sets the pace: the rounds of common-input ownership take a minute together, and the rest is a
dozen passes over `roles`. A month of new blocks (about 4,400) costs about 7 minutes and 5 GB to
extract, a minute to ingest and 3 GB of database, then the same inference runs.

The owner extraction is a separate cost: lighting inferred addresses means `extract` reads each one's
whole history, as for any newly listed address ([landscape-owners.md](landscape-owners.md)).

Tests: `"$PY" -m unittest scripts/tests/test_landscape_owners_infer.py`.
