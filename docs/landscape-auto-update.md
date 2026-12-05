# Automatic 3D landscape updates

Twice a week the Mac brings the 3D landscape at https://bitcoinlandscape.com/ up to the chain without anyone running it. A launchd agent starts [`scripts/landscape_auto_update.py`](../scripts/landscape_auto_update.py) on Mondays and Thursdays at 05:00 (Toronto time). When the node is at least 100 blocks ahead of the working BLK, it:

1. **extract**: runs the v3 updater (`utxo_to_change`) on APFS clones of the working BLK and its updater checkpoint, against the node's Bitcoin Core REST port through an SSH tunnel, up to the node's tip minus 6 blocks (`utxoToChangeEndHeight`), so a short reorg cannot strand the checkpoint;
2. **sync**: appends the new records to the working BLK with [`sync_blk_append.py`](../scripts/sync_blk_append.py), which first proves that the extraction's prefix equals the working BLK;
3. **build**: `landscape_build` writes a new dataset `landscape_<tip>/`;
4. **totals**: checks that the coins in the set grew by exactly the block subsidy since the current dataset;
5. **verify**: `landscape_verify` with `-historyBlocks=210000,630000,974310`;
6. **publish**: uploads the new files to R2 without the manifest, checks every file, then uploads the manifest and checks again;
7. **release**: names the dataset in the R2 object `landscape/current.json`, which the landscape Worker reads within a minute, and waits until all four hostnames name it and serve its manifest;
8. **retain**: deletes superseded local copies when `retention` is on (see Disk).

The 2D explorer's video and history, the owner data (`o974481-20261104`) and the coinjoin types are not part of it. The cell inspector keeps showing lifecycle details through block 974,310, where the history ends, and the Owners view keeps lighting outputs as they stood at block 974,481.

Extraction runs on the Mac, so the node only serves blocks and its memory does not matter. The updater's peak is 9 to 14 GiB, mostly the checkpoint's 376 million entries; the Mac has 64 GB.

## Gates

A failed gate stops the run before anything is published, and the site keeps serving the current dataset.

| Gate | Stops the run when |
|---|---|
| `buv` | the binary does not load (a Homebrew update broke a library it links) |
| `node` | the tunnel or REST does not answer, or Bitcoin Core is not synced |
| `disk`, `memory` | fewer than 110 GiB are free on the 4T drive, or fewer than 8 GiB of memory are available |
| `updater state`, `reorg` | the updater checkpoint does not match the working BLK, or its block has left the node's best chain |
| `updater`, `BLK size`, `tip hash` | the updater fails, its BLK size differs from its checkpoint's, or its tip hash differs from the node's |
| `BLK identity` | the working BLK changed beyond its device number since its chunk manifest (see Remounts) |
| `sync` | the prefix proof or the append fails, or an earlier append was interrupted |
| `build`, `tip totals` | the dataset names the wrong tip, or the set did not grow by exactly the subsidy |
| `landscape_verify` | the log lacks `RESULT: PASS` |
| `r2_verify_body`, `r2_verify_full` | `landscape_r2_verify.py` reports any problem before or after the manifest |
| `live` | a hostname does not name the dataset after 5 minutes, or its manifest online differs from the local file |

The browser checks are not gates: `column-counts` hits a WebGPU readback error in three.js on most first runs, and Max playback's steadiness follows the download speed.

A failed run stays unfinished in `state.json`, and the next run resumes it from the stage that failed. Before the sync, a run can be dropped by setting `"run": null` in `state.json`; after it, the working BLK has moved, so the run has to finish.

## Remounts

The 4T drive gets a new device number after a restart or reconnect, and `blk_chunk_hashes.py` then refuses the working BLK's chunk manifest. Before each sync the driver compares the manifest's record with the file. When only the device number differs (same inode, size and times), it rehashes the file and continues only if every chunk hash is unchanged.

## Files

Everything is in `/Volumes/4T Data/buv_render/landscape_auto/`:

| File | Purpose |
|---|---|
| `state.json` | The working BLK and its tip, the updater checkpoint the next run resumes from, the current dataset, the rollback datasets and the unfinished run |
| `config.json` | Settings: thresholds, the `buv` binary, the node, `retention`, `keepRollbacks`, the pinned datasets |
| `runs/<yyyymmdd-hhmmss>/` | One run: `run.json` (stages and results), `timings.jsonl`, every command's log, `extract/` and `sync/` |
| `reports.jsonl` | One line per release or failure; the chat's heartbeat relays new lines |
| `last-check.json` | Why the last scheduled start did nothing (too few blocks, paused) |
| `paused` | While it exists, scheduled runs do nothing |

The schedule runs a separate checkout, `~/.local/share/utxo-landscape-auto/repo` (detached at `origin/master`), with `buv` built in its `build_auto/`. After a merge that changes the driver or the C++ code, update it:

```sh
cd ~/.local/share/utxo-landscape-auto/repo
git fetch -q origin && git checkout -q --detach origin/master && git submodule update --init
cmake --build build_auto --parallel 12 && ./build_auto/buv -ns '-tc=checkpoint_v3,landscape_state'
```

On macOS `buv` links only OpenCV's core, imgproc and freetype modules (`CMakeLists.txt`), so Homebrew updates to OpenCV's codec dependencies (OpenEXR, FFmpeg) no longer stop it from loading. If the `buv` gate fails anyway, rebuild with the cmake line in [README.md](README.md) and run the test cases.

The agent is `~/Library/LaunchAgents/com.utxo-timelapse.landscape-auto.plist`; its output goes to `~/Library/Logs/utxo-landscape-auto.log`, and `launchctl print gui/$(id -u)/com.utxo-timelapse.landscape-auto` shows it.

## Pause, run, roll back

```sh
A="/Volumes/4T Data/buv_render/landscape_auto"
PY=/Users/t/.local/share/buv-r2/venv/bin/python
R=~/.local/share/utxo-landscape-auto/repo
touch "$A/paused"                                   # before a 2D update or any manual BLK work
rm "$A/paused"
$PY $R/scripts/landscape_auto_update.py status      # state, the unfinished run, the last reports
$PY $R/scripts/landscape_auto_update.py run         # now, instead of waiting
$PY $R/scripts/landscape_auto_update.py rollback    # back to the previous dataset
```

A 2D update appends to the same working BLK and resumes the updater from the checkpoint `state.json` names, so pause the schedule first. After the 2D sync, set `blk.tip` and `updater` in `state.json` to its result. The video and history then start from 974,310 while the BLK is ahead, as after the November 3 and 4 updates.

`rollback` names the previous dataset in `landscape/current.json`; the newer one stays servable for open tabs. Deleting `landscape/current.json` returns the site to the dataset in `cloudflare/utxo-landscape-worker/src/release.js`. A deploy does not change the current dataset while the pointer exists.

## Disk

Each run writes a full local dataset of about 72 GiB and an 11 GB updater checkpoint. With `retention` on in `config.json`, the last stage deletes local `landscape_<tip>/` folders other than the current one, `keepRollbacks` rollbacks and the pinned `landscape_972052` (the guide's captures) and `landscape_971587` (read by the replay and data tests). It also deletes the BLK clones and checkpoints of every extraction folder except the one the next run resumes from. Cloud copies stay: the R2 datasets share their snapshots and chunks, so a release uploads about 100 MB and a retained dataset costs about 1 MB, and `landscape/current.json` keeps the last 12 ids servable. With `retention` off, the `disk` gate stops the runs once less than 110 GiB are free.
