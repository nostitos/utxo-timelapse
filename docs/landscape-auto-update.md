# Automatic 3D landscape updates

The node keeps https://bitcoinlandscape.com/ current by itself, twice a week, and publishes only what changed. The container `utxo-landscape-auto` on the Umbrel node runs [`scripts/landscape_node_update.py`](../scripts/landscape_node_update.py) `serve`. On Mondays and Thursdays at 10:00 UTC (05:00 in Toronto, 06:00 in summer), when Bitcoin Core is at least 100 blocks ahead of the node's BLK, it runs five stages:

1. **extract**: the v3 updater (`utxo_to_change`) appends the new blocks to the node's BLK and moves its checkpoint, in `/home/umbrel/utxo-landscape-auto/data/`, up to the tip less 6 blocks (`utxoToChangeEndHeight`), so a short reorg cannot strand the checkpoint. The updater holds 9 to 14 GiB on the Mac, mostly the checkpoint, and reached 18.7 GiB on the node during the first catch-up, so it runs with two malloc arenas (`MALLOC_ARENA_MAX=2`). When less than 17 GiB is available, the driver first stops Mempool's API (`mempool_api_1`), then Fulcrum (`fulcrum_fulcrum_1`, allowing it 10 minutes to stop cleanly), and starts them again as soon as the updater exits. Meanwhile the landscape Worker's transaction lookups use mempool.space.
2. **build**: `landscape_build -base=` starts from the published dataset's tip snapshot and writes only the files that changed: the rewritten last chunk, the new chunks, the new scheduled snapshots and the new tip snapshot, plus the metadata. Chunk boundaries and the snapshot schedule depend only on the BLK's offsets, and a snapshot's bytes only on its block, so the result equals a full build to the same tip. It assigns amounts to rows with the published `rows.bin`: the film's floating-point row math rounds differently with GCC on the node than with Apple Clang on the Mac, which the first node run caught. First it rehashes, from the node's BLK, every chunk the new dataset shares with the published one.
3. **check**: `landscape_verify_delta` checks that the published files are unchanged and that every new file has its SHA-256. It replays the new chunks from the published tip snapshot to every new snapshot and block time, then undoes them back to the published tip. The driver then compares the tip hash with Bitcoin Core's and the growth of the coin total with the block subsidy.
4. **publish**: [`landscape_r2_publish.py`](../scripts/landscape_r2_publish.py) uploads only the files R2 lacks, then checks that every file the dataset names is under `landscape/blobs/`, and uploads the manifest last. The metadata in R2 must equal the local files (size and MD5).
5. **release**: names the dataset in the R2 object `landscape/current.json`, which the landscape Worker reads within a minute, and waits until all four hostnames name it and serve its manifest. A Worker instance asked for a dataset it does not list re-reads the pointer at once, and the driver retries the manifest for 90 s: on December 10 an instance still holding the previous pointer answered 404 eleven seconds after the release, and the run stopped although the release was live.

Nothing runs on the Mac, and nothing is deployed. The 2D explorer's video and history, the owner data (`o974481-20261104`) and the coinjoin types are not part of it. The cell inspector keeps showing lifecycle details through block 974,310, where the history ends, and the Owners view keeps lighting outputs as they stood at block 974,481.

On real data, a differential build from the 974,481 dataset to 974,621 wrote the same 4 new files (96 MB) as the full November 4 build, byte for byte, with an identical `chunks.json` and identical manifest fields. The replay took 0.3 s; rehashing the 18.6 GB of shared chunks took the rest of its 137 s on the Mac's external drive.

## Gates

A failed gate stops the run before the pointer moves, and the site keeps serving the current dataset.

| Gate | Stops the run when |
|---|---|
| `node` | Bitcoin Core's REST port does not answer, or it is not synced |
| `disk` | fewer than 20 GiB are free under `/home` |
| `memory` | less than 17 GiB is available even with Mempool's API and Fulcrum stopped |
| `updater state`, `reorg` | the BLK is shorter than its checkpoint records, or the checkpoint's block left the node's best chain |
| `updater`, `BLK size`, `tip hash` | the updater fails, the BLK's size differs from its checkpoint's, or the checkpoint's tip hash differs from the node's |
| `build`, `base` | the build fails (including a shared chunk that differs from the node's BLK), or the published tip snapshot does not match its manifest |
| `landscape_verify_delta` | its log lacks `RESULT: PASS` |
| `tip hash`, `tip totals` | the dataset's tip hash differs from Bitcoin Core's, or the coins did not grow by exactly the subsidy |
| `r2_publish_body`, `r2_publish_manifest`, `r2 check` | an upload fails, a listed file is missing from R2, or the metadata in R2 differs |
| `live` | a hostname does not name the dataset after 5 minutes, its manifest does not load within 90 s, or the manifest online differs |

A failed run stays in `state.json` and the next run resumes it at the stage that failed. Each run's stages, results and logs are in `runs/<yyyymmdd-hhmmss>/`, and every release or failure adds one line to `reports.jsonl`. The heartbeat in the Codex chat that set this up reads that file over SSH: it posts one line for a release and the failing gate for a failure.

## On the node

Everything is under `/home/umbrel/utxo-landscape-auto/`, which umbrelOS updates leave in place. The container is created with `--restart unless-stopped`, so it comes back after a reboot or an umbrelOS update. That is where a systemd timer, outside `/home`, was lost on October 9.

| Path | Purpose |
|---|---|
| `repo/` | A clone of this repository at the commit the image was built from |
| `data/` | The node's BLK (`changes.blk1`) and updater checkpoint, the BLK's chunk manifest, `.extract.lock` (the BLK's writer lock, which the Mac's sync also takes) and `updater.json` |
| `datasets/<id>/` | Each release's new files and metadata, about 100 MB, which are the base of the next run; the first base was downloaded from the site |
| `runs/`, `state.json`, `reports.jsonl`, `last-check.json` | Runs, the unfinished run, reports, why the last scheduled start did nothing |
| `config.json` | Optional overrides of `DEFAULTS` in the driver (schedule, thresholds, containers to stop) |
| `paused` | While it exists, scheduled runs do nothing |
| `.config/utxo-r2/credentials` | The R2 key (mode 600) |

```sh
# on the node
D=/home/umbrel/utxo-landscape-auto
sudo docker exec utxo-landscape-auto python3 /app/scripts/landscape_node_update.py status
sudo docker exec -d utxo-landscape-auto python3 /app/scripts/landscape_node_update.py run   # now; output in runs/
sudo docker exec utxo-landscape-auto python3 /app/scripts/landscape_node_update.py rollback  # the previous dataset again
touch $D/paused; rm $D/paused
sudo docker logs --tail 20 utxo-landscape-auto
```

`rollback` names the first retained id of `landscape/current.json` again; the newer dataset stays servable for open tabs. It also abandons an unfinished run (its `run.json` records it as failed at the `rollback` gate), which would otherwise resume at its release stage, find its base served and name its own dataset again. It refuses while a run is in progress. To keep the next run from building past the rolled-back dataset again, also `touch $D/paused`. Deleting `landscape/current.json` returns the site to the dataset in `cloudflare/utxo-landscape-worker/src/release.js`. A deploy does not change the current dataset while the pointer exists.

After a merge that changes the driver or the C++ code, rebuild the image and recreate the container (between scheduled runs):

```sh
cd /home/umbrel/utxo-landscape-auto/repo
git fetch -q origin && git checkout -q --detach origin/master && git submodule update --init
C=$(git rev-parse --short HEAD)
sudo docker build -f docker/landscape-auto/Dockerfile -t utxo-landscape-auto:$C .
sudo docker rm -f utxo-landscape-auto
sudo docker run -d --name utxo-landscape-auto --restart unless-stopped --network host --user 1000:1000 \
  --group-add $(stat -c %g /var/run/docker.sock) -e HOME=/work \
  -v /home/umbrel/utxo-landscape-auto:/work -v /var/run/docker.sock:/var/run/docker.sock \
  utxo-landscape-auto:$C
```

The image build compiles `buv` for Linux and runs its `checkpoint_v3` and `landscape_state` cases. Docker access lets the driver stop and start the two containers; it does not change any Umbrel app's settings.

## The local version

The Mac keeps its own copies for films and the local server, and updates them from the node and the site with [`scripts/landscape_local_update.py`](../scripts/landscape_local_update.py):

```sh
/Users/t/.local/share/buv-r2/venv/bin/python scripts/landscape_local_update.py           # both
/Users/t/.local/share/buv-r2/venv/bin/python scripts/landscape_local_update.py blk       # the working BLK only
/Users/t/.local/share/buv-r2/venv/bin/python scripts/landscape_local_update.py dataset   # the current dataset only
```

`blk` appends the node BLK's new records to `/Volumes/4T Data/buv_render/changes.blk1.full964k` with [`sync_blk_append.py`](../scripts/sync_blk_append.py), which first proves that both files share their prefix. A remount gives the 4T drive a new device number, and `blk_chunk_hashes.py` then refuses the working BLK's chunk manifest. When only the device number changed (same inode, size and times), the script rehashes the BLK and continues only if every chunk hash is unchanged.

`dataset` makes `landscape_<tip>/` for the dataset the site serves. Files the newest local dataset already has are APFS clones of it, so they take no space, and only the new files are downloaded and checked against their SHA-256. A local update therefore costs only the new files, and older local datasets can stay. On December 5, after 4,193 blocks, the BLK took about 9 minutes (both BLKs are hashed in full before and after the 156 MB append), and `landscape_978814/` took 92 s: 49 files (1.11 GB) downloaded and 5,560 cloned. All the SSH calls share one connection, because the node refuses new password logins after a burst.

The 2D update takes its new blocks the same way: the working BLK reaches the node's tip with `landscape_local_update.py blk`, and the 2D video and history still start from 974,310.
