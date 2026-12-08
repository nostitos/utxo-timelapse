# 3D landscape update to block 978,814 from the node — December 5, 2026

## Result

The 3D landscape now ends at **block 978,814** (2026-12-05 01:19:04 UTC), previously 974,621: **4,193 new blocks**. It is the first release built on the Umbrel node, the first built differentially and the first named by the R2 pointer `landscape/current.json`, so the data release needed no deploy ([landscape-auto-update.md](../landscape-auto-update.md)).

- Dataset `d978814-20261205`: 1,119 snapshots and 4,490 chunks, of which 49 are new (38 chunks and 11 snapshots, 1,110,373,043 bytes); the other 5,560 are shared with earlier datasets in `landscape/blobs/`. At the tip the set holds 162,231,295 outputs and 20,121,267.92 BTC, exactly the subsidy more than at 974,621 (4,193 × 3.125 BTC).
- Pointer serial 1, written at 02:49:45 UTC, retains `d974621-20261104`. Every dataset in `release.js` stays servable.
- The landscape Worker release `landscape-20261205-pointer` (version `f7433014-1b32-44a8-85d8-531c93db6a9d`) reads the pointer; it was deployed from merged master ([#93](https://github.com/nostitos/utxo-timelapse/pull/93)) before the run, while it still served `d974621-20261104`.
- The owner data stays `o974481-20261104` and the 2D video and history stay at 974,310. The Owners view lights nothing past block 974,481 (`moveTo` in `replay/owners.js` clears it past the owner tip), which now includes the block the app opens at.

## How it ran

1. **Seed.** The node's own November pair at 970,658 (`/home/umbrel/buv_data/`, unchanged) was copied into `/home/umbrel/utxo-landscape-auto/data/`.
2. **Extraction on the node**, 970,658 to 978,814 (the tip less 6): 1,311 s for 8,156 blocks, including the checkpoint's load and its final write; peak 18.74 GiB. The driver stopped Mempool's API, which brought the available memory from 13.4 to 15.2 GiB, above its 15 GiB threshold then. When the updater passed 15 GB with 1.3 GB left, Fulcrum was stopped by hand (a clean stop took about 2 minutes) and added to the driver's restart list, and a 16 GB swap file was added beside the node's 21 GB zram. The driver started both containers again as the updater exited; the swap file was removed after the run. [#94](https://github.com/nostitos/utxo-timelapse/pull/94) gives the updater two malloc arenas and raises the threshold to 17 GiB, so both containers are stopped up front.
3. **First build: stopped at its gate.** The node's film row table differed from the published `rows.bin` in 1 of 2,072 rows: GCC on x86 rounds the film's row math differently from Apple Clang on the Mac. Nothing was published. [#94](https://github.com/nostitos/utxo-timelapse/pull/94) makes differential builds and their check use the base's `rows.bin`; the image was rebuilt and the run resumed at its build stage.
4. **Build**, 482.6 s: indexing the BLK in memory (155 s; the node keeps no index sidecar), rehashing the 4,452 shared chunks from the node's BLK at about 115 MB/s, a 28.7 s replay of 64,583,469 changes, then the new files.
5. **Check**: `landscape_verify_delta` passed in 34.5 s (11 new snapshots compared, 0 mismatching cells; 4,193 blocks undone to the base's tip state), then the tip hash against Bitcoin Core and the subsidy.
6. **Publish**: 49 files (1.11 GB) uploaded in 13.3 s, the manifest in 4.2 s; the metadata in R2 equals the local files.
7. **Release**: all four hostnames named the dataset and served its manifest on the first check.

## Cross-checks

- The shared chunks equal the node's BLK, so the node's own extraction from 970,658 reproduced the BLK the Mac built through 974,621.
- Over blocks 974,622–978,811 the node's BLK equals an independent extraction on the Mac from the same tip (SHA-256 `741bbdb2…` for the 155,967,656 bytes).
- On the Mac, a differential build from `landscape_974481/` to 974,621 wrote the same 4 files as the full November 4 build, byte for byte, with the same `chunks.json` and manifest fields.

## Browser checks against bitcoinlandscape.com

`startup`, `inspector`, `playback` (Max steady at 461 blocks/s) and `tx` pass. `owners` fails at the open block for the reason above.

## State retained

- Node: BLK and checkpoint at 978,814 in `data/`, with the BLK's chunk manifest for the Mac's sync; `datasets/d978814-20261205/` is the next run's base. The container `utxo-landscape-auto:e9bb69f` runs next on Monday, December 7, at 10:00 UTC.
- The Mac extraction started before the node design (`/Volumes/4T Data/buv_render/landscape_auto/runs/20261204-203020/extract/`, a BLK clone at 978,811 with its 11 GB checkpoint) and the differential test output (`landscape_auto/tests/`) are not inputs to anything.
