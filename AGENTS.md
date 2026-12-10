# Working on UTXO Timelapse

The root is the Git repository. The C++ executable remains named `buv`; the public project is **UTXO Timelapse**. Use [GLOSSARY.md](GLOSSARY.md) for canonical terms and [docs/README.md](docs/README.md) for build/operations commands.

## Purpose and priorities

This project is a research lab for making educational Bitcoin videos. It is no longer run as a public-facing service. Build every feature for the lab: take the highest throughput the machine, the node and the data can give, and prefer a setting or a constant that is easy to raise over a cap, rate limit or small default sized for anonymous visitors. When a limit exists only to protect a third party (mempool.space) or a weak device, say so beside it and keep it adjustable. The correctness and data rules below still hold. The public sites stay online: do not break them, and do not size new work for them.

## Architecture

Bitcoin Core REST → `utxo_to_change` → `changes.blk1`, then two paths:

- `visualizer` → raw RGB24 over TCP → FFmpeg → HEVC master → segmented HLS.
- `utxo_history` / `utxo_history_update` → historical lifecycle records → cloud shards and spend patches.

The native explorer and the Cloudflare Worker query the same coordinate model. The public guide is static `site/`, deployed by GitHub Pages. Public URLs: `https://bitcointimelapse.com/` (guide and 2D explorer), `https://bitcoinlandscape.com/` (3D landscape) and `https://nostitos.github.io/utxo-timelapse/`.

## Key sources

| Source | Role |
|---|---|
| `src/cpp/app/Cfg.cpp` | Authoritative parser defaults and required fields |
| `src/cpp/app/Utxo.cpp` | UTX3 checkpoints, creation heights and zero-output preservation |
| `src/cpp/app/Visualizer.cpp` | Frame loop and historical state replay |
| `src/cpp/buv/Density.h` | Double density, alive ledger, activity and flow lines |
| `src/cpp/buv/SatoshiBlockheightToPixel.h` | X/Y geometry and smooth transitions |
| `src/cpp/buv/DensityToImage.h` | Palette and logarithmic transfer |
| `src/cpp/app/UtxoHistory.h` | Offset-based BUVHIST1 layout |
| `cloudflare/utxo-video-worker/src/` | Cloud mapping, history queries, release and request handling |
| `site/technical.html` | Complete technical reference and configuration table |

## Build and test

Clone submodules. CMake ≥3.13, C++17, OpenCV and TBB are needed. See `docs/README.md` for the tested AppleClang warning/TBB flags.

```sh
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel
./build/buv -ns '-tc=density_palette,epoch_transition_mapping,checkpoint_v3'
python3 scripts/check_site.py
node scripts/check_site_mapping.mjs
node --test landscape/tests/*.test.mjs
```

Use Node 22 (`.nvmrc`); the scripts and tests also run on Node 20 and 26. Pass the test files, not the directory: Node 22 and later reject `node --test landscape/tests/`, and Node 24 and later reject `--experimental-default-type`, which no script needs. Which `node` is first on PATH differs between shells here (v20 from nvm, v26 from Homebrew), so check `node --version` or call `~/.nvm/versions/node/v22.*/bin/node` directly.

A bare `buv` invocation can run zero cases on macOS because the broad legacy unit directory is excluded. Read the case count. Build Docker from the root, never ignored legacy `buv_deploy/` source copies. Start the encoder before the renderer. Test a short meaningful range before a full run.

For a landscape change, run only the browser checks it touches (`landscape/tests/shell-browser-checks.mjs --only name,name`). Do not run the plane or Stack sats game checks unless the change is to that game; they need `--games`. The test browser is muted; never pass `--audio`.

## Correctness and data rules

- Preserve unrelated dirty work and local artifacts.
- Do not modify/delete chain data, checkpoints or full renders unless that operation is requested. Keep `allowBlkFileTruncate=false` for routine updates.
- The 3D landscape updates itself twice a week on the node ([docs/landscape-auto-update.md](docs/landscape-auto-update.md)): it extracts into the node's own BLK, publishes only the new files (`landscape_build -base`) and names the current dataset in the R2 object `landscape/current.json`, so a deploy no longer changes the dataset. Updates are differential: never rebuild a full dataset or copy one to the Mac to publish. The Mac's BLK and local datasets follow with `scripts/landscape_local_update.py`. It never refreshes owner data.
- v3 checkpoints preserve original creation heights and zero-satoshi outputs; resume requires the matching BLK size, tail and chain hash. Legacy caveats are historical, not current behavior.
- A node checkpoint does not save renderer state. Optional `rendererCheckpointLoad` resumes the separate exact ledger; without it, a later start frame requires replay. See `docs/append-optimization.md` for input binding and warm-up rules.
- Epoch-mode remapping rebuilds exact surviving contributions from the alive ledger. Do not replace this with raster averaging. Renderer, HUD, cloud inverse mapping and the guide demonstration must agree at integer pixels.
- Persistent weighted density uses `max(1, amount/5 BTC)`; flashes use actual BTC moved without a per-output minimum. Keep these distinct.
- The HUD stays at the left. Do not claim pixel identity based on a lossy encode or claim a full outpoint from the compact lifecycle index.
- Read section offsets from BUVHIST1; incremental updates can move arrays after records.
- Routine history publication should use a fresh `historyDeltaFile` and the validated `history_publication_current.json` catalog, not rediscover spends with the full-scan publisher. See `docs/history-delta-publication.md`; promote the next catalog only after its release verifies.
- The owner-data refresh (`scripts/landscape_owners.py` `advance`, `extract` and `build`, and publishing owner data) is not part of a routine site or 3D update; always ask the founder before running any of those steps. `advance` carries the same addresses through new blocks (about half an hour for a month, with build and check); `extract`, needed only when the address list changes, rereads every address's history (almost two hours). A landscape release keeps the published owner data until then.
- Verify process exits, final FFmpeg summary, frame counts, decoded boundary samples, and live playback. File growth alone is not success.

## Presentation and releases

The guide uses real rendered frames and actual interface screenshots. Label upstream material and development comparisons. Preserve existing MIT copyright and license notices, archival-media provenance, and a scoped upstream acknowledgment in the technical credits. Keep product and marketing copy focused on this project's work; do not repeat upstream attribution in tweets, loading screens, help dialogs or guide footers.

Keep local and cloud explorer HTML behavior/branding consistent. UI-only releases use a fresh immutable `sitePrefix` and release version while retaining video/history fields. GitHub Pages publishes only `site/`. Do not commit source datasets, full videos, private node config, credentials, diagnostics, `.wrangler/` or legacy deployment copies. Films are made locally. `landscape/film/` (film sources, research and review notes), the capture tool `landscape/tools/capture/` and its test `landscape/tests/capture-tx.test.mjs` are ignored and never committed to this repository. `landscape/film/` keeps its own history in a local Git repository inside that folder.

`site/assets/manifest.json` records curated preview provenance. `scripts/build_site_media.py` extracts from an existing master by integer frame index; it must not rerender or mutate the source. See `site/README.md` for budgets and screenshot provenance. Self-host fonts and preserve their licenses.

Run-specific append/publish scripts require fresh paths, ranges and manifests; inspect them before use. Historical run reports belong in `docs/history/`. Current operational files are described in `docs/render-files.md`.
