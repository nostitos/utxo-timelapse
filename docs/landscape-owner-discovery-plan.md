# Exchange address discovery and heuristic validation plan

**Planning baseline:** 16 November 2026  
**Status:** carried out on 16 November 2026 up to the review package; the tool is described in [landscape-owner-inference.md](landscape-owner-inference.md) and the results are in `/Volumes/4T Data/buv_owners/research-20261116/report.md`. The sections below are the plan as approved.  
**Deliverable:** a reproducible research catalog and coverage report for a later Owners-view decision.

## 1. Objective and agreed scope

Find Bitcoin addresses belonging to exchanges and similar custodial entities that the 3D landscape's Owners view currently misses. Prioritize activity and large unspent outputs over raw address count.

The founder selected:

- **Catalog and validation first.** Keep inferred addresses out of the app until full-period results have been reviewed.
- **Three heuristic families:** common-input ownership, deposit sweeps, and hot-wallet succession, each subject to its own validation gate.
- **Bitget collection:** fetch its operator-published deposit list in parallel with heuristic work.
- **Economical research:** delegate bounded online source research to lower-cost subagents, preferably Opus where available and cheaper in the configured account.

This document records those decisions. The current request authorizes writing this plan; it does not start implementation or data jobs. The Bitget choice remains settled for execution of the approved research plan. Owner `extract`, owner `build`, uploads, and publication remain outside this round. Event extraction for research is a separate operation and must be included explicitly in execution approval.

No app settings, entity slots, rendering formats, or display defaults need changing during this round. Do not add a recurring automation without a separate request.

## 2. Baseline and existing assets

These are observations from the earlier read-only exploration, not a fresh inventory. Recheck branch, data tips, free space, and running jobs before execution.

| Asset | Planning baseline | Use |
|---|---|---|
| Latest catalog | `/Volumes/4T Data/buv_owners/labels-20261104`: 710,398 resolved addresses, four conflicts | Published-evidence seeds and address deduplication |
| Published owner dataset | `o974481-20261104`, based on `labels-20261103`; 185 entities, about 33.4 million output records | Baseline for eventual visual coverage and payload comparisons |
| Source work | [PR #69](https://github.com/nostitos/utxo-timelapse/pull/69), `codex/exchange-address-catalog`, previously one unmerged commit ahead of local master | Preserve MEXC, OKX, Okcoin alias, and archive improvements |
| Owner transaction cache | `/Volumes/4T Data/buv_owners/extract/txs.jsonl`, about 8.7 GB | Owner extraction reuse; **not** a complete transaction graph |
| Historical events | Node: `/home/umbrel/buv_coverage/916828-966827/events`, about 53 GiB for 50,000 blocks | Full inputs, outputs, scripts, addresses, amounts, and outpoints for inference |
| Local event subset | Seven completed batches, blocks 916,828–917,527 | Small development pilot only; local events are not the full historical dataset |
| Existing analysis | Node-side prepared analysis plus local `node-results/analysis` rankings | Reuse rankings and verified source receipts before building new indexes |

The owner cache intentionally omits unlisted outputs and inputs outside its history set. Reconstructing the graph from that cache would silently miss the very addresses being sought. Reuse the full event data instead.

The existing range covers approximately one year. Measure results over its exact block range, then over any separately verified extension. Do not call this all-chain coverage.

### Pilot observations and limits

The exploratory SQL used 700 blocks and the newer catalog:

| Measurement | Observed result | Interpretation |
|---|---:|---|
| Noncoinbase transactions with address-bearing events | 2,235,901 | Pilot denominator; production reports must also retain the complete transaction denominator |
| Transactions touching listed addresses | 53,958 | About 2.4% of that pilot denominator |
| Common-input candidates after four expansion rounds | 97,165 addresses | Not proven ownership; convergence was not established |
| Additional sweep candidates after common-input deduplication | 31,176 addresses | Candidate attribution, subject to validation |
| Additional transactions touching either candidate set | 172,824 | Combined candidate reach is about 10.1% including the listed baseline |
| Candidate common-input gross input-plus-output BTC | 87,114 BTC | Turnover through candidate events, not balances |
| Additional sweep candidate gross input-plus-output BTC | 76,276 BTC | Same limitation; avoid double counting across heuristics |
| One-hop random holdout | 1,708 matching known labels, zero wrong known labels | Agreement on labelled cases only; not population precision |

The pilot was exploratory and did not implement all proposed rejection rules. Its query also filtered out nonaddress scripts before testing sweep outputs. Production rules must inspect every output, allowing provably unspendable data outputs explicitly and rejecting unexplained spendable outputs.

The earlier claim that heuristics had already multiplied *validated lit activity* was too strong. These are candidate-coverage numbers. No full-period yield, present balance, or precision has been established. Several recent transactions suggest a Binance successor, but that remains a candidate requiring a documented review.

## 3. Priorities and yield measurement

Run source discovery and graph work in parallel where they do not compete for node I/O. Do not extrapolate address or BTC yield linearly from five days to a year.

| Priority | Work | Expected contribution | Main cost or limitation |
|---|---|---|---|
| 1 | Rank missing activity and large outputs; investigate hot-wallet succession | Potentially a few addresses with very large activity gains | Must distinguish exchange migration from customer payments and shared custody |
| 2 | Common-input inference | Largest directly measured candidate expansion; 97,165 pilot addresses after four rounds | False edges propagate; repeated whole-graph passes can dominate compute |
| 3 | Bitget operator list, collected in parallel | Prior estimate: roughly 140,000 BTC addresses before deduplication | Roughly 60,000 requests for the suspected relevant region; completeness is unproven |
| 4 | Deposit sweeps | 31,176 additional pilot candidates; may recover many deposit addresses | Paying an exchange does not establish ownership by it |
| 5 | Operator updates and archives | Potentially high value from a few new hot/cold addresses; count unknown | Binance monthly list, CoinEx dates, older KuCoin reports, newly identified operator repositories |
| 6 | Exact public third-party tags and open academic datasets | Potential new seeds for exchanges currently absent or sparsely labelled | WalletExplorer, BitInfoCharts, dataset licences, stale tags, and upstream inference need review |
| 7 | GraphSense revision review | Earlier comparison showed no material new exchange pack | Inspect relevant changes; repinning alone is unlikely to add substantial coverage |

Research gaps include Coinbase exchange wallets, Kraken, Upbit, Bithumb, Bitvavo, Crypto.com, Gate, WhiteBIT, Coincheck, and bitFlyer. Some already have a few reported addresses; lack of a public list does not mean zero catalog coverage.

For each source, entity, and heuristic report:

1. New unique addresses after conflicts and baseline deduplication.
2. Additional unique transactions, creation events, and spend events over a fixed range.
3. BTC received and spent separately; gross input-plus-output BTC clearly labelled.
4. Confirmed unspent BTC, largest individual UTXO, and count of large UTXOs at a specified tip **only when measured from sufficient data**.
5. Overlap with other methods, validation status, elapsed time, peak memory, disk growth, and research model cost where available.

Use two candidate rankings: recent/lifetime-in-window transaction activity and large unspent value. Select their deduplicated union for detailed review. Raw transaction count can be dominated by tiny-output activity; report spend BTC and visual density contribution alongside it. The landscape's persistent weight and flash amounts follow different rules and must remain separate.

Historical event data cannot identify every UTXO already present before its start. Use targeted confirmed `listunspent` checks for shortlisted addresses, or an existing complete outpoint source, to measure balances. Aggregated landscape cells alone cannot identify addresses.

## 4. Economical online research with subagents

Use ephemeral subagents in this chat, not new founder-facing chats. Prefer Opus for online research if the execution backend exposes that model and its configured cost is lower. Otherwise use an available lower-cost research model and disclose the choice. Do not assume model routing, subscription billing, or relative prices.

### Work allocation

| Role | Scope | Initial bound |
|---|---|---|
| Operator-source researcher | Missing exchange lists, proof-of-reserves downloads, operator repositories and archives | One group of related hosts; up to 30 minutes |
| Public-label researcher | WalletExplorer, BitInfoCharts, newer GraphSense changes, open academic datasets beyond BitcoinTemporalGraph | Disjoint hosts; up to 30 minutes |
| Parent agent | Source admission, provenance checks, code, validation design, final reconciliation | Review compact findings rather than repeat every search |

Start with at most two research subagents. Give each the known exclusions, prior findings, exact missing question, and a bounded host list. They return a concise table with source URL, entity, evidence kind, sample/table format, date range, licence, accessibility, estimated unique BTC addresses, collection cost, and reason to proceed or stop. Keep address samples and retained bytes outside Git.

The parent verifies promising sources before parser work. Subagents do not label ownership by judgment, launch bulk collections, change the published catalog, or upload anything. Use deterministic scripts for parsing, deduplication, ranking, and recurring checks; reserve model calls for genuinely new or ambiguous evidence.

Coordinate a **shared one-request-per-second limit per web host**, including Bitget, subagents, retries, and parent requests. Assign each active host to one worker if a shared limiter is unavailable. Stop at logins, paid analytics, and anti-bot challenges. No repeated searching when a source is already documented as blocked without evidence that access changed.

Record model/provider, elapsed time, token usage and billed cost when exposed. If cost is unavailable, report it as unknown. Renew a research task only when its findings justify another bounded pass.

## 5. Heuristics and evidence records

### 5.1 Common-input ownership

Use input co-spending as a candidate ownership link. Seed separately from operator evidence and reported evidence so their influence remains measurable. Exclude known conflicting entities, shared-custody seeds, and collaborative transactions before expanding.

Start with one hop. Compare each additional hop's marginal activity gain, error signals, and cost. The pilot's four rounds are a comparison point, not an instruction to expand indefinitely. Keep witness transactions and seed ancestry. Stop a component on contradictory evidence and quarantine all dependent assignments until recomputed; rejecting only the last conflicting address is insufficient.

### 5.2 Deposit sweeps

Candidate rule: multiple input addresses consolidate into outputs belonging to one identified exchange wallet, with repeated consistent behavior over the observed range. Explore a threshold of at least five distinct input addresses, then validate before fixing it. One transfer into an exchange is never enough.

Check all spendable outputs, destination concentration, repeated sweeps, contradictory destinations, and whether a payment processor or another custodian explains the pattern. Describe consistency as applying to the observed range, not an address's entire lifetime.

### 5.3 Hot-wallet succession

Look for a coordinated migration of previously observed sweep sources from an old hub to a new one, with a decline in the old hub and exchange-like consolidation or withdrawal behavior at the new hub. An initial screening threshold of 1,000 distinct sources is a hypothesis to test, not proof.

Require independent corroboration where available and explicit review of each proposed successor. Sources inferred from the successor itself cannot then be used as independent confirmation of that successor.

### 5.4 Exclusions and provenance

Equal-output CoinJoin detection is one rejection signal, not a complete filter. Include known collaborative transaction patterns, PayJoin uncertainty, shared scripts, processor flows, and Ceffu-style custody. Keep excluded cases visible in validation results.

| Evidence type | Tier | Confidence field |
|---|---|---|
| Existing `service_disclosure*` | Operator | Existing provenance description |
| Existing `third_party_exact_tag*` | Reported | Existing provenance description |
| `onchain_common_input` | Inferred research | `inferred_onchain` |
| `onchain_deposit_sweep` | Inferred research | `inferred_onchain` |
| `onchain_hot_wallet_succession` | Inferred research | `inferred_onchain` |

Confidence strings describe the evidence class, not numerical probabilities. Store validation statistics separately. Each inferred claim needs entity, address, method/version, seed evidence tier, witness txids/outpoints, inference path, block range, observed dates, validation status, and exclusion reasons. The run manifest binds source hashes, chain hashes, label catalog, code revision, and parameters.

Store claims separately from the published-evidence catalog. An inference cannot override a published label; disagreements remain recorded. A later operator disclosure may independently upgrade attribution. Retain inference observation ranges: do not automatically light the address across its whole lifetime in any future integration.

## 6. Validation and acceptance gates

Freeze rules before the final evaluation. Split by time and address; remove held-out addresses from **every** seed source, alias, duplicate disclosure, and reported tag to prevent leakage. Use later operator snapshots as independent confirmation where possible. Random address holdouts are secondary diagnostics.

| Method | Validation | Proposed acceptance bar |
|---|---|---|
| Common-input | Time-separated operator lists; per-entity and per-hop checks; contradictory labels and independent review of unknowns | At least 99.5% supported precision, with sample size and uncertainty reported; no unresolved cross-entity assignments |
| Deposit sweeps | Held-out Bitget and other usable operator lists, independently adjudicated candidates, processor/customer negatives | At least 98% supported precision; no unresolved custody explanation for admitted high-impact cases |
| Succession | Retrospective hidden-wallet cases and independent evidence for each new candidate | Report recovery across every eligible historical case and all misses; manually review every proposed new wallet |

The percentages are acceptance targets, not established performance. Report a 95% confidence interval where sampling supports one. For perspective, even with zero errors, roughly 600 independent adjudicated cases are needed for a one-sided 95% lower bound near 99.5%; clustered addresses are not independent cases. Stratify by entity, component, hop, activity, and value, and report when effective sample size is inadequate.

Operator lists provide positive labels, often incompletely. Matching a held-out list estimates recovery/agreement; an unmatched address is **unknown**, not automatically wrong or right. Bitget is a useful additional reference, not the only possible ground truth, and it cannot validate other exchanges by itself. Keep methods unvalidated where independent adjudication is insufficient.

Also compare activity-weighted and BTC-weighted error: one wrongly attributed hot wallet can outweigh thousands of correct small addresses. A catalog containing only unresolved candidates is an acceptable research outcome; it is not permission to display them.

## 7. Implementation scope and tests

At implementation time, recheck PR #69. If merged, branch from current master. Otherwise build on its source changes in an isolated `codex/owner-heuristics` worktree; do not wait unnecessarily or merge/push without authorization. Preserve dirty work. Any requested commits are unsigned and contain no generated addresses, catalogs, archives, or credentials.

| File or area | Minimal proposed change |
|---|---|
| `scripts/landscape_owners_sources.py` and source registry | Add/reuse Bitget collection and parsing; checkpoint pages and identify the snapshot; do not silently activate a costly collector in every routine refresh |
| New `scripts/landscape_owners_infer.py` | DuckDB-backed research pipeline, evidence witnesses, rankings, holdouts, and run receipts; reuse installed dependencies |
| `scripts/address_coverage_labels.py` | Reuse existing normalization and provenance schema; modify only if separate inferred supplements cannot be represented safely; keep normal catalog behavior unchanged |
| Existing coverage extractor/manifest tools | Reuse for a new verified event range; avoid a second block parser |
| Research report and operational documentation | Describe reproducibility, validation limits, initial costs, and incremental sync procedure |
| Owner extraction/build and app | No changes this round; inspect for later integration costs only |

Tests must cover common-input expansion and conflict propagation; full-output sweep checks; CoinJoin/custody/processor negatives; succession without circular evidence; holdout leakage; per-method transaction unions; amounts and outpoints; deterministic reruns; Bitget snapshot/page changes and resume; chain changes and incremental-versus-full equivalence on a small fixture.

Use trimmed or synthetic fixtures without committing real address datasets. Run the relevant Python tests. Browser and rendering checks are unnecessary until the app changes.

## 8. Compute, disk, and elapsed-time budget

### Placement and concurrency

Keep full-event processing beside Bitcoin Core on the node. Transfer reports and compact candidate/evidence outputs to `/Volumes/4T Data`, not tens of gigabytes of raw events. Put Mac caches and temporary files on that volume. External disk placement does not prevent memory pressure from causing startup-disk swap.

Earlier observations: node 26 GB RAM, about 13 GB available and 474 GB disk free; Mac startup disk about 20 GiB free; external volume about 857 GiB free. These are stale planning observations. Recheck before each large stage.

Start graph analysis with two threads, an 8 GB DuckDB limit, and up to 32 GiB of explicit temporary storage on the node, subject to current headroom. These are initial job settings, not system guarantees. Avoid overlapping event extraction and heavy joins on the same node disk. Lightweight web collection can overlap. Do not increase owner REST concurrency above its documented default of 12 without a measured reason.

### Initial run estimates

| Stage | Estimate or basis | Tradeoff / decision |
|---|---|---|
| Bounded online research | Two parallel tasks of up to 30 minutes initially | Buy source evidence cheaply; avoid open-ended browsing |
| Bitget relevant-page fetch | 60,000 requests at 1/s = **16.7 hours minimum**, before retries and slow responses | Suspected BTC region may be incomplete or move; use a stable snapshot/filter if available |
| Bitget full enumeration fallback | 2.17 million rows / 10 = 217,000 requests, about **60.3 hours minimum** | Report this expansion before undertaking it; do not silently turn the selected fetch into a multi-day crawl |
| Event extension to frozen tip | Earlier estimate: about 10 minutes and 11 GB for roughly 10,000 blocks | Unverified projection; benchmark 100–1,000 blocks with current load and complete prevouts |
| 5,000-block inference/validation pilot | Measure, do not promise a duration | Record each pass's memory, scan bytes, spill bytes, and marginal yield |
| Full historical inference | Earlier rough estimate: 1–3 hours | Low confidence; closure passes, joins, and validation may cost much more |
| Research catalog and report | Measure from pilot | Stream output; keep detailed witnesses outside model context |
| Later owner extraction | Previously guessed 3–6 hours for added candidates | Not authorized or reliably estimated; existing baseline peaks near 24 GB RAM and a full first run took roughly 12 hours |
| Later owner build/check | Previously guessed about 10 minutes | Not authorized; cost scales with accepted records and the chosen tip |

Estimate archive storage from the first sampled pages: `remaining pages × observed bytes/page`. Estimate graph storage from actual compressed bytes/block plus measured working tables and temporary spill. Do not promise the earlier 2–4 GB growth figure before measuring candidate histories.

End-to-end elapsed time is governed by dependencies: Bitget can dominate the first sweep-validation result even if inference finishes sooner. Deliver common-input results while the approved collection continues, clearly marking sweep validation pending.

Use benchmark evidence to revise each stage's estimate before scaling. If time, memory, or disk materially exceeds the plan, stop at a completed checkpoint and present the cause and smaller alternatives. Retain artifacts; no automatic cleanup of existing chain data or research inputs.

### Cost versus coverage choices

- **Single-hop first:** cheaper and easier to validate. Additional hops must earn their cost through measured activity or balance gains.
- **Shortlist balances:** query large/high-activity candidates first, instead of requesting full histories for every deposit address.
- **Preserve historical events:** reuse them for new methods and seeds instead of extracting Bitcoin blocks again.
- **Keep research broad, extraction selective:** a large research catalog need not produce a large browser payload.
- **Measure payload impact later:** the existing long-lived owner file is about 81 MB, and owner mode previously added about 470 MB in Chrome. The earlier 30% record-growth cap is a comparison scenario, not an approved limit or a reliable memory bound.

## 9. Future sync strategy

The intended steady-state workflow processes new evidence and blocks. It must not repeat the initial historical crawl on every update. Start with explicit, manually triggered runs; proposed cadence is an operational recommendation, not an automation request.

| Trigger | Work | Avoided cost |
|---|---|---|
| New operator snapshot | Reuse archived files; collect only new/changed sources; compare address additions, removals, and conflicts | Re-downloading prior months |
| New confirmed blocks | Verify old checkpoint hash, extract new completed batches, update candidate statistics | Re-extracting the historical year |
| New seed addresses | Revisit transactions/components incident to those seeds, including older retained events | Full block extraction; unrelated component scans where indexed |
| Rule or source-policy change | Revalidate affected claims; run a full historical comparison when required | Silent stale confidence or uncontrolled propagation |
| No new files, blocks, seeds, or rules | Verify checkpoint and return an unchanged result | Repeated model research and data processing |

Persist a small run manifest with event partition hashes, frozen tip/hash, source snapshot hashes, seed catalog hash, algorithm version, parameters, and the last successful validation report. Store witness edges with block provenance so retractions are possible.

**Reorganizations:** recheck the previous chain anchor, replay an overlap at least as deep as the existing six-block owner-cache overlap, and verify continuity. A deeper mismatch requires finding the common ancestor and invalidating affected partitions and dependent claims. An append-only union structure without rollback is insufficient.

**Late seeds and conflicts:** newly published labels can identify old components or contradict existing assignments. Recompute the affected component and dependent sweeps/successors. If a compact index cannot identify that dependency safely, rescan retained event data; correctness takes priority over a cheap update.

**Incremental implementation:** first use partitioned SQL and existing prepared tables. Add a persistent address/component index only if measured full scans make the intended cadence impractical. Before trusting incremental outputs, compare them with a complete recomputation on a bounded fixture and representative historical window.

**Bitget refresh:** cached pages are reusable only when the API's snapshot identity and pagination order are stable. Otherwise a new snapshot may need another full crawl. Prefer an official BTC filter, downloadable archive, or change feed if research discovers one. Do not assume a 17-hour first fetch turns into a cheap monthly delta automatically.

**Proposed cadence:** check operator sources monthly; investigate new sources only when a gap remains or a source changes; run incremental graph research alongside requested dataset refreshes. Report runtime, disk growth, and new validated activity per update. No recurring schedule is created by this plan.

**Owner data synchronization remains separate:** the current owner extractor still visits the selected address set and may refetch transactions when new scripts become known. An incremental inference pipeline does not automatically make `extract` or `build` cheap. Estimate that stage separately after the founder chooses what to display.

## 10. Execution sequence and review package

1. Confirm execution scope, repository base, source snapshots, node headroom, and absence of competing jobs.
2. Implement/test the bounded Bitget adapter and start the selected collection. Dispatch the two bounded online research tasks on disjoint hosts.
3. Implement/test inference against the retained local subset, then benchmark 5,000 blocks on the node.
4. Freeze an analysis tip. Extend events into a new verified range if included in execution approval; preserve the original verified range.
5. Run historical inference, leakage-free validation, and incremental/full comparison. Produce provisional reports while Bitget is still running.
6. Complete sweep evaluation when independent reference data is ready. Mark insufficiently validated methods explicitly.
7. Deliver the research catalog, evidence, resource measurements, and recommendation for a separate display decision.

Store large outputs under a dated `/Volumes/4T Data/buv_owners/research-<date>/` directory; retain node-local bulk work in a new dedicated research directory. Record final paths in the run manifest.

The review package contains:

- `report.md`: results, limitations, and a ranked recommendation.
- Candidate and accepted research CSVs, with operator/reported/inferred tiers kept explicit.
- `validation.json`: splits, counts, uncertainty, conflicts, exclusions, and per-entity/per-hop results.
- `run.json`: source bindings, chain anchors, code version, settings, timing, memory, disk, and model usage/cost.
- Witness records and proposed hot-wallet reviews, including contradictory evidence.
- A measured sync rehearsal: new blocks, a late seed, and a reorg/conflict case, with incremental/full equivalence results.
- A later integration estimate comparing activity gain, unspent BTC, owner extraction cost, and browser payload growth for several selection sizes.

**Completion means a reviewable research result, not publication.** The next founder decision is whether any inferred classes should be displayed, with what historical scope and default visibility. Owner extraction, building the binary dataset, browser testing, and publishing follow only under the applicable authorization.

## 11. References and open uncertainties

- [Owner pipeline and operational requirements](landscape-owners.md)
- [Published-label evidence and provenance](address-coverage-labels.md)
- [Historical coverage event pipeline](address-coverage.md)
- [Landscape data and UI specification](../landscape/SPEC.md)
- [Source collection changes in PR #69](https://github.com/nostitos/utxo-timelapse/pull/69)
- Local baseline: `/Volumes/4T Data/buv_owners/labels-20261104/collection-notes.md` and `coverage_report.md`.
- Historical reports: `/Volumes/4T Data/buv_coverage/916828-966827/node-results/analysis/`.

Unresolved empirical questions: full-period validated yield; current unspent balances; Bitget pagination completeness and snapshot stability; independent precision for sparsely labelled exchanges; node runtime under current load; and available subagent model routing/cost. These are research outputs to measure, not assumptions to hide in implementation.
