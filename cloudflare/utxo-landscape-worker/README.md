# UTXO Timelapse Landscape online

**https://bitcoinlandscape.com/** serves the 3D landscape (`landscape/web`) to any WebGPU browser, also available at https://www.bitcoinlandscape.com/ and https://3d.bitcointimelapse.com/. This Worker, `utxo-landscape`, is separate from the 2D explorer's Worker (`../utxo-video-worker`); it reads the same private R2 bucket and reuses the explorer's history query code. See [`docs/landscape.md`](../../docs/landscape.md) for the app itself.

## What the Worker serves

| Path | Source |
|---|---|
| `/` and the app files | Workers Static Assets from `landscape/web`; `landscape/web/.assetsignore` leaves out `dev/`. |
| `/app/<hash>/<file>` | The app's files (all of `landscape/web` except `guide/` and `dev/`) under the content hash that `landscape/tools/app-hash.mjs` writes to `landscape/web/app-hash.txt` at every deploy (`[build]` in `wrangler.toml`). The app shell at `/` and `/explorer` names its script, styles, fonts and import map there and carries no ETag, so browsers keep the files as immutable and a new deployment's shell always names new files. Another deployment's hash gets today's files, revalidated; without `app-hash.txt` the shell is served unchanged. The rewritten import map is allowed by its own CSP hash. |
| `/explorer` | Explicit entry to the same app shell. `/explorer/` and `/explorer.html` redirect here while preserving query options. On the public home domains, a first visit to `/` opens the app behind a welcome dialog (`ui/welcome.js`) that offers **About this site** (`/guide/`) or **Use the explorer**, while the renderer and dataset load behind it. Entering the app sets a one-year `bl_explorer` preference, so the welcome shows once. Shared view hashes, app options, existing saved settings, `/explorer` and the service aliases open the app directly. |
| `/guide/` | The guide, *What remains* (`landscape/web/guide/`), from the same static assets. Its previews and captions (`.mp4`, `.webm`, `.m4a`, `.mp3`, `.vtt`) answer single byte ranges, 304 and HEAD with the security headers. The guide's HTML is `no-cache`; its other files are cached for an hour. Every spelling of the address (`/guide`, `/Guide/`, `/GUIDE`, `/guide.html`, `/guide/index.html`) and any page path below it without a file (`/guide/views`) redirect to `/guide/` (302, query kept); a missing file such as `/guide/missing.css` stays a 404. |
| `/guide/film/<name>.mp4` | The guide's film, R2 object `landscape/guide/film/<name>.mp4` (lowercase letters, digits, dots and hyphens). It is too large for a static asset, so it is served like the dataset: single byte ranges, ETag and 304, immutable caching. The name carries the file's content hash. |
| `/dataset/index.json` | Names the current dataset: the one the R2 object `landscape/current.json` names (see Automatic updates), or `src/release.js`'s without it. `no-store`; the app reads it on startup. |
| `/dataset/<id>/<file>` | R2 objects `landscape/<id>/<file>`, except snapshots and chunks, which every dataset shares at `landscape/blobs/<sha256>` under the SHA-256 in the dataset's `manifest.json` and `chunks.json` (read once per Worker instance). Only for the ids that `landscape/current.json` and `src/release.js` name, and the dataset's file names. Single byte ranges, ETag and 304, immutable caching, CORS `*`, and an edge cache for whole objects and ranges up to 8 MiB. |
| `/owners/index.json` | Names the current owner highlight data, `{id, url, tip}` from `owners` in `src/release.js`, `no-store`. While `owners` is `null` it is a 404, and the app hides its Owners view. |
| `/owners/<id>/<file>` | R2 objects `landscape/owners/<id>/<file>` (`owners.json`, `long.bin`, `short/NNNN.bin`), only for the current and retained owner ids in `src/release.js`, served like the dataset. |
| `/api/landscape/cell?block&col&row` | The inspector's history index: the lifecycle of one landscape cell from the 2D explorer's history shards, through the shared `lifecycleJson` in `../utxo-video-worker/src/history.js`. Satoshi ranges come from the dataset's `rows.bin`, the compiled row table, so they equal the native explorer's on every row. Rate limit 8 requests/s, burst 20, per IP and isolate; cached 24 h per release and current dataset. |
| `/api/landscape/tx?txid[&spends=0]` and `/api/landscape/txid?height&satoshi` | The transaction view (`landscape/web/ui/tx.js`): one whole transaction, every input with the block that created it and every output with the transaction that spent it, and the transactions that created outputs of an amount in a block. Both run the 2D explorer's `txResponse` and `txidResponse` (`../utxo-video-worker/src/bitcoin.js`) up to this dataset's tip, with the node and mempool.space upstream. The node's raw transaction is asked first: one with more than 16 inputs is mempool.space's, because the node's Mempool fetches every prevout one by one (6 to 16 s for 224 inputs). The dataset's change chunks date the inputs, the last 8 chunks staying in memory; an input they cannot date is looked up on the node by merkle proof (0.1 s whatever the size; a status costs as much as the whole transaction, 20 s for a coinjoin). Only mempool.space can name the transaction that spent an output, and it is the slow answer (0.2 to 0.9 s, at times several seconds): `spends=0` leaves the spenders out, so the outputs carry no `spent` and the answer says `partial: true`, in about 0.2 s. Inputs the change log cannot date are looked up, up to `TX_LOOKUP_LIMIT` transactions per answer (40 in `wrangler.toml`, 24 without the var), six at a time; the rest have no age. Each is a subrequest and this account's plan allows 50 per invocation; the paid Workers plan allows 1,000, and 900 then dates every input of the largest coinjoins. Rate limits per IP and isolate, spent only when a lookup misses the cache, are vars in `wrangler.toml` as `rate,burst`: `TX_RATE` (2/s, burst 100) for whole transactions and `txid`, which is the one that protects mempool.space, `NODE_RATE` (30/s, burst 600) for `spends=0` and `CELL_RATE` (30/s, burst 300) for cells; without the vars 2/s and 30, 8/s and 20, 8/s and 20. Cached 30 days per release. |
| `/types/index.json`, `/types/<id>/<file>` | Type highlight data, named by `types` and `retainedTypesIds` in `src/release.js` and served from R2 `landscape/types/<id>/<file>` exactly like owner data. While `types` is `null` the index is a 404 and the app's Owners menu has no Types section. |
| `/health`, `/robots.txt` | Liveness and crawler rules (`/dataset/`, `/owners/`, `/types/` and `/api/` disallowed). |

### Your own Mempool

Both Workers ask the maintainer's own Mempool before mempool.space (`cloudflare/utxo-video-worker/src/bitcoin.js`, shared by both). `MEMPOOL_API` in `wrangler.toml` names its `/api` URL, and the Workers VPC binding `MEMPOOL_NODE` carries those requests through a Cloudflare Tunnel, so the node has no public hostname. Without `MEMPOOL_API` everything goes to mempool.space, as before; without the binding (the local preview) requests go to the URL directly.

The pieces, all in this Cloudflare account: the tunnel `umbrel-node` (Networking → Tunnels), the VPC Service `mempool-node` (Compute → VPC; HTTP to `127.0.0.1:3006`, the Umbrel Mempool app, through that tunnel) and, on the node, the container `cloudflared-umbrel-node` (`--network host --restart unless-stopped`, connector key in `/home/umbrel/cloudflared-umbrel-node/env`, mode 600). A deploy with the binding needs the Workers token to carry the **Connectivity Directory Bind** permission. Deleting the tunnel or the VPC Service cuts the node off; the Workers then fall back to mempool.space after the 5 s timeout, once a minute.

- The Umbrel app runs Mempool in Electrum mode. Bitcoin Core keeps no spender index, so it reports an output as spent without naming the transaction that spent it, and outspends always come from mempool.space (one request per transaction).
- It derives a transaction's height from its own tip, which lags Bitcoin Core for a moment after each block (and for minutes after a restart). The Worker checks the transaction's height against its block hash and asks mempool.space for the whole answer when they disagree, and it leaves an input undated when the looked-up height is not one of the creation blocks the change log lists for its amount.
- A node that does not answer within 5 s, or answers with a 5xx, is skipped for a minute. Large transactions whose inputs come from other large transactions are slow there: the app loads every input of a transaction even for its status, about 4 s for a 250-input CoinJoin, so those fall back to mempool.space.

Every response carries a Content Security Policy that allows the inline import map by hash (`importMapHash` in `src/release.js`), `data:` fonts (lil-gui embeds its icon font that way) and Cloudflare's analytics beacon, plus `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp` and frame denial. Changing the import map in `index.html` requires a new hash: `node landscape/tools/csp-hash.mjs` prints it and `--check` compares it with `release.js`.

Cloudflare Web Analytics is switched on for the `bitcointimelapse.com` zone, so the edge injects its beacon (`static.cloudflareinsights.com/beacon.min.js`) into every HTML page, this site's and the 2D explorer's alike, and the beacon reports to `cloudflareinsights.com`. Both sites' policies allow exactly those two hosts, so visits to `3d.` appear in the zone's Web Analytics next to the 2D explorer and the guide. The beacon loads with CORS (`crossorigin` plus `Access-Control-Allow-Origin: *`), which cross-origin isolation requires.

Hostnames: `https://utxo-landscape.nostisos.workers.dev` and the route `3d.bitcointimelapse.com/*` on the `bitcointimelapse.com` zone (added 2026-10-08, failure mode "fail closed"). The route is more specific than the 2D explorer's wildcard route on that zone, so it takes `3d.` requests while the apex and every other subdomain still reach `utxo-video-cdn`. The Workers token in `~/.config/utxo-r2/workers-token` cannot read or edit zone routes, so the route lives in the dashboard of the account that owns the zone (Workers & Pages → utxo-landscape → Domains) and `wrangler.toml` declares none: a deploy leaves it in place. Deleting the route there returns `3d.` to the 2D explorer.

On 2026-10-12, the `bitcoinlandscape.com` zone was added to the same Cloudflare account with routes `bitcoinlandscape.com/*` and `www.bitcoinlandscape.com/*`, both to `utxo-landscape` with failure mode "fail closed". Registration stays at Porkbun; authoritative nameservers are `bjorn.ns.cloudflare.com` and `opal.ns.cloudflare.com`. The existing Porkbun MX and SPF records were imported. These routes are also managed in the dashboard and survive Wrangler deploys; the same deployed app and immutable R2 dataset serve all three public landscape hostnames.

## Deploy

```sh
node landscape/tools/csp-hash.mjs --check
node scripts/check_landscape_worker.mjs
node --test landscape/tests/*.test.mjs
git switch master && git pull --ff-only   # deploy what master holds, after the PR merges
node scripts/check_live_release.mjs --preflight   # origin/master, nothing uncommitted
cd cloudflare/utxo-landscape-worker
CLOUDFLARE_API_TOKEN="$(cat ~/.config/utxo-r2/workers-token)" npx wrangler@4.86.0 deploy
cd ../..
node scripts/check_live_release.mjs --wait 120
curl -fsS https://bitcoinlandscape.com/dataset/index.json
```

A deploy uploads the working tree's `landscape/web` and bundles `../utxo-video-worker/src/history.js`, `mapping.js`, `r2_object.js` (the R2 file serving both Workers share) and that Worker's `release.js`, so the cell API follows the history routing current at deploy time. Deploy only from master after the change has merged: a deploy from a branch that lacks another merged release rolls that release back. Responses carry `X-Worker-Version`, and the app shell carries the same name as `<html data-release>`, which the app shows at the end of the HUD's status line and at the bottom of the help dialog (?), so a tab says which release its code came from; bump `version` in `src/release.js` for every release. `scripts/check_live_release.mjs` fails unless the checkout is the fetched `origin/master` and every hostname of both Workers answers with the version in its `release.js` (`--wait` gives aliases time to catch up); `--preflight` checks only the checkout, before the deploy, and also fails on uncommitted files under `cloudflare/` or `landscape/web/`, which a deploy would upload. Roll back with `npx wrangler@4.86.0 rollback`.

### Publish the guide's film

Name a new film `what-remains-<cut>-1080-<first 8 hex digits of its SHA-256>.mp4` (the vertical version `what-remains-<cut>-1080x1920-<hash>.mp4`) and upload it before deploying a guide that references it:

```sh
AWS_SHARED_CREDENTIALS_FILE=~/.config/utxo-r2/credentials aws s3 cp <file> s3://utxo-video/landscape/guide/film/<name> \
  --content-type video/mp4 --endpoint-url https://f147815debbc98aca5b60c0caeeb29e6.r2.cloudflarestorage.com
curl -fsS -r 0-15 https://bitcoinlandscape.com/guide/film/<name> | xxd   # after the deploy: 206 and an ftyp box
```

Record its `url`, `r2Key`, `bytes` and `sha256` under the film's `remote` entry in `landscape/web/guide/assets/manifest.json`. For the local server, keep a copy at `landscape/web/guide/film/<name>`; Git and `.assetsignore` exclude that folder, so a deploy never uploads it. Keep the previous film in R2 until the release that replaced it is no longer a rollback target.

## Publish a dataset

Twice a week the node publishes the new files of a dataset for its tip and names it in `landscape/current.json`, with no deploy (`scripts/landscape_node_update.py`, [docs/landscape-auto-update.md](../../docs/landscape-auto-update.md)). By hand, run it on the node (`landscape_node_update.py run`) rather than these steps. The steps below describe a full dataset built on the Mac.

Datasets are immutable: each one gets a new prefix `landscape/d<tip>-<yyyymmdd>`. The upload scripts need boto3 (`python3 -m venv /tmp/landscape_r2_venv && /tmp/landscape_r2_venv/bin/pip install boto3`). The checksum variables keep every upload a plain single PUT whose ETag is the file's MD5.

1. Build and verify the dataset locally (`landscape_build`, `landscape_verify`; see `docs/landscape.md`).
2. Upload everything except the manifest. `scripts/landscape_r2_publish.py` stores each snapshot and chunk once for all datasets, at `landscape/blobs/<sha256>` under the SHA-256 that `manifest.json` and `chunks.json` record, and uploads only content the bucket does not hold yet: the update's new snapshots and chunks and the rewritten last chunk. `rows.bin`, `blocktimes.bin`, `blocktimes-delta.bin` (datasets built since November 2026) and `chunks.json` go to the dataset's prefix. A rerun skips everything already present, and a first publication uploads everything:
   ```sh
   export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
   /tmp/landscape_r2_venv/bin/python scripts/landscape_r2_publish.py "/Volumes/4T Data/buv_render/landscape_<tip>" \
     --prefix landscape/<id> --no-manifest
   ```
   Until November 2026 every dataset was a full copy of about 77 GB, mostly made by copies inside R2: the November 3 dataset `d974481-20261103` copied 5,557 files (77.0 GB) and uploaded 6 (100 MB). With shared files it stores only those 6. On November 4, `d974621-20261104`, the first dataset published this way, uploaded 4 files (96 MB) in 9 s and shared the other 5,558.
3. `/tmp/landscape_r2_venv/bin/python scripts/landscape_r2_verify.py "/Volumes/4T Data/buv_render/landscape_<tip>" --prefix landscape/<id> --no-manifest` checks every file's size and MD5, the snapshots and chunks under `landscape/blobs/`, and that nothing else exists under the prefix.
4. Upload `manifest.json` (`landscape_r2_publish.py` without `--no-manifest`), then run step 3 without `--no-manifest`.
5. Name the dataset in `landscape/current.json` (see Automatic updates); the Worker serves it within a minute.
6. A retained dataset costs only its own files under its prefix (about 1 MB), because it shares its snapshots and chunks with the others. To retire one, remove its id from `retainedDatasetIds` in `landscape/current.json` and in `src/release.js` (deploy), check that `/dataset/<old-id>/manifest.json` is a 404, then delete its prefix:
   ```sh
   AWS_SHARED_CREDENTIALS_FILE=~/.config/utxo-r2/credentials aws s3 rm s3://utxo-video/landscape/<old-id>/ --recursive \
     --endpoint-url https://f147815debbc98aca5b60c0caeeb29e6.r2.cloudflarestorage.com
   ```
   Never delete under `landscape/blobs/` by prefix: every dataset reads from it. Shortcut: shared files that no dataset lists any more (each update's replaced last chunk, a few MB) are not pruned; add a sweep that keeps every file named by a supported dataset's tables if they ever add up.
   Retention of the 2D stream and history follows object references in the supported playlists and
   per-shard catalogues: a prefix's age does not establish that its contents are obsolete. Preserve
   current local manifests, the publication catalogue, checkpoints and append ledgers for updates.

## Automatic updates

The R2 object `landscape/current.json` names the current dataset, so a new tip needs no deploy:

```json
{"format": "utxo-landscape-current-1", "serial": 2, "updatedUtc": "2026-12-08T10:31:02+00:00",
 "dataset": {"id": "d979400-20261208", "tip": 979400}, "retainedDatasetIds": ["d978811-20261204", "d974621-20261104"]}
```

`src/data.js` reads it at most once a minute per Worker instance and checks it. Instances refresh independently, so for up to a minute after a release one can serve an index naming the new dataset while another still holds the previous pointer; a request for a dataset id the instance does not list therefore re-reads the pointer before answering 404, at most every 5 s (on December 10 the release check got such a 404). The check wants a dataset id of the form `d<tip>-<yyyymmdd>` that starts with its own tip, a positive `serial` and valid retained ids. The dataset it names is current: `/dataset/index.json`, the cell API's column range, the transaction lookups' tip and the change log that dates their inputs follow it, and cached cells and lookups are keyed by `version` and dataset. Its retained ids and every dataset `src/release.js` names stay servable. When the object is missing, `src/release.js`'s dataset is current, exactly as before the pointer. When it cannot be read or fails the check, the last good value keeps serving (`src/release.js`'s, retried every 5 s, before one has loaded), and the error is logged.

`scripts/landscape_node_update.py` writes it on the node after the dataset has passed every check ([docs/landscape-auto-update.md](../../docs/landscape-auto-update.md)); its `rollback` command names the previous dataset again. While the object exists, `dataset` in `src/release.js` is only the fallback, so a deploy never changes the current dataset; `check_live_release.mjs` compares `X-Worker-Version`, which stays `version` from `src/release.js`.

## Publish owner data

Owner data (`docs/landscape-owners.md`) is immutable like a dataset: each build gets a new prefix `landscape/owners/o<tip>-<yyyymmdd>`. It is small, so every build is uploaded whole.

1. Build it for the published dataset's tip (`docs/landscape-owners.md`) and check it against that dataset:
   ```sh
   node landscape/tools/owners-check.mjs --data "/Volumes/4T Data/buv_render/landscape_<tip>" --owners "/Volumes/4T Data/buv_owners/<id>"
   ```
2. Upload the directory's `owners.json` and `.bin` files:
   ```sh
   export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
   /tmp/landscape_r2_venv/bin/python scripts/r2_upload_tree_singlepart.py "/Volumes/4T Data/buv_owners/<id>" \
     --prefix landscape/owners/<id> --endpoint https://f147815debbc98aca5b60c0caeeb29e6.r2.cloudflarestorage.com \
     --credentials ~/.config/utxo-r2/credentials --state ~/.config/utxo-r2/landscape-owners-<id>-state.json \
     --workers 8 --include owners.json .bin
   ```
3. Verify the upload before switching: the listing must hold exactly `owners.json`, `long.bin` and the `short/` files that `owners.json` lists, with the byte counts it gives (`files.long.bytes`, `files.short[].bytes`):
   ```sh
   AWS_SHARED_CREDENTIALS_FILE=~/.config/utxo-r2/credentials aws s3 ls s3://utxo-video/landscape/owners/<id>/ --recursive \
     --endpoint-url https://f147815debbc98aca5b60c0caeeb29e6.r2.cloudflarestorage.com
   ```
4. In `src/release.js`, set `owners` to `Object.freeze({ id: '<id>', tip: <tip> })`, move the previous owners id (if any) to `retainedOwnersIds`, bump `version`, then deploy (see Deploy).
5. Check it live. The index must name the new id, and `long.bin` must have the `bytes` and `sha256` of `files.long` in `owners.json`:
   ```sh
   curl -fsS https://bitcoinlandscape.com/owners/index.json
   curl -fsS -o /tmp/owners-long.bin https://bitcoinlandscape.com/owners/<id>/long.bin
   wc -c < /tmp/owners-long.bin && shasum -a 256 /tmp/owners-long.bin
   ```
   Then open `https://bitcoinlandscape.com/#own=binance` and check the highlight while playing.

To roll back, set `owners` to the previous id (kept in `retainedOwnersIds`), or to `null` to hide the Owners view, bump `version` and deploy; `npx wrangler@4.86.0 rollback` also returns the previous release. Retained ids stay servable for open tabs. Retire an old id as with datasets: remove it from `retainedOwnersIds`, deploy, then delete `landscape/owners/<old-id>/`.

## Publish type data

Type data (`docs/landscape-types.md`) is published exactly like owner data, with `types` in every place of the steps above: build and check it for the published dataset's tip, upload `/Volumes/4T Data/buv_types/<id>` to the prefix `landscape/types/<id>` (state file `~/.config/utxo-r2/landscape-types-<id>-state.json`), verify the listing, set `types` in `src/release.js` to `Object.freeze({ id: '<id>', tip: <tip> })` with the previous id in `retainedTypesIds`, bump `version` and deploy. Check `https://bitcoinlandscape.com/types/index.json` and `long.bin` as for owners, then open `https://bitcoinlandscape.com/#own=whirlpool`. Setting `types` back to `null` hides the Types section.

## Verify

```sh
curl -fsSI https://3d.bitcointimelapse.com/
curl -fsS -H 'Range: bytes=0-127' https://3d.bitcointimelapse.com/dataset/<id>/snapshots/0966827.bin | xxd | head -2
curl -fsS 'https://3d.bitcointimelapse.com/api/landscape/cell?block=314000&col=4287&row=1515'
curl -sS -o /dev/null -H 'Accept-Encoding: br, gzip, zstd' -D - https://3d.bitcointimelapse.com/dataset/<id>/chunks/00000.bin | grep -i -E 'content-(type|encoding)'
~/.nvm/versions/node/v22.23.2/bin/node landscape/tests/shell-browser-checks.mjs --url https://3d.bitcointimelapse.com/ --explorer https://3d.bitcointimelapse.com
```

The example cell returns 1 live output of 21,236 sat and 3 spent before block 314,000, the same as the native explorer. Check real playback in a browser; HTTP 200 alone does not prove the replay works.

Change chunks and `blocktimes-delta.bin` are read whole, so the Worker labels them `application/x-protobuf`, a type Cloudflare compresses for browsers that accept Brotli, gzip or Zstandard (a chunk shrinks by about a third); the app reads them as bytes and checks each chunk's SHA-256 after decoding. Snapshots stay `application/octet-stream`: they are read in ranges, and partial (206) responses are never compressed. The chunk check above must show a `content-encoding` header; without one, set the type back to `application/octet-stream` and add a Cloudflare Compression Rule for `/dataset/*/chunks/*` instead.

Storage is about 77 GB for all datasets together, because they share their snapshots and chunks (1,109 snapshots and 4,453 chunks at block 974,621), roughly 1.2 USD a month in R2. Egress is free; browsers read with ranges, and the edge cache absorbs repeated ranges.
