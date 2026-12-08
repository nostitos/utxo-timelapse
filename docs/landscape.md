# UTXO Timelapse Landscape

The landscape is a 3D view of the same UTXO set the film shows, explored in a browser, either online or on this machine. Creation block runs left to right on a linear axis, one column per 64 blocks. The film's 2,072 amount rows run front to back, with the largest amounts farthest from the default camera. Height and colour show a switchable measure — amount-weighted density, output count or BTC value — of the outputs still unspent at the current block.

The browser rebuilds that state exactly. A Web Worker replays `changes.blk1` from tile-indexed snapshots, so every block you land on, by seeking, stepping or playing at 1×, is the exact UTXO set after that block. `landscape_build` writes the dataset once. Online, at **https://bitcoinlandscape.com/**, a Cloudflare Worker serves the app and the dataset from R2 and answers the inspector's cell lookups from the 2D explorer's history shards (see Online below). Locally, a dependency-free Node server serves the app and the dataset on `127.0.0.1:12990`, and an optional second native explorer answers cell lookups.

The implementation contract, with byte formats, the worker protocol and the rendering and settings interfaces, is [`landscape/SPEC.md`](../landscape/SPEC.md).

## Run it

Build and verify the dataset once. The output directory must be new or empty.

```sh
./build_local/buv -ns -tc=landscape_build -cfg=configs/buv_explorer.json \
  -outDir="/Volumes/4T Data/buv_render/landscape_966827"
./build_local/buv -ns -tc=landscape_verify -cfg=configs/buv_explorer.json \
  -data="/Volumes/4T Data/buv_render/landscape_966827" \
  -checkpoint="/Volumes/4T Data/buv_render/renderer_before_965400.bin"
```

Use `-outDir=`. doctest treats `-out=` and `-o=` as its own report file and truncates that path before any task runs, so the build refuses them. Optional build arguments are `-end=BLOCK` for a shorter development dataset, `-snapshotBytes=` (default 16 MiB) and `-threads=`. The build reads the BLK file, its index and `utxo_history.bin` read-only and refuses any axis other than the published film axis.

Serve the app, then open http://127.0.0.1:12990/ in a WebGPU browser (tested: Chrome 154, Safari 27.0.1 and the Codex in-app browser):

```sh
node landscape/tools/serve.mjs --data "/Volumes/4T Data/buv_render/landscape_966827"
```

The inspector's history section and the transaction view ask `/api/landscape/`, which `serve.mjs` passes on to bitcoinlandscape.com: they need an internet connection and no other program. To read the local history file instead, run a second native explorer next to the installed one, which stays on port 12988, and add `?explorer=http://127.0.0.1:12989` to the page's address (that explorer looks up no transactions):

```sh
./build_local/buv -ns -tc=utxo_explorer -cfg=configs/buv_explorer.json -port=12989
```

`?webgl=1` forces the WebGL2 fallback. Quality is then capped at High, and the features that need compute shaders (cylinder columns, SSGI, automatic exposure) are off, so the whole landscape is the heightfield. The URL hash keeps the block, camera, navigation mode, look and the settings that differ from the look, so a copied link reproduces the view. It leaves out the quality and the settings a quality tier sets, plus automatic resolution scaling: those belong to the device. A link that names them, such as an older link with `preset=Ultra`, opens at the quality of the device that opens it (`viewURL()` and `fromURL(…, {view: true})` in `settings.js`). A look's own value for such a setting still applies, as it does when you pick the look.

## Online

The landscape runs publicly at **https://bitcoinlandscape.com/**, also reachable at https://www.bitcoinlandscape.com/, https://3d.bitcointimelapse.com/ and https://utxo-landscape.nostisos.workers.dev/. A separate Cloudflare Worker, `utxo-landscape`, serves the app from Workers Static Assets and the dataset from the 2D explorer's private R2 bucket under `landscape/<id>/`, the id that the R2 object `landscape/current.json` names (its snapshots and chunks are shared by every dataset under `landscape/blobs/`), and it answers the inspector's cell lookups from the explorer's history shards. Twice a week the node builds and publishes the new files for its tip ([landscape-auto-update.md](landscape-auto-update.md)). [`cloudflare/utxo-landscape-worker/README.md`](../cloudflare/utxo-landscape-worker/README.md) covers deploying, publishing a dataset for a new tip and rolling back. The 2D explorer links to the landscape with a small grey **3D** link in its control bar, after the **?** button (in the **More** panel on phones); it opens https://bitcoinlandscape.com/ in a new tab at the block being watched (`#b=<block>`). The illustrated guide does not link to the landscape yet.

Three things change online, all decided in `landscape/web/ui/online.js`:

- The app loads the dataset named in `/dataset/index.json`, so a new tip only changes the R2 object `landscape/current.json`. Each tip is a full, immutable dataset under its own prefix. Owner data for the Owners view works the same way through `/owners/index.json`; while the release names none, the Owners button stays hidden.
- A first visit, with no saved settings, starts at Balanced quality with automatic resolution scaling (target 60 fps, scale 0.5–1), whether or not it arrives through a link. A browser without WebGPU, a software WebGPU adapter (such as SwiftShader), a touch-only device or one that reports 4 GB of memory or less starts at Performance and says so. A touch-only screen with more than 2 device pixels per CSS pixel renders at most about 2 (scale at most 0.65 on a 3× phone). A saved quality takes precedence on later visits; a link sets the view and its look but never the quality. Every look and quality stays one click away, and `?startup=high` gives the local default. Choosing a quality in the panel turns automatic scaling off, so the tier renders at its own resolution; the message offers Undo, and Advanced › Display turns it back on. Those same low-end devices keep 128 MB of downloaded change chunks instead of 512 MB on every visit.
- The inspector's history section asks `/api/landscape/cell` on the same origin, and its 2D link opens https://bitcointimelapse.com/explorer at the nearest pixel.

The cell API reuses the 2D explorer's lifecycle code: `lifecycleJson` was extracted from `/api/pixel` in `cloudflare/utxo-video-worker/src/history.js` and is bundled into the landscape Worker. The 2D Worker itself was not redeployed. Against the same R2 data, the refactored code answers 27 sampled `/api/pixel` queries byte-identically to the old code and to the live 2D explorer.

### Online measurements

Measured on 2026-10-08 from this Mac over a home connection in Toronto (served from Cloudflare's Toronto location), in Chrome 154 with a fresh profile, so on the first-visit settings. The replay downloaded at roughly 13–18 MiB/s.

| Measure | Result |
|---|---|
| Upload | 5,478 data files in 44.6 min (26.8 MiB/s, eight parallel single-part uploads), then the manifest. All 5,479 objects, 75,324,834,046 bytes, match the local files by size and MD5. |
| First visit | Balanced with auto scale. The exact tip appears 1.5–2.0 s after navigation, after 6.9 MB in 101 requests. |
| Random seeks, 30 blocks | Median 1.48 s, 95th percentile 1.97 s from cold R2 (one outlier at 6.6 s). The same 30 blocks again with Cloudflare's cache warm: 0.86 s and 1.14 s. Every seek landed exactly. |
| 1× from block 840,000 | 3,602 blocks in 60.0 s, exact, with no snapshot shortcut and never behind. |
| 600 blocks/s target from block 630,000 (the 10× speed of that release) | 446 blocks/s, limited by the download; the HUD showed the achieved rate. |
| Max | 1,040 blocks/s at 630,000 and 667 at 840,000. |
| Replay worker memory | 526 MB |
| 4K, headed fullscreen (3840 × 2072) | First visit: Balanced at full resolution, 119.6 fps (the display's 120 Hz cap), 5.4 ms GPU. Ultra at block 630,000 with the inspector open: 61.5 fps at full resolution, 14.8 ms GPU. |
| Browser checks | `shell-browser-checks.mjs` passes 43 of 43 in Chrome and in Brave against https://3d.bitcointimelapse.com/. |
| Cell API against the native explorer | 24 of 26 sampled cells identical. The other two are the densest cell at the tip (column 15,100, row 1,822), queried at the tip and with a block beyond it; they differ only in the `pop` curve, from floating-point histogram bin edges, as `/api/pixel` does against the native explorer. Median 260 ms per lookup. |

Playback streams the change log. After block 420,000, 1× needs about 1.2–2.2 MiB/s, 2× twice that and 5× about 6–11 MiB/s, so 1× and 2× suit most broadband connections while 5×, 10×, 20× and Max follow the connection's speed. When the download is slower than the speed, playback is paced to it and the HUD says download-limited: the picture moves on every frame at the download rate instead of racing through each 4 MiB chunk and then waiting for the next. Each seek replays up to 16 MiB of changes from the nearest snapshot, which accounts for most of an online seek.

Storing the dataset costs about 1.1 USD a month in R2 (75 GB); R2 charges nothing for egress. Cloudflare Web Analytics counts visits: the zone injects its beacon into every page, and both this site's and the 2D explorer's Content Security Policy allow it.

## Guide and film

On a first visit to `bitcoinlandscape.com` or `www.bitcoinlandscape.com`, the home page opens the app behind a welcome dialog that offers **About this site**, which opens the guide, or **Use the explorer**. The renderer and dataset load behind it, and Esc or a click outside the dialog also closes it. Entering the app remembers the visit for a year, so the welcome shows once; existing saved landscape settings also count as a returning visitor. The guide's **Explore the landscape** links use `/explorer`, which always opens the app directly, as do shared links with a block/camera hash, explicit app options and the service aliases. If cookies and browser storage are both blocked, the welcome shows on every visit to the bare domain.

**https://bitcoinlandscape.com/guide/** is *What remains*, a visual essay and practical guide to the landscape (`landscape/web/guide/`). It is one static page. **Watch the film** in the opening plays the narrated film (3 minutes 12 seconds) in a dialog at 1080p, with captions and a link to its 4K version on YouTube. A phone held upright (portrait, at most 900 px wide) gets the film's vertical version at 1080×1920, with the same timing, voice and text; the choice is made when the dialog opens. Seven movements follow the film (Field, The map, Five places, A cell, Time, From above, Readings), then an invitation into the app. After them come the practical guide (navigation in map and fly mode with a compact key reference, touch, playback, the inspector, looks, quality, sharing, a short technical reference) and an index of the views. Plane mode and Stack sats are left for visitors to find in the app. The page carries no dataset dates or hosting details, so it stays current as the data updates. The app's help dialog and loading card link to it, and so does the wordmark at the top of the block panel, which looks like plain text. `/guide` in any spelling (`/Guide`, `/GUIDE/`, `/guide.html`) and any page path under it without a file redirect to `/guide/`. The 2D guide in `site/` is unchanged.

Every picture is a capture of the real app at the pinned dataset, `d972052-20261018`; stills and previews taken from the film keep its labels, axes and insets, which are drawn from the same data. Each "Explore this view" link opens the app at the scene's recorded block, camera, look and settings, and `assets/manifest.json` records each scene's link and each media file's source and checksum. Previews load near the viewport, and at most one plays at a time. They pause when scrolled away, when the tab is hidden or while the film is open, and they start as posters under reduced motion or Save-Data. The previews taken from the film and the Field preview play once and hold their final frames; Replay starts them again explicitly. The film has native controls and plays sound only after the visitor presses Watch the film. At 71 MB each, the film and its vertical version are too large for Workers Static Assets (25 MiB a file), so they live in R2 under `landscape/guide/film/`, named with its content hash, and the Worker serves it at `/guide/film/<name>` with byte ranges (see the Worker's README). `python3 scripts/check_landscape_guide.py` checks the manifest, the links and the size budgets: the first load under 1.5 MiB, each preview under 8 MiB and the static guide under 120 MiB; for the film it checks the declared R2 key, size and SHA-256, and a local copy if there is one.

Only media used by the guide is included in this website release; the film is a 1080p web encode of the narrated cut. The separate marketing package, masters, promotional edits, verticals, audio stems and production tools remain local. The public manifest keeps the dataset version, scene links and source checksums without exposing local filesystem paths.

## Controls

The bar at the bottom has two rows. The scrubber runs across the whole window, with the halvings marked. Under it, at the left, are play and the steps, the speed menu, the block and date field and Follow; at the right are Places, Owners, Fly and Share, each with an icon and a label, then Sound, Settings and Help as icons. Narrower windows drop the date and then the labels.

| Keys or gesture | Action |
|---|---|
| Space | Play or pause |
| `[` / `]` | Back or forward one block (exact) |
| Shift + `[` / `]` | Back or forward 1,008 blocks (about a week) |
| 0, 1, 2, 3, 4 | Speed 0.5×, 1×, 2×, 5×, Max (also the speed menu in the timeline) |
| Speed menu | Also offers 10× (600 blocks/s) and 20× (1,200 blocks/s); every block is replayed |
| N or the Follow button | Follow tip: the camera moves with the newest block, at its speed and in its direction; N again stops |
| M or the Sound button | Sound on or off (off at first, remembered in this browser): a click for each spend flash on screen while the chain plays, and the engine in plane mode; the button stays lit while it is on |
| Drag | Pan; the grabbed point stays under the cursor |
| Right-drag or Shift-drag | Orbit around the point under the cursor |
| Wheel or trackpad pinch | Zoom toward the cursor |
| Double-click | Fly to that point |
| Point | A card under the block panel shows the cell under the cursor (under the crosshair in flight mode): its amount band, its blocks and the days they were mined, and its unspent outputs and their value at the current block, updating live from data already in the browser. Ranges read "A to B". Zoomed out, it covers the merged cell drawn there. Pointing at nothing leaves the last reading dimmed for a moment, and it stays while the pointer is on the card; its × hides the card until the page reloads |
| Click or I | Inspect the cell under the cursor (the crosshair in flight mode, the nose circle in plane mode) |
| Arrows, Q/E, PgUp/PgDn | Pan, rotate, tilt |
| F, or Camera in the Fly menu | Flight mode: mouse look, WASD, E/Q up and down, Shift 4×, wheel sets speed; the Fly button stays lit while it is on and a click on it lands; Esc returns to map mode |
| T, or Free flight in the Fly menu | Plane mode in the chosen craft (plane, bird or jet): the mouse is a stick (sideways banks, up raises the nose) and the bank turns the craft; A/D and ←/→ bank, ↑/↓ nose up and down, W/S speed, Shift boost, wheel sets the camera distance, C next craft, Enter Stack sats, M sound; Esc or T returns to map mode |
| O or the Owners button | Owners: light the outputs paying an exchange's known addresses in its colour and dim or hide the rest (shown when owner data exists) |
| G, P, H or ? | Graphics settings, places, help |

Follow tip keeps the camera moving with the tip, the edge where new outputs are created. Turning it on (N or the Follow button) leaves the camera where it is; from then on, while the blocks advance, the camera slides along the block axis by the same distance (one block is 0.001 units, so 1× moves it 0.06 units a second) and keeps its height, depth and direction. The worker delivers blocks in small bursts, so the camera eases after the tip with a quarter-second time constant: it glides on every frame, trails the tip by about a quarter second of blocks while playing and settles exactly as far as the tip went once playback stops. Moving through time any other way moves it too: the single-block and 1,008-block steps, dragging the scrubber and the block and date fields glide the camera to the new tip, as far as the tip went, in about a second. Places, links and imported views set the camera themselves, so following starts again from where they put it. Following works in map and flight mode; you can still pan, orbit, zoom and fly, and every gesture and animation in progress moves with it. Plane mode pauses it, and it resumes from wherever the plane lands. Links and exported views record it as `follow=1`.

Sound is off at first. M or the **Sound** button in the bar at the bottom turns it on, and the browser remembers the choice. While the chain plays, each spend flash on screen makes a short click, like a raindrop, after the film's audio synthesizer: older coins click darker (over 100,000 blocks old, centred at 1.6 kHz) and young ones brighter (under 100 blocks, 7 kHz), more BTC moved is louder, and a flash on the left of the screen sounds on the left. Distance is measured against the view: flashes as far away as the typical flash on screen play at full level whether you are high above the map or skimming the columns, nearer ones are no louder, and farther ones fade (to 40% at twice the distance, 12% at four times) and sound duller. Every flash clicks, up to 4,000 a second: a few spends are separate clicks, and busy blocks overlap into the hiss of rain that grows louder with activity, though far less than the number of flashes. The clicks are queued about a tenth of a second ahead, so a short hitch in the frames (a busy browser or extension, a slow frame) does not interrupt them; if one empties the queue, the app keeps more in hand from then on, up to 0.4 s, and eases back over a minute. Seeking and scrubbing are silent, and with Flashes off there is nothing to hear except the plane. The same switch covers the plane's engine.

Plane mode is a simple arcade flight sim for exploring the landscape, with three crafts and a game (below). T or Free flight in the Fly menu puts the chosen craft, at first a small plane, in the air above the point at the centre of the view, already flying in the view's direction; there is nothing to start or set up. It flies like a plane: you bank to turn. The mouse is a stick that springs back to the centre: move it sideways and the plane rolls, and the bank, not the stick, turns it, more steeply the more it is banked and more widely the faster it flies. Centre the stick and the plane holds its bank and slowly rolls level; roll the other way to level the wings sooner. Pushing the stick up raises the nose along the plane's own axis, so nose up in a bank tightens the turn. A/D and the left and right arrows bank; the up and down arrows raise and lower the nose. Mouse, arrows and gamepad all go up for nose up; Invert Y in the camera settings switches them to the flight-sim convention, pulling back for nose up. Keys ease in over a quarter of a second. The chase camera swings after the plane and keeps the horizon level, so the bank shows, and a stick dot next to the throttle bar shows where the stick is. W and S set the throttle (0.25 to 16 units a second on a logarithmic scale, so each quarter of the bar multiplies the speed by 2.83; it starts at 2, and full throttle takes about a minute from genesis to the tip) and Shift triples it. The plane spans 0.4 units, about six columns, and the chase camera starts 2 units behind it (the wheel moves it from 0.8 to 40). Hitting a column taller than a small step bumps the plane: it stops in front of the column, loses half its speed and pitches up, and flies on. With Terrain collision off it flies through the columns. A card at the bottom right lists the controls for as long as you fly. A line at the top shows the 64-block column under the plane, its date and the amount of its row, with a throttle bar; the small circle shows where the nose points, and I inspects the cell there. While flying, the cylinders reach 1.6 times farther and their disc moves ahead of the camera, so the sharp area extends about 2.5 times as far in front of the plane (about 26 units at Balanced and 39 at High in a 1600 × 900 window, against 10 and 15 in the other modes); this roughly doubles the cylinder GPU time. A synthesized propeller engine (Web Audio, no files) follows the throttle and boost, adds wind with the airspeed and thumps on a bump; it plays while Sound is on (M or the Sound button). Time runs independently: Space and the time keys still work, and flying never seeks. Links made while flying open in map mode at the camera. A standard gamepad also flies the plane: left stick to bank and pitch (pull back for nose up), RT and LT for the throttle, A to boost, Start to take off or land, B to land, Y for the next craft and X to start Stack sats. Plane mode is for keyboard and mouse; touch-only devices show no Fly button.

The Fly button opens a menu in the style of Places. On the left you choose the craft; the choice is remembered in this browser. On the right, Free flight takes off, Stack sats takes off and starts the game, and Camera flies the camera itself, as F does; the Stack sats line shows your best stack with the chosen craft. While you fly, the button is lit and a click on it lands. C changes the craft at any time, also in flight, where the new craft carries on from the same spot, heading and throttle setting. The three crafts share the flight model above and differ in their numbers:

| Craft | Speed | Feel | Size, chase camera | Collects coins within |
|---|---|---|---|---|
| Plane | 0.25 to 16 units a second, Shift 3× | Steady; banks to turn, the wings level slowly | 0.4 units; 2 behind (0.8 to 40) | 1 unit |
| Bird | 0.1 to 4, Shift 2× | Slow and nimble: rolls quickly, turns in about a sixth of the plane's radius (each at its start speed and 45° of bank), levels its wings three times as fast, flies 0.06 above the columns and rides over rises up to 0.5; it flaps faster with the throttle and glides below 15% | 0.2 units; 1 behind (0.4 to 20) | 0.8 units |
| Jet | 2 to 60, Shift 1.6× | Fast and wide: rolls very quickly but turns in about four and a half times the plane's radius, holds its bank, keeps 0.3 above the columns and bumps on rises over 0.2; the tail lamp brightens with the throttle and Shift lights the afterburner | 0.48 units; 4 behind (1.5 to 60) | 1.6 units |

Each craft has its own sound: the plane's propeller; for the jet the roar of a turbine heard from behind, a deep rumble and a broader roar that opens up with the throttle, with a faint whine at low power and more rumble on boost; and for the bird only the wind, pulsing with its wing beat. The jet draws the sharp cylinders 2.2 times farther and 0.8 radii ahead, which costs more GPU time than the plane; the bird 1.2 times and 0.3 radii.

Stack sats is a one-minute game for every craft. Enter in plane mode (or Stack sats in the Fly menu) starts it. Bitcoin coins appear in trails: a curving line of ten coins ahead of you at about your height, always above the columns, and a new stretch continues the line before you reach its end, so there is always a path to follow. Up to six bonus coins also sit on the tallest columns nearby. Each coin is worth the amount of the row it floats over: a coin over the 50 BTC coinbase row pays 50 BTC, one over the 546 sat row 546 sat, so steering a trail toward the back of the landscape, over the whale rows, pays most. Fly through a coin to stack it; its value pops up under the line at the top, which shows the time left, your stack and the coins collected. Following the trails, a minute brings about 130 coins with the plane or the jet and about 55 with the slower bird; a coin you leave behind vanishes. When the minute is up a card shows your stack, the coins and your best with that craft (a new best is saved in this browser). The cursor is free on that card while the craft flies on: Again (Enter) plays another minute from where you are, Land (Esc) returns to map mode. C cannot change the craft during a run; landing or the Fly button ends a run without a score.

On a touch screen, map mode follows the conventions of map apps. Every gesture keeps the ground under your fingers where it is:

| Gesture | Action |
|---|---|
| One finger | Pan; the ground stays under your finger |
| Pinch | Zoom around the point between your fingers |
| Twist | Rotate around the point between your fingers |
| Two fingers up or down | Tilt toward the horizon or toward a top view |
| Tap | Inspect the cell |
| Double-tap | Fly closer to that point; keep the second tap down and drag down or up to zoom in or out |
| Two-finger tap | Zoom out |

Pinch, twist and a two-finger drag combine in one movement, as in a map app. Moving both fingers up or down together, side by side, tilts instead. Over empty ground or the sky, gestures stay at the landscape's scale, so a pinch near the horizon cannot throw the camera thousands of units away. The page itself never zooms. Flight mode needs a keyboard to enter; on a touchscreen laptop, one finger then looks around and two fingers fly (spread to go forward, drag to slide or climb). The help panel lists the touch gestures first on touch-only devices, and the first visit shows a one-line hint.

Phones get their own layout below 700 px of width, or below 500 px of height in landscape. The HUD shrinks to the block, date and play state (tap it for the totals). The minimap, legend and the block and date field are hidden, and the timeline keeps the scrubber, transport, the speed menu and the buttons as icons, with 40 px touch targets; in portrait, Follow and Share sit at the scrubber's newest end and the other buttons below it. In portrait the inspector and the settings open as sheets from the bottom; in landscape they open at the right. When the inspector's sheet would cover the tapped cell, the view slides so the cell stays visible beside it. In portrait the first view looks along the block axis from beyond the tip, so the landscape fills the screen. Safe areas such as the iPhone home indicator are respected.

Places (P) flies to six landmarks of the unspent set, each a creation period and an amount that stands out in the data. Measured at block 972,052 with `landscape/tools/places-survey.mjs`:

| Place | Where | What the data shows |
|---|---|---|
| The first line | 50 BTC, blocks 0–209,999 (2009–2012, mostly 2009–2010) | 34,288 first-era block rewards still unspent, 1,714,418 BTC, 8.5% of all bitcoin |
| The July 2015 flood | 1,000 sat, blocks 364,544–365,119 (9–13 July 2015) | 1,481,998 outputs; its six cells are the tallest columns in the landscape (167,275 to 322,302 outputs each) |
| Round amounts | 1, 0.1 and 0.01 BTC | 10.6, 7.0 and 4.2 times as many outputs as the mean of the rows beside them |
| The dust ridge | 546, 330 and 294 sat, the dust limits of P2PKH, Taproot and P2WPKH outputs | 63,292,219 outputs, 38.3% of all unspent outputs; 89.3% of them made since 2023 (block 769,787) |
| Towers at the edge | 100 BTC and more | 24,000 outputs holding 58.0% of all bitcoin; 46.1% of that value created in the last 52,560 blocks |
| The newest block | the latest block | the opening view |

Halvings are not places. After the first era the block subsidy left almost no line: of the outputs created in each later era, 542 remain at 25 BTC, 95 at 12.5 BTC, 967 at 6.25 BTC and 2,013 at 3.125 BTC, against 34,288 at 50 BTC in the first. From 12.5 BTC on, the subsidy rows hold about as many outputs as the rows beside them. The other places come from how people used Bitcoin.

A place keeps the current block and flies the camera there. A place newer than the current block (the dust ridge before 2023, say) goes to the latest block first, and so does The newest block. The timeline accepts a block height or a UTC date.

A link without a block opens at the latest snapshot at least 1,008 blocks (about a week) before the last block, so Play has something to play: with snapshots about 440 blocks apart near the tip, that is 1,008 to about 1,450 blocks back, 17 to 24 seconds at 1×. The view loads straight from that snapshot without replay. Places → The newest block goes to the tip.

Owners (O, or the **Owners** button in the bar at the bottom) lights the outputs that pay an exchange's known addresses in that exchange's colour and dims every other cell and column: Binance in its logo yellow and OKX in cyan, colours no spend flash uses. The button appears only when owner data exists: locally with `serve.mjs --owners`, online once the release names it. Its menu has a checkbox per exchange with its colour and the outputs and BTC it holds at the current block, **Hide the rest** (`owners.only`), **Flatten the rest** (`owners.flat`), a **Dim the rest** slider (`owners.dim`, 20% by default) and a note on where the addresses come from. Nothing is downloaded until the view is first turned on.

The highlight is exact at every block. The replay worker follows each output from the block that created it to the block that spent it, so stepping or playing through history lights exactly the outputs those addresses held at that block. While exchanges are lit, only their spends flash, so the glow, the flash sprites and the flash sound show their activity alone. Because there are far fewer of them, each stands out more: the cell glow is three times as bright, the flash sprites are 2.5 times as large and last twice as long, and both keep full strength at the creation edge, where an exchange spends its own fresh change every block. Every lit spend gets a sprite, up to 400 a frame, so a drained hot wallet flashes in full. On the heightfield and distant columns, a cell holding at least one lit output takes the exchange's colour with a glow; a cell shared by several lit exchanges takes the colour of the one with the most outputs there. Exchanges holding under 1% of all the owner outputs share one row in the menu, **Other exchanges**, which lights them together in grey: in a shared cell their outputs count together, the legend and links name the group once (`own=other-exchanges`), and the hover card and the inspector still name each one. Near columns draw one layer per output, so they colour as many top layers as the cell has lit outputs, and the cap. **Hide the rest** goes further: the landscape then holds the lit exchanges' outputs alone, so every other output disappears and heights and columns count only theirs. **Flatten the rest** keeps the rest in view instead: heights and columns count only the lit exchanges' outputs, and every other cell keeps its colour, flat and dimmed, under their hills. The hover card and the inspector add a line for each lit exchange with its outputs and BTC in the cell, and the legend lists the lit exchanges. Links carry the selection as `own=binance,okx` and changed dim, hide and flatten settings. After the owner data's last block nothing is lit, and the menu says so.

Only exact addresses are followed, with no clustering. The owner data names 185 exchanges and 687,047 addresses from two kinds of source. Lists an exchange publishes itself (proof-of-reserves files, wallet pages and announcements) cover 685,484 addresses of 32 exchanges. Addresses others attribute to an exchange (WalletExplorer, chain.info, BitInfoCharts, DefiLlama and the openly licensed BitcoinTemporalGraph dataset on figshare) are reported rather than confirmed, and they are all the owner data has for the other 153; the menu gives each exchange's counts by kind. OKX's 275,806 addresses come almost entirely from its monthly proof-of-reserves lists from November 2022 to November 2026 (March to May 2024 are missing), and BitMEX's 350,830 from its 2021 reserve file. Binance's 147 are 85 from its own monthly lists (February 2023 to October 2026) and a November 2022 announcement, and 62 that only others attribute to it, among them its old hot wallet `1NDyJtNTjmwk5xPNhjgAMu4HDHigtobu1s`, first used in 2017. List rows naming a third-party custodian such as Ceffu are left out. An address counts across its whole history. Exchanges that publish only their reserve wallets leave out their customers' deposit addresses, and wallets known only by inference are missing, so the highlight is a lower bound. [landscape-owners.md](landscape-owners.md) covers the sources, the build, updating it with each site update and adding an exchange.

### Transactions

Paste a transaction id into the block field and press Enter, open a `#tx=<txid>` link, or press **Trace** beside an output in the inspector, which opens the transaction that created it. Playback pauses, the landscape goes to the transaction's block and the camera flies to it. A transaction is drawn as a short bridge in the air above its block, at the row of the value it moved: ribbons rise red from the cells of the coins it spent and turn white as they meet the bridge's past end, and ribbons leave its future end white, swing out beyond the leading edge and turn green as they land on the cells of the coins it made. Every ribbon joins the bridge along its line, curving over when its coins lie beneath it, and the bridge eases from the width of its widest input to that of its widest output, so the value flows through without a corner or a step. On a light ground (Paper) the white is dark ink. A transaction does not record which input paid which output, so it draws one ribbon per input cell and one per output cell, never every pair. Ribbons widen and brighten with the square root of their share of the BTC, older coins arc higher, coins in one cell share a ribbon, and past 300 ribbons on a side the largest half keep their own cell while the rest merge by coarser cells. Inputs whose creation block the lookup could not settle have no place on the ground: they come in together on one grey dashed line that arrives from the past and fades out at its open end, where a label gives their count (“86 inputs · age unknown”). Hovering the line lights their rows in the card, and the reverse. Nothing is drawn at a block before the transaction.

The transaction's card takes the inspector's panel. It gives the block, date, fee and how many outputs have been spent since, then every input and output, largest first. **← tx** opens the transaction that created an input and **tx →** the one that spent an output; the coin followed is marked, and up to eight transactions before stay as a dim trail. Pointing at a row lights its ribbon and pointing at a ribbon lights its row. A cell clicked under the ribbons opens over the card, and closing it brings the transaction back; Esc closes the cell, then the transaction. The Share dialog's **Transaction** choice copies a link that opens it, paused.

When a transaction opens, a bright pulse runs up its input ribbons, across the bridge and down its outputs; **Replay the flow** runs it again (with reduced motion set in the system, it runs only on request). At blocks after the transaction, the outputs spent by then are hollow. **Follow back** and **Follow forward** hop on by themselves along the largest input or the largest output, one transaction after another, each after its pulse, until the coin was newly mined or is unspent at the landscape's latest block, a lookup fails, or Stop, Esc or another transaction ends it.

When owner data is published, **Look for exchanges** matches the transaction's coins against the exchanges' known addresses of the Owners view: a coin counts when an owner record has its creation block, amount and spend block. The card names the exchange on each such row and lists the exchanges with a **Light** button that lights one in the Owners view, and the ribbons take the exchange's colour next to its coins. The first lookup loads the Owners data (about 77 MB, the files the Owners view uses); while the Owners view is lit, a transaction's coins are looked up as it opens. Owner data ends at its own block (974,481 now), and a coin spent after that block counts as unspent there, as in the files.

The lookups come from the landscape Worker (`/api/landscape/tx` and `/api/landscape/txid`), which runs the 2D explorer's code against this dataset's tip: two requests for the transaction and where its outputs went, the film's change log for the blocks that created its inputs, and up to 24 more lookups for inputs the change log cannot settle. They go to the maintainer's own Mempool when the Worker's `MEMPOOL_API` names it, with mempool.space for spenders and as the fallback ([Worker README](../cloudflare/utxo-landscape-worker/README.md#your-own-mempool)), otherwise to mempool.space. Answers are cached for 30 days per release. The local native explorer does not look transactions up, so a local run points to the online landscape instead. The design and its open phases are in [landscape-transactions-plan.md](landscape-transactions-plan.md).

## How it works

### Grid and measures

Level 0 cells cover 64 creation blocks and one film amount row, 15,229 × 2,072 cells for blocks 0–974,621. Each coarser level doubles the block width and doubles the rows per cell up to 16. Every level is cut into 256 × 256 tiles, 758 tiles in all:

| Level | Columns × rows | Tiles |
|---|---|---|
| 0 | 15,229 × 2,072 | 60 × 9 |
| 1 | 7,615 × 1,036 | 30 × 5 |
| 2 | 3,808 × 518 | 15 × 3 |
| 3 | 1,904 × 259 | 8 × 2 |
| 4 | 952 × 130 | 4 × 1 |
| 5 | 476 × 130 | 2 × 1 |
| 6 | 238 × 130 | 1 × 1 |

A cell stores four exact integers: the count and satoshi sum of outputs up to 5 BTC and of outputs above 5 BTC. Weighted density is `countSmall + satsLarge / 5 BTC`, the film's persistent density; count is both counts; value is the satoshi sum in BTC. Coarser levels show the mean per level-0 cell. Zero-value outputs are skipped, as the renderer does. The amount row of an output comes from the compiled C++ mapper through `rows.bin`, because the project's `-ffast-math` build moves one row boundary by 1 sat compared with strict IEEE arithmetic (779,521,282,186 sat sits in row 49).

### Dataset

| File | Contents |
|---|---|
| `manifest.json` | Grid, axis, source identity, snapshot schedule and build measurements; written last, so its presence means the build completed |
| `rows.bin`, `blocktimes.bin` | Smallest amount of each row; block timestamps from `BUVHIST1` |
| `blocktimes-delta.bin` | The same block timestamps as one varint per block of the difference from the previous one, about half the bytes; datasets built since November 2026 have it, `manifest.json` names it as `files.blocktimesDelta`, and the app reads it instead of `blocktimes.bin` |
| `chunks.json`, `chunks/` | 4,383 exact copies of the BLK2 records, block-aligned, up to 4 MiB each |
| `snapshots/` | 1,092 `BUVLSN1` snapshots of the exact state, after block 0, then every 16 MiB of change data, and at the tip |

A snapshot stores every level. A per-tile directory with CRC-32 checksums lets the browser fetch only the tiles it needs with HTTP range requests. Each snapshot describes the grid of blocks 0 through its own block, so a block's snapshot is byte-identical in every dataset that contains it; readers place its tiles by level and position in the larger dataset grid (`landscape/SPEC.md` §4). Snapshots written before October 9, 2026 record their dataset's block count and remain readable.

The Owners view reads a separate, much smaller owner dataset (`o<tip>-<date>/`): which outputs paid the listed addresses, when each was created and spent, and how many satoshis it held. Its format is in `landscape/SPEC.md` §4 and its build in [landscape-owners.md](landscape-owners.md).

### Exact replay in the browser

The worker keeps exact Float64 state for the resident tiles at every level and decodes BLK2 records exactly as `ChangesInBlock::decode` does. A seek picks the cheapest start: the current state, the nearest snapshot below with forward replay, or the nearest snapshot above with backward replay. Coarse tiles arrive first, so an exact overview appears before the detail. Tiles stream to the main thread as 258 × 258 cells with a one-cell border, followed by per-cell changes. Change chunks are cached (512 MB LRU, 128 MB on the low-end devices that start at Performance, read ahead in the playback direction), and a memory guard keeps tiles plus cache under 1.4 GB.

| Speed | Behaviour | Bitcoin time per second (10 minutes a block) |
|---|---|---|
| 0.5× | 30 blocks/s, exact | 5 hours, 18,000× real time |
| 1× | 60 blocks/s, exact | 10 hours, 36,000× real time |
| 2× | 120 blocks/s, exact | 20 hours, 72,000× real time |
| 5× | 300 blocks/s, exact; the HUD shows the achieved rate if the worker falls behind | about 2.1 days, 180,000× real time |
| Max | Back-to-back exact replay, shown as it comes; paced to the download when that is slower (online, near the tip) | the HUD's blocks/s × 10 minutes |
| Scrubbing | The snapshot at or below the handle while dragging, then an exact seek on release | — |

At 0.5× to 5× the worker runs a tenth of a second ahead and each block is shown when the playhead reaches it, so the count goes up at an even pace even when the worker answers a frame late; pausing shows the blocks it already has. The speed menu's tooltips give the same figures. The field under the scrubber shows the block and its UTC date to the minute; type a block or a date into it and press Enter to go there. Blocks have averaged about 9.6 minutes over the chain's history, so measured against the real calendar 1× is closer to 34,600× real time.

Activity heat adds the BTC each spend moves to its cell and decays with a half-life in blocks. Seeks and backward steps clear it, and pausing keeps it. Every spend makes its cell glow: at least a floor brightness (as every spent output flashes in the film), brighter for more BTC moved, and dimmer for coins created within the last four weeks, which are spent constantly. Spends also get flash sprites that keep a minimum on-screen size, so activity stays visible from far away.

### Rendering

Rendering uses three.js 0.186.0 `WebGPURenderer` with TSL node materials, vendored unmodified in `landscape/web/vendor/three/`. The terrain draws from a GPU tile atlas and always uses the deepest fully resident level, so there are no holes or overlaps. Heightfield patches are displaced in the vertex stage, with normals from neighbouring cells and bicubic derivatives when bicubic smoothing is on. Stepped cells, subdivision up to 4 and skirts are options. The Film palette path compares against a 255-entry boundary table generated from the compiled `DensityToImage`, because AppleClang fuses its `mK*x + mD` and about 400 boundary densities would otherwise land one index off.

The default rendering adapts to distance: columns near the camera, a smooth surface farther out with stepped whale rows, finer tiles where cells are large on screen, and more subdivision close by. Each step is visible as a change of style as the camera moves. Same at every distance (Performance > Every distance) draws everything one way instead: one surface, steps or smooth, every tile at one level (Uniform detail) and one subdivision. Tiles still load nearest first, so a far tile can show coarser for a moment, and when the tile budget cannot hold every visible tile at that level the farthest stay coarser; the Now readout says which.

The whale rows (10 BTC and up by default) are stepped even when the rest of the surface is smooth (Geometry → Stepped whale rows, on by default). Large amounts are sparse, so a whale cell is usually a lone tall value between empty neighbours. The smooth surface puts its vertices on cell centres, which turns such a cell into a pyramid that narrows to a point; at a distance its upper part is thinner than a pixel and breaks into a dotted hair. A stepped cell keeps its full width to the top. Far away, a whale cell narrower than 1.5 px on screen is widened, up to three times its width, so a distant spike stays a solid line; each boundary between two cells moves away from the taller one, so walls stay vertical and the surface stays closed. Colours stay exact per cell. Patches that hold whale rows are drawn by a stepped mesh, the others by the smooth meshes, and the one patch row across the band edge is drawn by both, each discarding fragments on the other side of the edge. Measured at 1920×1080 on High at block 700,000 (Apple M4 Max, Chrome), the band roughly triples the heightfield triangles when looking along the whale rows (1.7M to 5.8M) and raises them from 4.5M to 7.6M over the whole landscape; GPU time rose by 0.4 to 1.0 ms looking at the whale rows and by 0.3 ms in the overview. Stepping every row instead cost up to 15 ms more in the overview.

Each shadow cascade draws the scene again, so the stepped whale rows were the largest part of a frame that shows them: at block 840,000 in a middle view, 7.2M of Balanced's 12.9M visible triangles, drawn once more by each of its two cascades. Balanced and Performance therefore keep them out of the shadow maps (Geometry → Whale row shadows, on at High and above). They still receive shadows; only the shadows whale spikes throw on one another go, and those show mainly from behind the landscape. Measured in five looks from five cameras, turning them off changed at most 2.2% of the pixels from the front and up to 13% from behind (Whales), and took a third to a half of the triangles out of every view with whale rows in it. Since then the whale rows cast their shadows from the smooth surface under the stepped cells, drawn into the shadow maps only, at a quarter of the stepped cells' triangles. At High this took the test views at block 840,000 from 79.6M, 51.8M, 49.0M and 59.2M triangles a frame (cameras a, c, e and the middle camera of Device balance) to 56.0M, 45.6M, 25.6M and 34.1M. The shadows look the same from the front; from behind the landscape in Golden hour, a lone spike's long shadow narrows toward its tip and is a little lighter, which changed 1.3% of the pixels. Balanced keeps them off: on, its middle view would draw 23.4M triangles, over the 21M it is held to.

Terrain detail, the tile choice and the reach of the columns follow the pixels actually rendered: the drawing buffer's height, at most the CSS height times the device pixel ratio. Automatic scaling at half resolution therefore asks for less geometry (in that middle view, 29,000 columns instead of 139,000), and a scale above 1 adds none. Before November 2026 they followed the screen's full pixel count, so lowering the resolution saved pixels only, and a 3× phone at Performance asked for finer detail than a desktop window at High.

The view draws a frame only while something on screen can change: the camera, the size, a setting, the tile data and uploads, the block, the column counts or the owner colours (`render/idle.js`). After a change it draws 30 more frames, so shadows, uploads and the column counts read back from the GPU settle, and while idle one frame a second. Playback, a pending seek, plane mode, the game, live spend flashes, the performance overlay and the effects that animate by themselves (TRAA, grain, automatic exposure, motion blur, depth of field) draw every frame. A parked, paused view used to draw the same picture at the display rate: 123 identical frames every 2 s at 60 Hz, 2 now.

Automatic scaling holds GPU time to four fifths of the frame (13.3 ms at 60 fps): the rest is the page's own work and the compositor's. It lowers the resolution at once when a frame costs more, and raises it only after 3 s at one scale; a step up that has to be undone doubles that wait, up to 16 s. Until November 2026 it aimed GPU time at the whole frame and raised the scale after 0.75 s, so it settled where the GPU needed 14.5 to 17.2 ms and kept stepping up and down: during 1× playback in a 1920 × 1080 window at 2× at Balanced, 34 to 92 frames in 20 s took two refreshes or more, with up to 18 changes of resolution. Now 2 to 9 do, with 3 to 9 changes. Terrain detail follows the resolution, so one step up can cost far more than its pixels (11.5 ms at 0.9, 20 ms at 1 in one view). Without GPU timestamps (WebGL2, and browsers that do not expose them), automatic scaling sees only the frame interval, which a 60 Hz display caps at the target, so it could lower the resolution but never raise it again. It now tries one step up (×1.1, at least 0.05) after 8 s at a scale that holds the target; a step that holds is kept, and one that is too slow is undone and the wait doubles, up to 64 s. It also ignores the first 3 s, the 3 s after a pipeline rebuild, 1.5 s after the first data and 0.5 s after an idle stretch, when shader compiles and tile uploads say nothing about the steady frame rate. When the GPU device or the WebGL context is lost, the app stops drawing and asks for a reload.

Near the camera, every occupied level-0 cell is drawn as its own column (Geometry → Column cells, on by default with WebGPU). Each frame a compute pass scans the resident level-0 tiles inside a disc around the camera and appends the occupied cells to an instance list, and two indirect draws render it, so playback needs no CPU work. The disc reaches as far as cells stay at least Column detail pixels wide on screen (4 px on High). Beyond it, Card detail continues the columns as cards out to cells 2 px wide (2.6 px at Balanced, 1.3 px at Extreme, off at Performance): one rectangle per occupied cell, turned to face the camera, with a flat top, 4 triangles, standing only on level-0 tiles already loaded. A card is as wide as its column seen from the camera, plus 3%: cut to the cell's 64-block width, cards looked thinner than boxes when seen along the blocks, and two cards side by side only touched when seen straight along the amount rows, so the ground showed through the crack as a thin dark line down the screen. The columns are measured from the camera, so their circle is centred on the ground under it. From high up that point is off screen or at its bottom edge, and the cards ended below the middle of the view: from 55 units up, looking 45° down, they stopped 11 units short of the point looked at (High), and Balanced drew almost none. The cards are therefore measured from a point ahead of the camera on its line of sight, once the ground it looks at lies beyond three quarters of their reach. The point moves only as far as the finest tiles already reach (cells half of Pixels per cell wide, 1.5 px at High), so no tile is loaded for it, and plane mode keeps its own forward shift. In that view the cards now pass the middle of the screen by 19 units at High, for 27.2M triangles a frame against 23.8M, and Balanced draws 380,000 cards (13.9M against 11.1M). Looking almost straight down from 70 units, High goes from 3,000 cards to 798,000 and from 7.5M to 14.6M triangles. Low views, where the columns stand, do not change. The cards cast no shadows of their own. The smooth surface hidden under them is drawn into the shadow maps instead, as the landscape beyond the cards is, so shadows fall the same on both sides of their edge; the heightfield's shadow mask hides only under the columns proper. In one release on November 15, 2026 the cards cast their own shadows: a card turned to a low sun covers far more of a shadow map than the ground it stands on, and in a view from 55 units up at High (1600 × 900 at 2×) the frame's GPU time went from 11.4 ms without cards to 18.3 ms, past the 16.7 ms of a 60 Hz frame. With the surface casting, that view takes 12.3 ms. Before either, nothing under the cards cast, while the land beyond shaded itself: at dusk that showed as a bright circle around the camera, crossed by the shadow of the columns as the camera came down. The compute pass lists only cells whose column can show: inside the view, or, for columns that cast shadows, with the column swept away from the sun (to the ground, or twice the disc radius when the sun is low or below the horizon) reaching into it. At block 840,000 in a 1600 × 900 window at 2×, this keeps 54% to 83% of the cards; with a high sun (Daylight at High) it keeps 31% to 51% of the columns, and at dusk, when the sun is behind the camera and its level light can throw any column's shadow into view, all of them. Frames with and without it match to within a few hundred scattered pixels of 1.44 million, none at the screen edges. Only beyond them does the heightfield take over, and heightfield patches entirely under the columns or the cards are skipped. Without the cards, the smooth heightfield began where the columns ended and turned every lone cell into a narrow pyramid, so the end of the columns showed as a line across the landscape, about 20 units from the camera at Balanced and 30 at High. The cards move that change of style out to where cells are 2 px wide, 47 units at Balanced and 61 at High in the test views, where it no longer shows. Columns wider than 20 px use Cylinder sides (12 on High); smaller ones use a 4-sided prism that is still shaded round, because its outline cannot be seen at that size. By default (Cell shape Oval) a column is an oval cylinder that fills its cell, 64 blocks wide and one amount row deep, and its far prism fills the whole cell, so occupied neighbours touch and the ground shows only where a cell is empty. Round draws a cylinder as wide as the cell's 64 blocks, which covers 64% of the row's depth and leaves the ground showing between amount rows; its far prism has the circle's area. Box draws square prisms. Column gap trims a margin around every column and is 0 in every look. Column height follows the selected measure and height curve. Horizontal lines divide its sides into one layer per current UTXO: five UTXOs make five layers separated by four lines, while one UTXO has no internal line. The count includes both small and large outputs and stays the same when changing the height or colour measure. Lines fade when the layers are too thin to resolve (about 2–5 screen pixels), without replacing the real count with fewer layers. Playback and rewind update the layers as outputs are created and spent. Each column keeps its cell’s palette colour, shaded darker at the layer boundaries; its cap stays plain. Spend flashes light the cap and the top quarter of the side at full strength, dropping to 30% further down, so a busy area reads as lit cylinder tops instead of glowing walls.

The frame pipeline adds cascaded sun shadows (PCF or PCSS), hemisphere light, sky, stars, height fog, a sun-shadowed volumetric fog at half resolution, screen-space god rays, GTAO or SSAO, SSGI, SSR at half resolution, bloom, depth of field with autofocus, motion blur, six tone mappers, manual or automatic exposure (luminance histogram in a compute pass), a colour grade, a `.cube` 3D LUT, grain, chromatic aberration, vignette, and FXAA, SMAA, TRAA or 2×/4× supersampling. Ambient occlusion applies on the landscape and fades out within 10 units outside it: beyond the edge the ground is flat, and at grazing angles SSAO drew dark wedges and stripes into Earth's sea to the horizon. GTAO turns its sampling noise every frame for TRAA to average; without TRAA its result goes through the same separable depth-aware blur as SSAO, at half resolution. Only enabled passes are built. Numeric and colour settings update uniforms, and structural switches rebuild only the affected pass. The overlay reports GPU time from timestamp queries; Apple GPUs overlap pass intervals, so it shows their union.

## Looks, quality and measured performance

The settings combine two independent choices. A **look** sets the appearance: palette, light, sky, cell shape and the effects that define it. A **quality** tier sets the cost: resolution, anti-aliasing, shadow maps, effect samples and detail. A setting takes the look's value when the look names it, otherwise the quality tier's, otherwise the schema default, so choosing a look keeps the quality and choosing a quality keeps the look and the settings changed by hand. The app starts at Landscape and High (online, a first visit starts at Balanced quality; see Online).

The look with the film's colours was called Film until October 2026 and is now BitcoinTimelapse.com. Links, exports and saved settings that name Film still open it: `preset=Film` and a saved Film preset from before looks load it at High, and `look=Film` and saved looks built on Film open it at their own quality. Links and exports made now write the new name (`LOOK_ALIASES` in `landscape/web/settings.schema.js`). The Neon night look, live on October 13 and 14, 2026, was removed; links and saved settings that name it open Pulse, the other night look.

| Look | What it shows |
|---|---|
| Landscape | The default: film palette colours in the blue hour just after sunset, the afterglow on the walls that face it and the first stars out, with light haze, shadows, bloom and cylinder columns near the camera |
| BitcoinTimelapse.com | The film at bitcointimelapse.com, unlit: weighted density through the film palette (white-hot rows at 10 BTC and above), stepped cells instead of cylinders, black background and ground; no grid, lighting, shadows, fog, sky, tone mapping or post effects. Heat glow and flashes still appear during playback, like the film's activity flashes, and are zero right after a seek |
| Daylight | Midday: a high white sun in a pale blue sky, crisp shadows and the viridis palette with no glow, so the relief reads like a map |
| Golden hour | Sunset from the tip side: a low orange sun, long shadows, thick warm haze, light shafts toward the sun and the inferno palette |
| Earth | A summer morning over an atlas: the sun stands 38° up from the genesis side (Morning on the Time of day clock), mist pales the distance, and the water reaches the horizon (Ground to the horizon), where the haze blends it into the sky. Land runs from sand through brown earth to green (the Earth palette) on a smooth surface, with soft glow, stronger ambient occlusion in the creases and a light colour grade (saturation 1.1, contrast 1.05). Its colour scale runs from 1 to 25 instead of the film's 1 to 500, because at the tip half the land cells have a weighted density below 4 and a tenth above 17: the sparsest cells stay sand, brown sits near 5, and green starts near 10, which covers the busiest quarter of the land. The palette starts at sand, so a cell with a single output reads as land; whale rows stay green |
| Whales | Sunrise over the BTC held in each cell: height and colour show value instead of the number of outputs, with the rows of 10 BTC and above twice as tall, so the large holdings tower over the dust in the magma palette. The extra height eases in from 1 BTC, so the surface rises toward 10 BTC instead of meeting a cliff |
| Pulse | A dim grey landscape on a near-black background with the sky off, where spends flash amber and their glow fades over about 300 blocks; made to watch during playback |
| Outputs | Height and colour by the number of outputs in each cell, in the cividis palette, so dust rows and large holdings are compared by count alone |
| Money map | Height by the number of outputs, colour by the BTC they hold, in the Ember palette: ash grey at 1 BTC per cell and below, then violet, red and orange to pale yellow at 2,000 BTC and above. The colour scale starts at 1 BTC and most cells hold less, so the many small outputs stand as tall grey bars and the colour shows where the money is, mostly in the large-amount rows at the back |
| Linear | Height in proportion to weighted density instead of its logarithm: 100,000 stands 40 units tall, so 2,500 stands 1 and the weight of one 10,000 BTC output (2,000) stands 0.8. Nearly everything lies flat; the densest dust cells, about 148,000 outputs each from the 2023 inscriptions at the tip, rise as walls about 60 units high, and the largest holdings barely leave the floor. From a distance the coarser levels show the mean of their cells, so the walls stand lower there and grow as the camera comes close. Colours are the film palette's |
| Paper | A white page for figures: light grey to black by density (the grey palette reversed, with gamma 0.7 so sparse cells still show), soft shadows, red spend flashes, the grid and the now plane. The axis labels turn to dark ink on this or any other light Empty cells colour |

Outputs, Money map, Linear and Paper share one plain stage for reading the data: a high white sun over a flat background with no sky, haze or glow, square boxes near the camera and stepped cells beyond them, the grid, the now plane and subtle flashes.

| Quality | What it turns on |
|---|---|
| Performance | 75% resolution, FXAA, no shadows or ambient occlusion (a look that keeps shadows keeps them off the whale rows), light bloom, 64 resident tiles, coarser detail; 8-sided cylinders only where cells are 12 px wide or more, at most 250,000 |
| Balanced | Native resolution, SMAA, two 2048 shadow cascades that skip the whale rows, SSAO with 8 samples, bloom, 160 resident tiles; cylinders where cells are 6 px wide or more |
| High | Startup quality: SMAA, three 2048 shadow cascades, SSAO with 16 samples, bloom, fog, sky, stars, 225 resident tiles; 12-sided cylinders where cells are 4 px wide or more |
| Ultra | High plus three 4096 shadow cascades, volumetric light, god rays and bicubic smoothing |
| Extreme | Ultra plus a fourth cascade, 2× supersampling under SMAA, softer shadows, SSAO with 32 samples, SSR, 64 volumetric steps, subdivision 2, finer detail and up to 2 million cylinders; deliberately GPU-bound, for GPUs beyond an M4 Max |

Until October 19, 2026, every tier above Balanced looked worse than Balanced. High and Ultra used TRAA, which blends jittered frames: over spikes thinner than a pixel it softened the picture and kept changing it with the camera parked. Their GTAO relied on TRAA to average its noise, and Extreme, which skips TRAA for supersampling, showed that noise as dark blotches between the spikes and added motion blur. Online, automatic scaling (on since a first visit) then took Extreme down to half the pixels. Every tier now uses SMAA and SSAO like Balanced, with more AO samples at High, Ultra (16) and Extreme (32); Extreme has no motion blur; and choosing a quality turns automatic scaling off. TRAA, GTAO and motion blur remain in Advanced. The `quality-clarity` browser check measures this at the camera where it was reported (block 972,052, 1600 × 900). With the camera parked, the frame changed by a mean of 1.6 levels per frame at High and 1.7 at Ultra; it now stays the same at every tier. AO noise, the fine detail in what ambient occlusion changes, measured 0.82 at Balanced, 2.8 at High and Ultra and 4.67 at Extreme; GTAO through the depth-aware blur still measured 1.9 and 2.78, and SSAO measures 0.81, 0.80 and 0.77. Settings saved before this change take the new values where they still held their tier's old ones (`RETIRED_QUALITY_VALUES` in the schema); TRAA or GTAO chosen by hand since is kept.

A look may switch on an effect that defines it, and the look wins over the tier for that setting: Daylight, Golden hour, Earth and the four data looks keep their shadows at Performance, Golden hour keeps its light shafts, and BitcoinTimelapse.com keeps native resolution and no anti-aliasing at every tier. The quality tier sets everything a look leaves alone. In the measurements below, which predate looks, Film is today's BitcoinTimelapse.com look at High.

The table below predates the cylinders: it was measured on 2026-10-07 with the heightfield alone, which is what Column cells off gives today (Extreme already drew its columns). The cylinder measurements follow it. Measured in Chrome 154 on the 120 Hz LG 3840 × 2160 display (headed window, exact 3840 × 2160 viewport), full dataset at the tip, M4 Max with 40 GPU cores. Figures are fps (GPU ms) and GPU busy time from `landscape/tools/gpu-util.mjs`, the counter Activity Monitor's GPU history shows. The display caps frame rate at 120.

| Preset | Overview | Close view | GPU busy |
|---|---|---|---|
| Film | 118.9 (5.5) | 119.7 (8.8) | 75% / 97% |
| Performance¹ | 120 (3.7) | 119.5 (5.5) | 60–73% |
| Balanced¹ | 120 (4.9) | 118.7 (6.9) | 69–87% |
| High | 119.1 (8.4) | 92.6 (10.8) | 99% |
| Ultra | 86.2 (11.5) | 73.2 (13.5) | 99% |
| Extreme | 33.5 (29.9; frame 28.4 ms) | 16.2 (62.9) | 99% |

¹ From the earlier runs of the same session (the close view at 3840 × 2072 in fullscreen); the other rows come from the final run.

Ultra originally used four cascades and measured 59.2–65 fps in the close view. The fourth cascade cost 1.1 ms while shadow-map size and bicubic smoothing cost nothing measurable, so Ultra now uses three 4096 cascades. Extreme keeps the GPU 99% busy, with GPU time about equal to frame time.

Safari 27.0.1 in a 3840 × 2078 window on the same display (overview at the tip): High 60.1 fps (7.8 ms GPU), Ultra 60 fps (10.5 ms), Extreme 30.7 fps (32.5 ms). Safari limits animation frames to 60 Hz; Ultra's GPU time leaves room under that cap. GPU busy time reached 100% during Extreme.

### Cylinders

Measured on 2026-10-09 in headless Chrome 154 with WebGPU at 3840 × 2160 on the same M4 Max, at block 840,000, with two interleaved runs per cell (median of 40 samples each). Headless Chrome caps at 60 fps, so the table gives GPU ms; before this change, headless and headed runs agreed within 0.5 ms for Ultra's close view. Camera targets (x, z, distance, yaw, pitch) were overview 600, 104, 700, 36, −31; middle 820, 110, 30, 28, −30; close 835, 120, 8, 30, −32.

| Preset | Overview | Middle view | Close view | Cylinders in the close view |
|---|---|---|---|---|
| Performance | 3.6–3.9 | 6.0–7.2 | 5.8–6.1 | 41,000 |
| Balanced | 5.6–6.2 | 12.7–15.8 | 13.1–16.2 | 154,000 |
| High | 5.9–6.2 | 20.9–23.0 | 20.7–22.3 | 235,000 |
| Ultra | 7.2 | 24.5–28.7 | 24.6–26.6 | 235,000 |
| Extreme | 17.6–18.4 | 74.9–79.5 | 65.6–73.9 | 273,000 |

With Column cells off, High measured 9.6–9.7 ms close and 10.0–13.8 ms in the middle view, and Ultra 13.0 and 16.4 ms. Cylinders therefore take High from the display's frame rate to about 45 fps and Ultra to about 35–40 fps in close and middle views. The overview does not change, because its cells are narrower than Column detail and stay heightfield. Balanced, the online first-visit preset, stays within 60 fps at 4K. The cost follows the number of stacks more than their shape: in the same runs boxes took 17.4–24.1 ms against 20.8–26.9 ms for 12-sided cylinders, and Column detail 8 px (79,000–92,000 cylinders) took 18.8–21.4 ms. Shadows account for 3–5 ms. Extreme's overview no longer draws sub-pixel columns, so it runs at about 55 fps there; close up it stays deliberately GPU-bound at 13–15 fps, mostly SSR. These runs still painted thin coin lines on the cylinder sides; that shading was removed on 2026-10-10, and with and without it the High close view at 1600 × 900 measured 6.2–8.6 ms and 5.7–8.0 ms, within run-to-run noise.

To repeat the measurement, open `/dev/render_post-bench.html?terrain=real&block=966827&cam=overview&warm=4000&measure=6000` (or `cam=close`, or `presets=High,Ultra`) and run `node landscape/tools/gpu-util.mjs --interval 500 --duration 120` alongside. Results appear at the top right and in `window.__benchResult`.

**Far columns and the column cap.** Measured on 2026-10-13 in headless Chrome with WebGPU at 1440 × 900 at 2× scale on the M4 Max, at block 969,265 from 58 units above the landscape, with Column distance ×4 on High. The column cap was set to 1 million when cylinders were introduced, when the close views needed about 235,000; it only limits the reach since Column distance can ask for cells down to 1 px. Here the cells within reach need 1.17 million columns, so at the 1M cap the area shrinks to 99 of the 109 units asked for (95% of the cap is drawn). GPU time per frame, median of 12 samples: columns off 17.8 ms; Box 39.1–42.1 ms; Cross 39.5 ms (two crossed rectangles cover the same pixels twice); Card 30.9 ms; Flat 26.9 ms; Box without far shadows 35.4 ms; Card without far shadows 27.2 ms. With a 3M cap the full reach takes 1.17 million columns: Box 46.3 ms, Card without far shadows 30.0 ms. Card looks like Box from the side; from directly above it keeps a flat top, while Flat and Cross show no tops.

## Settings panel

G or the Settings button opens the panel. Its header shows the look and the quality, with the number of settings changed by hand. Quick settings follow for what people change most; Advanced, closed until opened, holds every setting.

| Quick setting | Choices | What it sets |
|---|---|---|
| Look | The eleven looks above and the looks saved in this browser | Every look and quality setting, from the look at the current quality; changes made by hand are cleared, with Undo |
| Quality | Performance, Balanced, High, Ultra, Extreme | The cost settings; the look and the settings changed by hand stay (Ultra and Extreme need WebGPU) |
| Now | Live readout | GPU time (or frame time) and frame rate, and the columns drawn against Column cap; it says when the cap cut the column area short and how much of the asked reach is left |
| Every distance | Adaptive, Same | Level of detail > Same at every distance. Adaptive draws columns near the camera, a surface farther out and finer detail close by. Same draws the whole landscape one way at one detail level: Columns and Boxes become flat-topped steps everywhere, Smooth stays smooth, and the stepped whale rows and the per-distance subdivision go away |
| Uniform detail | Slider, Coarse to Fine (64 to 1,024 blocks a cell) | Level of detail > Uniform level, 4 to 0. The finest level needs 758 tiles for the whole landscape, more than the limit of 400, so it fits only partial views; the default, 128 blocks by 2 rows, fits the whole landscape in 218 tiles |
| Resolution | Slider, 50% to 200% | Resolution > Resolution scale; GPU time grows with the pixel count |
| Column distance | Slider, Near to Far (×0.25 to ×4 of High) | Columns > Column detail, 16 to 1 px: how far from the camera cells stand as columns. The quality tier sets it too (Performance ×0.33, Balanced ×0.67, High ×1); needs Column cells |
| Column cap | Slider, 100k to 8M | Columns > Instance budget: the most columns drawn per frame (Performance 250k, High 1M, Extreme 2M). Past it the column area shrinks to fit, so a higher cap lets columns reach farther |
| Far columns | Box, Card, Flat, Cross | Columns > Far columns: how columns narrower than 20 px on screen are drawn (12, 4, 2 or 4 triangles each) |
| Far shadows | On, Off | Columns > Far column shadows |
| Terrain detail | Slider, Coarse to Fine (×0.38 to ×3 of High) | Level of detail > Pixels per cell, 8 to 1 px: how fine the surface beyond the columns is |
| Loaded tiles | Slider, 32 to 400 | Level of detail > Tile budget: tiles kept loaded, about 1.25 MiB of GPU memory on WebGPU (1 MiB on WebGL2) and 2 MiB in the worker each |
| Time of day | Slider, 6:30 to 21:00, with Sunrise, Morning, Day, Sunset, Dusk and Night as stops | A clock along one sun path: sun direction, height, intensity and colour, sky and ground light, ambient light, stars and fog colour blend between the stops. Morning (9:30) is a sun 38° up under a clear blue sky with pale haze; Dusk (18:15, the default) is the blue hour, with the sun just below the horizon; Night is moonlight, so the palette's own glow lights the landscape |
| Sky | On, Off | The sky dome; Off also hides the stars and shows the background colour |
| Haze | Slider, None, Light, Mist and Thick | Fog density 0 to 0.008 (Light 0.002, Mist 0.004), thinning with height |
| Shadows | On, Off | Sun shadows |
| Glow | Slider, Off to Strong | Bloom with its strength, threshold and radius |
| Height shows | Weighted density, Output count, BTC value | Amplification > Measure; colour follows it unless set otherwise |
| Colours | Film, Turbo, Viridis, Inferno, Magma, Plasma, Cividis, Earth, Grey | Colour > Palette; the custom gradient is edited in Advanced |
| Height scale | Linear, Logarithmic, Power | Amplification > Height curve. Visible under Data, immediately after Look. Linear preserves proportions above the minimum height; Logarithmic compresses large values; Power exposes its exponent. The active mapping and reference height are explained below the buttons |
| Reference value | Exact number | The selected measure value that reaches Height size; outputs, BTC or weighted density |
| Height size | 0–40 height units | Amplification > Height at reference (Advanced allows up to 200). Default 10 is a drawing height, not a multiplier |
| Minimum height | 0–5 height units | Added to every occupied cell. Use 0 with Linear and Big coins Normal for proportional heights |
| Log exposure / Power exponent | Exact number | Only the active curve’s parameter is shown |
| Big coins | Slider, Normal to Towering | Height multiplier 1 to 4 for the rows at or above the whale threshold (10 BTC), easing in from 1 BTC |
| Cell shape | Smooth, Columns, Boxes, Stepped | Column cells, their shape and stepped cells; Boxes also steps the landscape beyond the columns. Columns and Boxes need WebGPU |
| Flashes | Slider, Off to Strong | Heat gain and flash size of spends |
| Flash trail | Slider, Short to Long | Heat half-life from 10 to 300 blocks, applied when the slider is released (the replay worker recomputes heat) |
| Field of view | 15–110° | Camera > Field of view |
| Show | Grid, Labels, Legend, Minimap, HUD | The overlays. The × on the block panel, the legend, the overview or the cursor card hides that box until the page reloads, and leaves these settings unchanged; with the block panel closed, the cursor card moves up to the top left |

Data is the second section of Settings, directly below Look and Quality. The legend’s **Edit height scale** link opens these controls and focuses the active scale. The legend names Logarithmic as compressed or Linear as proportional, and shows the reference value mapped to drawing height rather than a misleading × multiplier. Changing the scale, reference, size, minimum or curve parameter is saved in this browser and included in share links. Colour uses its own logarithmic transfer, shown separately in the legend.

The Performance section gathers what sets the GPU's work, with a live readout of its cost; the quality tier sets all of them, and the sliders adjust from there. Settings that come in degrees are sliders: the named options sit under the slider as stops, a click jumps to one, and between stops the values blend (colours mix, numbers interpolate). A quick setting shows the option or slider position the current values match, or a dash when they were set by hand in Advanced. Every built-in look reads as one option in each of them; BitcoinTimelapse.com's time of day is the exception, because that look turns the sun off (choosing a time of day turns it back on). Quick settings and Advanced settings that have no effect with the current values are dimmed, and their tooltip says why: the bloom settings with Bloom off, Shadows and the sun direction with BitcoinTimelapse.com (it has no sun), Flash trail with Flashes off, the cylinder settings with Column cells off. The conditions are `NEEDS` in `landscape/web/settings.schema.js`; a condition on a setting that itself has no effect counts as unmet, and the tooltip names the root cause.

**Saving looks.** Save… beside the look stores the current settings under a name in this browser's local storage (`utxo-landscape-presets-v1`; up to 50 looks, names up to 40 characters, built-in names excluded). A saved look records its built-in look, its quality and the settings that differ from them; personal preferences such as camera feel and overlays stay out. It appears under Saved in the look list. Choosing it restores its values and quality, saving again under the same name updates it, and Delete removes it while keeping the values on screen; each offers Undo. A copied link carries the built-in look and the changed settings, so it opens the same view in any browser, at that browser's quality. An exported JSON file names the saved look; where it is not saved, the import shows its values on its built-in look and says so.

Advanced holds every setting in seven groups, with search, JSON export and import, the list of changed settings with per-setting revert, per-group reset, a gradient editor and `.cube` LUT loading. Reset returns everything to the look and quality, and Copy link copies a link to the view. While searching, the quick settings step aside so the matches sit at the top.

### Settings audit

The opt-in `settings-audit` browser check (`--audit`, about 25 minutes) starts at Extreme quality on the Landscape look with every effect on, sets each of the 129 look and quality settings to its minimum, default and maximum (every option of a list), and compares a 48 × 27 average of the frame at three cameras: the overview, a close view near the tip and a low view toward the horizon. It then breaks each setting's first condition and checks that the setting stops changing the frame. On 2026-10-15 (dataset tip 970,658), 112 settings changed the frame by at least 0.5 (mean RGB difference out of 255) at one camera or more, and with its condition broken, no setting changed it by 0.5 or more. The largest, 0.42, was Flash floor with heat gain 0; the shader multiplies the floor by heat gain, so that difference comes from the replayed blocks.

Five of the six settings added since the first run change the frame: Ground to the horizon (23.5 in the overview), Same at every distance (14.6) and its Uniform level (35.2), Stepped whale rows (1.1) and Far columns (0.58); Far column shadows is in the last table. Shadows with its cascades, map size and softness, the stars and their density, Column radius and Flash threshold, all under 0.5 on 2026-10-13, now pass: the first run measured them with the earlier default, a high sun, and the low view now shows the blue-hour sky with its first stars.

The first run, on 2026-10-13, found three problems, fixed in the same change:

| Problem | What happened | Fix |
|---|---|---|
| Depth of field with SSGI | The page froze for good, also online | SSGI stays off while depth of field is on, and the panel says so; the cause is still open |
| Zero G-buffer outputs of the now plane and the flash sprites | At Performance and Film (now BitcoinTimelapse.com), which have no G-buffer, the now plane's shader failed to compile, so Now plane did nothing and the console filled with errors, also online. At Extreme with motion blur off, and with 2× supersampling and SSR, every frame came out black | They write zero only to the attachments the scene pass has, each with its own constant (`render/gbuffer.js`); the `render-layouts` check covers these layouts |
| Wrong conditions | The sun's direction, colour and shadows still give specular highlights at albedo 0; floor reflection darkens the floor without SSR; the shadow filter also sets the volumetric light's shadow map; volumetric light changes the frame at fog density 0 | Conditions corrected |

The 2026-10-15 run, and views taken afterwards to explain its results, found two more, both fixed:

| Problem | What happened | Fix |
|---|---|---|
| God rays did nothing | Facing a sun 6° above the horizon, turning god rays on changed the frame by 0.56 at intensity 4, and on Golden hour, which turns them on for its light shafts, by 0.14. The sky glow they blur took its view ray from the post pass's own full-screen camera, so the ray never met the sun | The glow uses the scene camera's matrices, like the ambient occlusion bounds, and is scaled for them: at intensity 1 a sun in view gets a warm halo and shafts past the landscape's silhouette. The `god-rays` check turns them on facing a low sun on Golden hour and needs a change of 5 or more |
| Hard rim around a low sun | Looking toward a low sun at Ultra or Extreme (Golden hour), the volumetric glow around the sun bloomed as a bright ellipse with a sharp rim. The spotlight cone that lights the volumetric pass was not the cause: widening it or softening its penumbra changed nothing. Bloom's high-pass lets a pixel through in full once its luminance is 0.01 above the threshold, so the broad glow crossed it along one contour | Bloom fades in over a band half the threshold wide (`render/post.js`); the overview, close and map views of every look with bloom keep the same mean colour |

Seventeen settings changed the frame by less than 0.5 in all three views. Apart from god rays, fixed since, none is broken; each needs a view or a moment the audit does not show:

| Settings | When they show |
|---|---|
| Now plane (0.28) | Seen face-on. The overview stands almost in line with the plane at the replay block and sees it edge-on, and from the close view it stands behind the columns at the tip. From the empty side of the replay block it changes the frame by 0.9 at its default 0.15, and by 3.4 to 6.7 at full opacity at every quality and on BitcoinTimelapse.com |
| Creation-edge glow and Edge width (0.42, 0.47) | Beside the newest cells: the default 1,008 blocks are a strip about one unit wide at the replay block; seen from beside it, glow 0 → 10 changes the frame by 26 |
| White-hot whale rows (0.02) | Where the rows of 10 BTC and above are in view: the far side of the default view, or from behind |
| Cylinder sides, cell shape, instance budget (0–0.47) | Close to the columns: sides apply only to columns wide on screen, the budget only when more columns are wanted than it allows |
| Far column shadows (0.06) | Hardly: with a midday sun (Daylight at High) it changes the low view by 0.54; Off mainly saves the columns' shadow cost |
| Smoothing, subdivision and skirts (0.23–0.4) | In the heightfield beyond the columns, close up |
| Volumetric steps (0.11) and SSR steps (0.29) | Barely: the volumetric pass is blurred to hide its dither, so more steps change little (0.23 facing the sun), and SSR steps refine reflections that cover a small part of these views (SSR itself changes the close view by 2.2) |
| SSGI intensity (0) | Not visibly: SSGI's indirect light is too faint at any intensity, and what SSGI adds is its ambient occlusion |
| God rays and their intensity (0) | With the sun in or near the view; 0 in this run because of the bug above |
| Anti-aliasing (0.38) | On edges; at Extreme, supersampling already smooths them |

The full results are in `settings-audit.json` in the `--shots` directory.

## Settings reference

The tables below are generated from `landscape/web/settings.schema.js` by `node landscape/tools/settings-reference.mjs`: 152 settings in eight groups. The default is the Landscape look at High quality; the fourth column lists the looks and quality tiers whose value differs from it. Personal preferences such as camera feel and overlays are never changed by looks or quality. "Has an effect with" names the conditions under which a setting changes the image; otherwise the panel dims it.

### Colour

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Palette <br><code>color.palette</code> | film, turbo, viridis, inferno, magma, plasma, cividis, earth, ember, grey, custom | film | Daylight viridis; Golden hour inferno; Earth earth; Whales magma; Pulse grey; Outputs cividis; Money map ember; Paper grey | Colour map. Film is the film palette (site/assets/palettes.json base, with the white-hot variant on whale rows). Earth runs from sand through brown earth to green. Ember runs from ash grey through violet and red to pale yellow, so the bottom of the scale stays neutral. |
| Custom gradient <br><code>color.gradient</code> | ≤ 16 stops | 5 stops | — | Stops {t 0..1, colour} used when Palette is Custom gradient: 2 to 16 stops, sorted by t, interpolated in sRGB like the panel preview. Has an effect with Palette Custom gradient. |
| Reverse palette <br><code>color.reverse</code> | bool | off | Paper on | Flip the palette end to end (applies to the white-hot variant too). |
| Colour measure <br><code>color.measure</code> | height, density, count, value | height | BitcoinTimelapse.com density; Money map value | rebuilds worker. Value that drives colour. Same as height follows Amplification > Measure. Values are per L0 cell (coarser levels show the mean). |
| Log offset <br><code>color.offset</code> | 0.0001–10,000 (log) | 30 | Earth 1; Whales 2; Money map 1 | t = (ln(v + o) - ln(1 + o)) / (ln(U + o) - ln(1 + o)), clamped to 0..1. Larger o compresses the low end. Film: 30. |
| Upper limit <br><code>color.upper</code> | 1.01–10,000,000 (log) | 500 | Earth 25; Whales 20,000; Pulse 5,000; Money map 2,000 | Colour value U that reaches the top of the palette. Film: 500. |
| Transfer gamma <br><code>color.gamma</code> | 0.2–5 (log) | 1 | Pulse 1.6; Paper 0.7 | Exponent applied to t before the palette lookup; below 1 brightens low values. Film: 1. |
| White-hot whale rows <br><code>color.whiteHot</code> | bool | on | Earth off; Outputs off; Money map off; Paper off | Use the white-hot palette variant on rows at or above the whale threshold, as the film does. |
| Whale threshold (BTC) <br><code>color.whiteHotBTC</code> | 1e-8–100,000 (log) BTC | 10 | — | Rows whose amounts are at least this many BTC count as whale rows (white-hot palette, the whale height multiplier and Stepped whale rows). Film: 10 BTC. Has an effect with White-hot whale rows on or Whale multiplier not 1 or Stepped whale rows on. |
| Background <br><code>color.background</code> | color | #05070c | BitcoinTimelapse.com #000000; Daylight #c9d8ee; Golden hour #2a1a1a; Earth #7eabef; Pulse #060a14; Outputs #1e2126; Money map #1e2126; Linear #1e2126; Paper #f4f3ee | Clear colour behind the landscape; the sky gradient covers it when Sky is on. Film: black. Has an effect with Sky off. |
| Empty cells <br><code>color.ground</code> | color | #0c0f15 | BitcoinTimelapse.com #000000; Daylight #3b3f48; Golden hour #1a1210; Earth #1d5a98; Pulse #000000; Outputs #15171b; Money map #15171b; Linear #15171b; Paper #ffffff | Colour of cells with no outputs (v <= 0). Film: black. |
| Fog <br><code>color.fog</code> | color | #1a2034 | Daylight #bed3ee; Golden hour #4a2a2a; Earth #c8d6e8; Whales #5a3f3a; Pulse #05070d; Outputs #bed3ee; Money map #bed3ee; Linear #bed3ee; Paper #bed3ee | Fog and volumetric scattering colour. Has an effect with Fog density above 0 or Sky on. |
| Heat colour <br><code>color.heat</code> | color | #ffe9c4 | BitcoinTimelapse.com #ffffff; Pulse #ffd27a; Paper #d8322a | Colour of spend flashes: the glow on cells whose outputs were just spent, and the flash sprites. Has an effect with Heat gain above 0 or Flash size above 0. |
| Heat gain <br><code>color.heatGain</code> | 0–20 | 2.5 | Pulse 6; Outputs 1; Money map 1; Linear 1; Paper 1 | Overall brightness of spend flashes on the terrain; 0 hides them. Above 1 they glow through bloom. |
| Hue shift <br><code>color.hueShift</code> | -180–180 deg | 0 | — | Rotates every hue by this many degrees. |
| Saturation <br><code>color.saturation</code> | 0–2 | 1 | Earth 1.1 | 0 = greyscale, 1 = unchanged, 2 = double. |
| Contrast <br><code>color.contrast</code> | 0–2 | 1 | Earth 1.05 | Contrast around mid grey; 1 = unchanged. |
| Temperature <br><code>color.temperature</code> | -1–1 | 0 | Golden hour 0.25 | White balance: -1 cool (blue) to +1 warm (amber). |
| Tint <br><code>color.tint</code> | -1–1 | 0 | — | White balance: -1 green to +1 magenta. |
| Lift <br><code>color.lift</code> | -0.5–0.5 | 0 | — | Shadow offset, tinted by Lift colour: out = (in * gain * gainColour + lift * liftColour * (1 - in)) ^ (1 / gamma). |
| Lift colour <br><code>color.liftColor</code> | color | #ffffff | — | Tint of the lift (white = neutral). Has an effect with Lift not 0. |
| Gamma <br><code>color.gradeGamma</code> | 0.2–5 (log) | 1 | — | Midtone gamma of the grade; 1 = unchanged. |
| Gain <br><code>color.gain</code> | 0–4 | 1 | — | Highlight multiplier, tinted by Gain colour; 1 = unchanged. |
| Gain colour <br><code>color.gainColor</code> | color | #ffffff | — | Tint of the gain (white = neutral). |
| Tone mapping <br><code>color.toneMapping</code> | none, linear, reinhard, aces, agx, neutral | agx | BitcoinTimelapse.com none; Daylight neutral; Earth neutral; Outputs neutral; Money map neutral; Linear neutral; Paper neutral | rebuilds post. HDR to display mapping. Film: none. |
| Exposure mode <br><code>color.exposureMode</code> | manual, auto | manual | — | rebuilds post. Auto measures a luminance histogram with a compute pass (WebGPU only). |
| Exposure <br><code>color.exposure</code> | 0.01–16 (log) x | 1 | Paper 0.8 | Linear exposure multiplier; in auto mode it is the compensation applied on top. Film: 1. |
| Auto minimum <br><code>color.autoExposureMin</code> | 0.01–16 (log) x | 0.25 | — | WebGPU only. Lowest exposure multiplier auto exposure may choose. Has an effect with Exposure mode Auto (histogram). |
| Auto maximum <br><code>color.autoExposureMax</code> | 0.01–16 (log) x | 4 | — | WebGPU only. Highest exposure multiplier auto exposure may choose. Has an effect with Exposure mode Auto (histogram). |
| Auto speed <br><code>color.autoExposureSpeed</code> | 0.1–10 (log) /s | 1.5 | — | WebGPU only. Adaptation rate per second. Has an effect with Exposure mode Auto (histogram). |
| 3D LUT (.cube) <br><code>color.lut</code> | file | — | — | personal preference, rebuilds post. A .cube 3D LUT applied after the grade. Value {name, text}: kept in memory and in JSON exports, never in the URL. |
| LUT intensity <br><code>color.lutIntensity</code> | 0–1 | 1 | BitcoinTimelapse.com 0 | Mix between the graded image (0) and the LUT result (1). Has an effect with a 3D LUT (.cube) loaded. |
| Display P3 output <br><code>color.p3</code> | bool | off | — | rebuilds post. Wide-gamut Display P3 canvas where the browser supports it. Film: off (sRGB). |

### Amplification

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Measure <br><code>amp.measure</code> | density, count, value | density | Whales value; Outputs count; Money map count | rebuilds worker. Height value per L0 cell: weighted density = outputs up to 5 BTC + (BTC above 5 BTC outputs) / 5; count = outputs; value = BTC. Coarser levels show the mean per L0 cell. |
| Height curve <br><code>amp.curve</code> | log, power, linear | log | Linear linear | log: ln(1 + e v) / ln(1 + e R); power: (v / R) ^ exponent; linear: v / R (e = exposure, R = reference). |
| Power exponent <br><code>amp.exponent</code> | 0.05–4 (log) | 0.5 | — | Exponent of the power curve. Has an effect with Height curve Power. |
| Log exposure <br><code>amp.exposure</code> | 0.0001–10,000 (log) | 1 | Whales 0.5 | Value normalisation e of the log curve; higher lifts small values. The power and linear curves ignore it. Has an effect with Height curve Logarithmic. |
| Reference value <br><code>amp.reference</code> | 0.001–10,000,000 (log) | 500 | Whales 50,000; Linear 100,000 | Data value that reaches Height at reference, before the minimum height and whale boost. The selected Measure determines whether it counts outputs, BTC or weighted density. |
| Height at reference <br><code>amp.exaggeration</code> | 0–200 world units | 10 | Whales 16; Linear 40 | Drawing height at the Reference value, before the minimum height and whale boost. Default 10 height units; this is a height, not a multiplier. The quick control is Height size. |
| Floor height <br><code>amp.floor</code> | 0–5 world units | 0.05 | Linear 0.1 | Minimum height added to every occupied cell so sparse cells stay visible; empty cells stay at 0. |
| Whale multiplier <br><code>amp.whale</code> | 0–10 x | 1 | Whales 2 | Height multiplier for rows at or above Colour > Whale threshold. It eases in over the decade of amounts below the threshold (from 1 BTC at the default 10 BTC), so the taller rows rise gradually instead of starting at a cliff. |
| Heat half-life (blocks) <br><code>amp.heatHalfLife</code> | 0.5–100,000 (log) blocks | 30 | Pulse 300 | rebuilds worker. A spend flash fades to half every this many blocks (30 blocks = 0.5 s at 1x, about 5 hours of chain time). Has an effect with Heat gain above 0 or Flash size above 0. |
| Flash floor <br><code>amp.heatFloor</code> | 0–1 | 0.35 | Pulse 0.5 | Brightness every spend reaches at its block, whatever its amount (as every spent output flashes in the film); 0 makes brightness depend only on the BTC moved. Has an effect with Heat gain above 0. |
| Full flash at (BTC) <br><code>amp.heatReference</code> | 0.001–100,000 (log) BTC | 100 | — | BTC moved from one cell (summed with its recent spends) that reaches full flash brightness; smaller spends scale down logarithmically to the floor. Has an effect with Heat gain above 0 or Flash size above 0. |
| Edge flash strength <br><code>amp.heatEdge</code> | 0–1 | 0.15 | — | Brightness of flashes for coins created within the edge flash window of the current block, ramping to full beyond it. Young coins are spent constantly; the film also keeps those flashes small. 1 treats them like old coins. Has an effect with Heat gain above 0 or Flash size above 0. |
| Edge flash window (blocks) <br><code>amp.heatEdgeBlocks</code> | 1–100,000 (log) blocks | 4,032 | — | Coins created within this many blocks of the current block count as creation-edge spends for Edge flash strength (4,032 blocks = about four weeks, close to the film's creation-edge flash zone). Has an effect with Heat gain above 0 or Flash size above 0. |
| Flash size <br><code>amp.flashSize</code> | 0–10 | 1 | Pulse 2; Outputs 0.5; Money map 0.5; Linear 0.5; Paper 0.5 | Size of the flash sprites over spent cells: at least 3 px on screen, growing to 16 px at the full-flash amount, smaller for coins spent near the creation edge. 0 hides them. |
| Flash threshold (BTC) <br><code>amp.flashThreshold</code> | 1e-8–100,000 (log) BTC | 0.0001 | — | Smallest BTC moved from one cell within one block that spawns a flash sprite; the default skips dust. Up to 400 new sprites per frame, old coins and larger amounts first. Has an effect with Flash size above 0. |
| Creation-edge glow <br><code>amp.edgeGlow</code> | 0–10 | 0.25 | BitcoinTimelapse.com 0; Pulse 0 | Emissive boost on outputs created in the most recent blocks, fading over Edge width; 0 = off. At 1 the newest cells glow at twice their colour and bloom spreads a bright haze around the creation edge. |
| Edge width (blocks) <br><code>amp.edgeBlocks</code> | 1–100,000 (log) blocks | 1,008 | — | Width of the creation-edge glow, counted back from the current block (1,008 blocks = about one week). Has an effect with Creation-edge glow above 0. |
| Now plane <br><code>amp.nowPlane</code> | 0–1 | 0.15 | BitcoinTimelapse.com 0; Daylight 0.1; Earth 0.1; Pulse 0.25; Outputs 0.2; Money map 0.2; Linear 0.2; Paper 0.2 | Opacity of the translucent vertical plane at the current block; 0 = off. |

### Geometry

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Smoothing <br><code>geo.smoothing</code> | none, bilinear, bicubic | bilinear | BitcoinTimelapse.com none; Ultra bicubic; Extreme bicubic | rebuilds material. Height interpolation between cell centres. Changes the surface only when Subdivision is 2 or 4 (at 1x every vertex sits on a cell centre); Stepped cells ignore it. Has an effect with Stepped cells off and Subdivision not 1x. |
| Stepped cells <br><code>geo.stepped</code> | bool | off | BitcoinTimelapse.com on; Outputs on; Money map on; Linear on; Paper on | rebuilds material. Flat-topped cells with vertical walls; each cell shows exactly one palette colour. Ignores Smoothing and Subdivision. Applies to the heightfield, which draws the landscape beyond the cylinders of Column cells (and everywhere on WebGL2). About four times the triangles of the smooth surface. |
| Stepped whale rows <br><code>geo.steppedWhales</code> | bool | on | — | rebuilds material. Draws the whale rows (amounts at or above the whale threshold, 10 BTC by default) as stepped cells while the rest of the surface stays smooth. Large amounts are sparse, and the smooth surface turns a lone tall cell into a pyramid that narrows to a point, so whale spikes break into dotted hairs from a distance; a stepped cell keeps its width to the top, and far away it is widened to at least 1.5 px. Costs about four times the triangles on those rows. Has an effect with Stepped cells off and Same at every distance off. |
| Whale row shadows <br><code>geo.whaleShadows</code> | bool | on | Performance off; Balanced off | The whale rows cast sun shadows, from the smooth surface under their stepped cells: a quarter of the stepped cells' triangles, and a lone spike throws a shadow that narrows toward its tip. Off, they still receive shadows but the shadow maps skip them; only the shadows whale spikes throw on one another go, and those show mainly from behind the landscape. Balanced and Performance turn it off. Has an effect with Stepped whale rows on and Stepped cells off and Shadows on and Same at every distance off. |
| Subdivision <br><code>geo.subdivision</code> | 1, 2, 4 | 1 | Extreme 2 | rebuilds terrain. Heightfield vertices per cell edge (more = smoother bicubic surfaces, more triangles). Has an effect with Stepped cells off. |
| Skirts <br><code>geo.skirts</code> | bool | on | — | rebuilds terrain. Vertical skirts hide cracks between tiles of different levels. |
| Ground to the horizon <br><code>geo.groundHorizon</code> | bool | off | Earth on | Extends the ground under empty cells (Empty cells colour) to the horizon, where the haze blends it into the sky. Off, it ends 20 units past the landscape. The extension shows no data: hovering and picking still stop at the landscape. |
| Wireframe <br><code>geo.wireframe</code> | bool | off | — | personal preference, rebuilds material. Draw the terrain as wireframe (diagnostic). |
| Column cells <br><code>geo.columns</code> | bool | on | BitcoinTimelapse.com off; Earth off | WebGPU only, rebuilds terrain. Near the view, every occupied level-0 cell (64 blocks x 1 amount row) is its own column, by default an oval cylinder that fills its cell (Cell shape); the heightfield continues beyond Column radius. Each column has one layer per UTXO; separating lines fade when too small to see. Needs WebGPU compute; WebGL2 draws the heightfield only. |
| Cell shape <br><code>geo.columnShape</code> | cylinder, oval, box | oval | Outputs box; Money map box; Linear box; Paper box | WebGPU only, rebuilds material. Shape of each column. Oval: a cylinder stretched to fill its cell, so neighbouring columns touch; far columns fill the whole cell. Round: a round cylinder as wide as the cell (64 blocks) and only 64% of the row deep, so the ground shows between amount rows. Box: a square prism like Stepped cells. Has an effect with Column cells on and Same at every distance off. |
| Cylinder sides <br><code>geo.cylinderSides</code> | 6, 8, 12, 16, 24, 32 | 12 | Performance 8 | WebGPU only, rebuilds material. Sides of each cylinder: rounder outlines up close, at 3 triangles per side per column. Has an effect with Column cells on and Cell shape not Box and Same at every distance off. |
| Column radius <br><code>geo.columnRadius</code> | 16–8,192 (log) L0 cells | 4,096 | — | WebGPU only. Upper limit on how far columns reach from the camera, in level-0 cell widths (64 blocks each). Column detail and the instance budget set the reach first. Has an effect with Column cells on and Same at every distance off. |
| Column detail <br><code>geo.columnPixels</code> | 1–32 (log) px | 4 | Performance 12; Balanced 6 | WebGPU only. Columns are drawn where a cell is at least this many pixels wide on screen, measured from the camera to the ground, so they follow the camera; smaller cells are drawn by the heightfield. Lower = columns reach farther and cost more (quick setting Column distance). Has an effect with Column cells on and Same at every distance off. |
| Card detail <br><code>geo.cardPixels</code> | 0–8 px | 2 | Performance 0; Balanced 2.6; Extreme 1.3 | WebGPU only. Beyond the columns, every occupied cell at least this many pixels wide on screen is drawn as a card: one rectangle turned to face the camera, 4 triangles. Without them the smooth heightfield takes over where the columns end and turns lone cells into narrow pyramids, which shows as a line across the landscape. Cards stand only on finest-level tiles already loaded, so they add no tile loads. 0 = off. Has an effect with Column cells on and Same at every distance off. |
| Instance budget <br><code>geo.instanceBudget</code> | 10,000–8,000,000 (log) | 1,000,000 | Performance 250,000; Extreme 2,000,000 | WebGPU only, rebuilds terrain. Maximum columns drawn per frame (up to 8,000,000; quick setting Column cap). When the cells within Column distance need more, the column area shrinks to fit. On an Apple M4 Max at 2880x1800, each 100,000 far columns cost about 1.2 to 1.8 ms of GPU time with the Box far style and shadows. Has an effect with Column cells on and Same at every distance off. |
| Column gap <br><code>geo.columnGap</code> | 0–0.9 | 0 | — | WebGPU only. Fraction of each cell footprint left empty around its column. At 0 neighbouring columns touch and the ground shows only where a cell is empty. Has an effect with Column cells on and Same at every distance off. |
| Column width <br><code>geo.columnWidth</code> | 1–4 x | 1 | — | WebGPU only. Widens every column about its cell centre, up to four times the cell, so sparse columns (an exchange's outputs with Hide the rest) stay visible from farther away. Above 1 neighbouring columns overlap; hovering and the inspector still use the cell. Has an effect with Column cells on and Same at every distance off. |
| Far columns <br><code>geo.farColumns</code> | prism, card, flat, cross | prism | — | WebGPU only, rebuilds material. How columns narrower than 20 px on screen are drawn (most columns, far from the camera). Box: a 4-sided box shaded round, 12 triangles. Card: one rectangle that turns to face the camera, as wide as the column seen from there, with a flat top, 4 triangles. Flat card: the rectangle alone, 2 triangles; seen from straight above it thins to nothing. Cross: two crossed rectangles that stay put, 4 triangles. The rectangles are shaded as if round. Has an effect with Column cells on and Same at every distance off. |
| Far column shadows <br><code>geo.farShadows</code> | bool | on | — | Far columns (narrower than 20 px on screen) cast sun shadows. Off saves most of the shadow cost of the columns; the near columns and the landscape beyond the columns keep their shadows. Has an effect with Column cells on and Shadows on and Same at every distance off. |
| LOD bias <br><code>geo.lodBias</code> | -3–3 | 0 | — | +1 asks for one level finer detail, -1 one level coarser (refinement threshold = pixels per cell x 2^-bias). Has an effect with Same at every distance off. |
| Pixels per cell <br><code>geo.pixelsPerCell</code> | 0.5–32 (log) px | 3 | Performance 6; Balanced 4; Extreme 2 | Refine a tile while its cells cover more than this many screen pixels; lower = finer, more tiles. Has an effect with Same at every distance off. |
| Tile budget <br><code>geo.tileBudget</code> | 32–400 | 225 | Performance 64; Balanced 160; Extreme 320 | rebuilds terrain. Maximum resident tiles in the worker and the GPU atlas (each costs about 1.25 MiB of GPU memory on WebGPU (1 MiB on WebGL2) and 2 MiB in the worker). |
| Same at every distance <br><code>geo.uniform</code> | bool | off | — | rebuilds terrain. Draws the whole landscape one way, so nothing changes as the camera moves: no columns near the camera, no stepped whale rows, one subdivision, and every tile at Uniform level. With Cell shape Columns or Boxes every cell is a flat-topped step; with Smooth the surface is smooth everywhere. Far cells can be narrower than a pixel and shimmer, and more tiles must load: if the tile budget is too small, the farthest tiles stay coarser. |
| Uniform level <br><code>geo.uniformLevel</code> | 0–4 | 1 | — | Detail level of every tile with Same at every distance on. 0: a cell per 64 blocks and amount row, the finest; the whole landscape takes 758 tiles, more than the tile budget allows, so it fits only a partial view. 1: 128 blocks by 2 rows; the whole landscape takes 218 tiles and fits High. 2: 256 by 4 (68 tiles). 3: 512 by 8. 4: 1,024 by 16. Has an effect with Same at every distance on. |

### Lighting

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Sun azimuth <br><code>light.sunAzimuth</code> | 0–360 deg | 98 | Daylight 200; Golden hour 110; Earth 241; Whales 290; Pulse 225; Outputs 200; Money map 200; Linear 200; Paper 200 | Direction the sunlight comes from, clockwise seen from above: 0 = from -z (large-amount rows), 90 = from +x (tip), 180 = from +z (default camera side), 270 = from -x (genesis). Has an effect with Sun intensity above 0 or Sky on or Volumetric light on or God rays on. |
| Sun elevation <br><code>light.sunElevation</code> | -5–90 deg | -1.5 | Daylight 62; Golden hour 6; Earth 38; Whales 9; Pulse -3; Outputs 62; Money map 62; Linear 62; Paper 62 | Height of the sun above the horizon; below 0 only its afterglow lights the walls that face it. Has an effect with Sun intensity above 0 or Sky on or Volumetric light on or God rays on. |
| Sun intensity <br><code>light.sunIntensity</code> | 0–20 | 5 | BitcoinTimelapse.com 0; Daylight 4; Golden hour 6; Earth 4.3; Whales 4.5; Pulse 0.8; Outputs 4; Money map 4; Linear 4; Paper 4 | Directional light intensity. Film: 0. |
| Sun colour <br><code>light.sunColor</code> | color | #ffa58c | Daylight #ffffff; Golden hour #ff9a4a; Earth #fff1dc; Whales #ffc78a; Pulse #a8bcff; Outputs #ffffff; Money map #ffffff; Linear #ffffff; Paper #ffffff | Colour of the directional light. Has an effect with Sun intensity above 0 or Sky on or Volumetric light on or God rays on. |
| Sky light <br><code>light.skyColor</code> | color | #9aaef0 | Daylight #7eabef; Golden hour #ffb27a; Earth #6f9fe8; Whales #f6d6b8; Pulse #1b2747; Outputs #7eabef; Money map #7eabef; Linear #7eabef; Paper #7eabef | Hemisphere light colour from above. Has an effect with Sky on or Ambient intensity above 0. |
| Ground light <br><code>light.groundColor</code> | color | #2a2430 | Daylight #6b6e72; Golden hour #3a2a2e; Earth #5b5a52; Whales #3a2e28; Pulse #08090d; Outputs #6b6e72; Money map #6b6e72; Linear #6b6e72; Paper #6b6e72 | Hemisphere light colour from below. Has an effect with Sky on or Ambient intensity above 0. |
| Ambient intensity <br><code>light.ambient</code> | 0–5 | 1.6 | BitcoinTimelapse.com 0; Daylight 1.1; Golden hour 0.35; Earth 0.9; Whales 0.5; Pulse 0.5; Outputs 1.1; Money map 1.1; Linear 1.1; Paper 1.1 | Hemisphere (sky and ground) light intensity. Film: 0. Has an effect with Albedo above 0. |
| Rim light <br><code>light.rim</code> | 0–5 | 0.35 | BitcoinTimelapse.com 0; Daylight 0; Earth 0; Outputs 0; Money map 0; Linear 0; Paper 0 | Fresnel rim light that outlines peaks against the background. Film: 0. |
| Rim colour <br><code>light.rimColor</code> | color | #8fb8ff | Pulse #b8c0cc | Colour of the rim light. Has an effect with Rim light above 0. |
| Emissive strength <br><code>light.emissive</code> | 0–10 | 0.4 | BitcoinTimelapse.com 1; Daylight 0.15; Golden hour 0.25; Earth 0.1; Pulse 0.25; Outputs 0.3; Money map 0.3; Linear 0.3; Paper 0.3 | Self-illumination by the palette colour. Emissive 1 with albedo 0 shows the unlit palette colour (Film). |
| Albedo <br><code>light.albedo</code> | 0–1 | 0.85 | BitcoinTimelapse.com 0; Daylight 0.95; Golden hour 0.9; Earth 0.95; Pulse 0.5; Outputs 0.9; Money map 0.9; Linear 0.9; Paper 0.9 | Diffuse reflectance as a fraction of the palette colour. Film: 0. |
| Roughness <br><code>light.roughness</code> | 0–1 | 0.65 | Daylight 0.8; Earth 0.9; Paper 0.9 | Surface roughness of the terrain material. |
| Metalness <br><code>light.metalness</code> | 0–1 | 0.05 | — | Metalness of the terrain material. |
| Floor reflection <br><code>light.floorReflection</code> | 0–1 | 0 | — | Makes the ground (empty cells) a mirror through screen-space reflections (Effects > SSR); without SSR it only turns the ground dark and glossy. 0 = off. |
| Shadows <br><code>light.shadows</code> | bool | on | BitcoinTimelapse.com off; Performance off | rebuilds shadows. Sun shadows through cascaded shadow maps. Film: off. Has an effect with Sun intensity above 0. |
| Cascades <br><code>light.cascades</code> | 1–4 | 3 | Performance 2; Balanced 2; Extreme 4 | rebuilds shadows. Cascaded shadow map splits. Has an effect with Shadows on. |
| Shadow map size <br><code>light.shadowMapSize</code> | 1024, 2048, 4096 | 2048 | Performance 1024; Ultra 4096; Extreme 4096 | rebuilds shadows. Resolution of each cascade. Has an effect with Shadows on. |
| Shadow filter <br><code>light.shadowFilter</code> | basic, pcf, vsm, pcss | pcf | — | rebuilds shadows. Shadow filtering. PCSS softens shadows with distance from the occluder (custom filter node; measured about +10 ms per frame at 4K on the M4 Max). Has an effect with Shadows on or Volumetric light on. |
| Softness <br><code>light.shadowSoftness</code> | 0–10 | 1 | Daylight 0.6; Golden hour 1.2; Earth 0.8; Paper 1.5; Extreme 1.5 | Filter radius (shadow.radius); light size for PCSS. Has an effect with Shadows on. |
| Bias <br><code>light.shadowBias</code> | -0.01–0.01 | -0.0005 | — | Depth bias against shadow acne. Has an effect with Shadows on. |
| Fog density <br><code>light.fogDensity</code> | 0–0.05 (log) | 0.002 | BitcoinTimelapse.com 0; Golden hour 0.008; Earth 0.004; Pulse 0; Outputs 0; Money map 0; Linear 0; Paper 0 | Fog density per world unit; 0 = no fog. Film: 0. |
| Fog height falloff <br><code>light.fogHeightFalloff</code> | 0–1 (log) | 0.05 | Golden hour 0.02 | Fog thins with height: density * exp(-falloff * y). 0 = uniform fog. Has an effect with Fog density above 0. |
| Volumetric light <br><code>light.volumetric</code> | bool | off | Ultra on; Extreme on | rebuilds post. Ray-marched height-fog volume lit by the sun with its own shadow map, so peaks cast shafts through the haze; rendered at half resolution and smoothed. Density follows Fog density and Fog height falloff. Has an effect with Sun intensity above 0. |
| Volumetric steps <br><code>light.volumetricSteps</code> | 8–256 (log) | 32 | Extreme 64 | Ray-march steps of the half-resolution volumetric pass. Has an effect with Volumetric light on. |
| Volumetric intensity <br><code>light.volumetricIntensity</code> | 0–4 | 1 | — | Scales the scattered light. Has an effect with Volumetric light on. |
| God rays <br><code>light.godRays</code> | bool | off | Golden hour on; Ultra on; Extreme on | rebuilds post. Screen-space light shafts: a half-resolution radial blur of the sky around the sun position on screen, visible when the sun is near or in view. Needs no shadows; shadowed shafts through the haze come from Volumetric light. Has an effect with Sun intensity above 0. |
| God ray intensity <br><code>light.godRaysIntensity</code> | 0–4 | 1 | Golden hour 1.2 | Strength of the light shafts. Has an effect with God rays on. |
| Sky <br><code>light.sky</code> | bool | on | BitcoinTimelapse.com off; Pulse off; Outputs off; Money map off; Linear off; Paper off | Sky gradient dome, which covers the background colour. Film: off. |
| Stars <br><code>light.stars</code> | bool | on | BitcoinTimelapse.com off; Daylight off; Golden hour off; Earth off; Whales off; Pulse off; Outputs off; Money map off; Linear off; Paper off | Star field. Film: off. |
| Star density <br><code>light.starDensity</code> | 0–1 | 0.5 | — | Fraction of the star field shown. Has an effect with Stars on. |

### Effects

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Ambient occlusion <br><code>fx.ao</code> | off, ssao, gtao | ssao | BitcoinTimelapse.com off; Performance off | rebuilds post. Screen-space ambient occlusion. SSAO is blurred and steady. GTAO is more detailed but noisier: TRAA averages its noise, and without TRAA a light blur leaves dark blotches between the spikes. Film: off. |
| AO radius <br><code>fx.aoRadius</code> | 0.05–10 (log) world units | 1 | — | Occlusion sampling radius. Has an effect with Ambient occlusion not Off or SSGI on. |
| AO intensity <br><code>fx.aoIntensity</code> | 0–4 | 1 | Earth 1.5 | Darkening strength. Has an effect with Ambient occlusion not Off. |
| AO samples <br><code>fx.aoSamples</code> | 4–64 | 16 | Performance 8; Balanced 8; Extreme 32 | rebuilds post. Samples per pixel. Has an effect with Ambient occlusion not Off and SSGI off. |
| SSGI <br><code>fx.ssgi</code> | bool | off | — | WebGPU only, rebuilds post. Screen-space global illumination: indirect light and colour bleeding between peaks. Off while Depth of field is on: the two together froze the page. Has an effect with Depth of field off. |
| SSGI steps <br><code>fx.ssgiSamples</code> | 4–32 | 8 | — | WebGPU only. SSGINode stepCount; slices = ceil(steps / 8); samples per pixel = slices * steps * 2. Has an effect with SSGI on. |
| SSGI intensity <br><code>fx.ssgiIntensity</code> | 0–4 | 1 | — | WebGPU only. Strength of the indirect light. Has an effect with SSGI on. |
| SSR <br><code>fx.ssr</code> | bool | off | Extreme on | rebuilds post. Screen-space reflections. |
| SSR intensity <br><code>fx.ssrIntensity</code> | 0–2 | 1 | — | Reflection strength. Has an effect with SSR on. |
| SSR steps <br><code>fx.ssrSteps</code> | 8–64 | 32 | — | Ray-march steps (SSRNode quality = steps / 64). Has an effect with SSR on. |
| Bloom <br><code>fx.bloom</code> | bool | on | BitcoinTimelapse.com off; Daylight off; Outputs off; Money map off; Linear off; Paper off | rebuilds post. Glow around bright pixels. Film: off. |
| Threshold <br><code>fx.bloomThreshold</code> | 0–4 | 0.85 | Golden hour 0.95; Earth 0.95 | Luminance above which pixels bloom. Has an effect with Bloom on. |
| Strength <br><code>fx.bloomStrength</code> | 0–3 | 0.6 | Golden hour 0.35; Earth 0.35 | Bloom intensity. Has an effect with Bloom on. |
| Radius <br><code>fx.bloomRadius</code> | 0–1 | 0.4 | Golden hour 0.3; Earth 0.3 | Bloom spread (0..1). Has an effect with Bloom on. |
| Mip levels <br><code>fx.bloomMips</code> | 1–5 | 5 | Performance 4 | rebuilds post. Narrows the glow by dropping the widest mips. It does not reduce GPU cost: the stock BloomNode always runs 5 passes. Has an effect with Bloom on. |
| Depth of field <br><code>fx.dof</code> | bool | off | — | rebuilds post. Blur outside the focal plane. Turns SSGI off while it is on (the two together froze the page). |
| Auto focus <br><code>fx.dofAutoFocus</code> | bool | on | — | Focus on the terrain at screen centre (the crosshair). Has an effect with Depth of field on. |
| Focus distance <br><code>fx.dofFocus</code> | 0.5–2,000 (log) world units | 100 | — | Focus distance when auto focus is off. Has an effect with Depth of field on and Auto focus off. |
| Aperture <br><code>fx.dofAperture</code> | 0.1–10 (log) | 1 | — | Bigger = shallower focus. Has an effect with Depth of field on. |
| Max blur <br><code>fx.dofMaxBlur</code> | 0–20 | 4 | — | Largest bokeh size. Has an effect with Depth of field on. |
| Motion blur <br><code>fx.motionBlur</code> | bool | off | — | rebuilds post. Velocity-based blur while the camera or terrain moves. |
| Amount <br><code>fx.motionBlurAmount</code> | 0–2 | 0.5 | — | Velocity scale; 1 = one frame of motion. Has an effect with Motion blur on. |
| Film grain <br><code>fx.grain</code> | 0–1 | 0 | — | Grain intensity; 0 = off. |
| Chromatic aberration <br><code>fx.chromatic</code> | 0–2 | 0 | — | Colour fringing towards the edges; 0 = off. |
| Vignette <br><code>fx.vignette</code> | 0–1 | 0 | Golden hour 0.25 | Darkening towards the corners; 0 = off. |

### Camera

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Field of view <br><code>camera.fov</code> | 15–110 deg | 50 | — | personal preference. Vertical field of view. |
| Flight speed <br><code>camera.flySpeed</code> | 0.05–50 (log) x | 1 | — | personal preference. Flight speed multiplier; speed also scales with height above the terrain and the wheel changes it in flight. |
| Mouse sensitivity <br><code>camera.sensitivity</code> | 0.1–5 (log) x | 1 | — | personal preference. Mouse look and orbit sensitivity. |
| Invert Y <br><code>camera.invertY</code> | bool | off | — | personal preference. Invert vertical mouse look in flight mode. In plane mode, pushing up (mouse or stick up, the up arrow) raises the nose; this switches to pulling back, as in flight sims. |
| Damping <br><code>camera.damping</code> | 0–0.95 | 0.2 | — | personal preference. Smoothing of camera motion: 0 = immediate, higher = smoother. |
| Terrain collision <br><code>camera.collision</code> | bool | on | — | personal preference. Keep the camera above the terrain surface. |

### Display

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Resolution scale <br><code>display.scale</code> | 0.25–2 x | 1 | Performance 0.75 | Render resolution as a multiple of devicePixelRatio (2 = 7680x4320 on a 3840x2160 canvas). |
| Auto scale <br><code>display.autoScale</code> | bool | off | — | personal preference. Adjust the scale between minimum and maximum to hold the target frame rate. A personal preference that looks and links leave alone; choosing a quality in the panel turns it off, so the tier renders at its own resolution. |
| Target fps <br><code>display.targetFps</code> | 24–240 fps | 60 | — | personal preference. Frame rate auto scale aims for. Has an effect with Auto scale on. |
| Auto minimum <br><code>display.scaleMin</code> | 0.25–2 x | 0.5 | — | personal preference. Lowest scale auto scale may choose. Has an effect with Auto scale on. |
| Auto maximum <br><code>display.scaleMax</code> | 0.25–2 x | 2 | — | personal preference. Highest scale auto scale may choose. Has an effect with Auto scale on. |
| Anti-aliasing <br><code>display.aa</code> | none, fxaa, smaa, traa | smaa | BitcoinTimelapse.com none; Performance fxaa | rebuilds post. Post-process anti-aliasing. TRAA blends jittered frames: smoother edges in motion, but it softens the thin spikes and makes them shimmer even with the camera still. Film: none. |
| Supersampling <br><code>display.ssaa</code> | 1, 2, 4 | 1 | Extreme 2 | rebuilds post. Supersamples the scene pass only, at sqrt(N) times the resolution per axis (4 = 2x2), resolved by an exact box downsample. Effects run at output resolution; TRAA is skipped while supersampling is on. |
| Performance overlay <br><code>display.overlay</code> | bool | off | — | personal preference. fps, CPU and GPU ms per pass, triangles, instances, tiles and worker rate. |
| Axis labels <br><code>display.labels</code> | bool | on | — | personal preference. Block and date labels along the near edge with the replay block marked, and an amount scale beside the tip that moves with it (and at genesis when in view). Labels under a panel are hidden. |
| Grid <br><code>display.grid</code> | bool | on | BitcoinTimelapse.com off; Pulse off | Reference grid lines on the ground. Film: off, because grid lines draw over palette colours. |
| Legend <br><code>display.legend</code> | bool | on | — | personal preference. Colour and height legend. |
| Minimap <br><code>display.minimap</code> | bool | on | — | personal preference. Overview map with the camera footprint. |
| HUD <br><code>display.hud</code> | bool | on | — | personal preference. Block, date and playback readout. |

### Owners

| Setting | Range / options | Default (Landscape, High) | Looks and quality that change it | Notes |
|---|---|---|---|---|
| Dim the rest <br><code>owners.dim</code> | 0–1 | 0.2 | — | personal preference. While owners are lit, brightness of every cell and column layer no lit owner holds: 0 is black, 1 leaves them unchanged. Only the lit owners’ spends flash. |
| Hide the rest <br><code>owners.only</code> | bool | off | — | personal preference. While owners are lit, show their outputs alone: every other output disappears, and heights, columns and flashes count only the lit owners. |
| Flatten the rest <br><code>owners.flat</code> | bool | off | — | personal preference. While owners are lit, heights and columns count only their outputs: every other cell keeps its colour and lies flat, dimmed by Dim the rest. Has no effect while Hide the rest is on. |

## Measurements

All figures were measured on 2026-10-07 on this Mac (M4 Max, 40-core GPU, 64 GB, macOS 27.0.1) with the dataset on the PCIe SSD `/Volumes/4T Data`.

### Dataset build and verification

The full build ran 403.1 s and replayed 7,150,703,243 changes. It wrote 1,092 snapshots (57,007,340,987 bytes; the plan estimated about 40 GB) and 4,383 chunks (18,312,486,354 bytes, the whole BLK), 70 GiB on disk, with a peak resident size of 14.7 GB. That time is pessimistic: the build used the original memory-mapped reads while the machine was swapping about 11 GB. The current uncached `pread` path rebuilt blocks 0–330,000 byte-identically 5.3 times faster; a clean full build was not re-timed. At the tip, block 966,827 (2026-09-13 13:44:20 UTC), the set holds 165,425,175 outputs and 20,083,808.54 BTC.

`landscape_verify` passed in 319.9 s:

| Check | Result |
|---|---|
| Chunks | 4,383 of 4,383 equal the source bytes and their SHA-256 |
| Block times | 966,828 blocks match the history file and the BLK headers |
| Forward replay | 1,092 of 1,092 snapshots equal a fresh replay, 0 mismatching cells |
| Backward replay | 20 of 20 random snapshot pairs (16,805 blocks undone) |
| History index | 3,658,064,209 records reproduce every level-0 cell at blocks 210,000, 630,000 and 966,827 |
| Renderer checkpoint | 61,166,407 entries at block 965,399; 0 cells off by more than 1e-6 (largest difference 3.64e-12) |

The data-free `landscape_state` case passes 445 assertions, and the focused palette, epoch-transition and checkpoint cases still pass 3 cases and 1,965 assertions. Independently, the JavaScript replay matched the C++ snapshots with zero mismatches on every snapshot pair of both development datasets and on 60 pairs spread across the full dataset (29,521 tile checks, 144,396 blocks forward and backward).

### Replay

Headless Chrome 154 on the full dataset:

| Measure | Result |
|---|---|
| Random seeks, default view (66–74 tiles) | median 157 ms, 95th percentile 267 ms; first coarse frame 66 ms |
| Random seeks, 225 / 400 resident tiles | 95th percentile 537 ms / 624 ms |
| 1× in seven eras (50,000 to 960,000) | exactly 60 blocks/s, never behind |
| 600 blocks/s target from 420,000 to 960,000 (the 10× speed of that build) | 598–599 blocks/s, exact |
| Max (chained exact replay) | 1,154 blocks/s at 630,000, 886 at 840,000, 868 at 960,000 |
| Worker memory | 714 MB (74 tiles), 853 MB (225), 878 MB (400) |

In the app, 1× playback from block 314,000 advanced 602 blocks in 10.03 s without a snapshot shortcut. The totals and 20 sampled cells at the end equalled a fresh seek to the same block. The browser checks in `landscape/tests/shell-browser-checks.mjs` pass 43 of 43 against the full dataset and the native explorer. Among them, the inspector's replay matches the explorer's history index: at block 840,000, for example, one cell holds 3,156 outputs and 7.89260638 BTC in both.

### Device balance

Measured on 2026-11-12 in headless Chrome with WebGPU on this Mac, Landscape look, dataset `d974621-20261104` at block 840,000, middle camera (x 820, z 110, distance 30, yaw 28°, pitch −30°). Triangles count every pass of a frame, shadow cascades included. The `device-balance`, `device-balance-phone` and `idle` browser checks repeat these figures. They are counts, not frame rates: no phone or weaker laptop was available, and this Mac's GPU time hardly changes at these sizes.

| Window | Setting | Triangles per frame | Columns | Tiles wanted | Before |
|---|---|---|---|---|---|
| 1440 × 900 at 2× | High | 63.5M | 261,000 | 74 | unchanged |
| 1440 × 900 at 2× | Balanced | 20.0M | 139,000 | 68 | 38.6M triangles |
| 1440 × 900 at 2× | Balanced at scale 0.5 | 9.6M | 28,900 | 42 | 38.6M triangles, 139,000 columns, 68 tiles |
| 1440 × 900 at 2× | Balanced at scale 2 | 20.0M | 139,000 | 68 | 38.6M triangles |
| 390 × 844 at 3× (phone emulation) | first visit: Performance, scale at most 0.65, buffer 1,645 px high | 2.9M | 20,300 | 30 | 4.3M triangles, 64,700 columns, 33 tiles, buffer 1,899 px high |

On the phone the tile atlas now reserves 81 MiB (64 tiles) instead of 122 MiB (96 tiles); the seven views of the browser checks (overview, middle, close, close to the whale rows, behind, low and straight down) wanted 5 to 30 tiles, against 12 to 43 before. Parked and paused, the view draws 2 frames in 2 s (123 before), at least 60 while the camera turns and every frame during 1× playback. Compressed locally with Brotli level 4 and Zstandard level 3, `chunks/04450.bin` shrinks from 4.17 MB to 2.71–2.75 MB; the Worker README's Verify step checks that Cloudflare serves chunks compressed. `blocktimes-delta.bin` would be 1.86 MB for the 974,622 blocks of the current dataset, against 3.90 MB for `blocktimes.bin`; a dataset built from blocks 0–60,000 with this build has 115,735 bytes against 240,004, and `landscape_verify` checks every time against `blocktimes.bin`.

### Column horizon

Measured on 2026-11-15 in headless Chrome with WebGPU on this Mac, Landscape look, at block 840,000 in a 1600 × 900 window at 2×. Cameras a (x 700, z 150, yaw 60°, pitch −8°), c (500, 120, 110°, −10°) and e (840, 110, 28°, −30°) stand 3, 5 and 12 units above the 95th percentile of the terrain within 40 units ahead; the middle camera is the one of Device balance. Triangles count every pass, shadow cascades included. The `column-horizon` browser check repeats the a, c and e figures.

| Quality | Reach: columns, then cards | a | c | e | middle | Before (a, c, e, middle) |
|---|---|---|---|---|---|---|
| Balanced | 20, then 47 units | 27.1M | 25.5M | 14.9M | 19.5M | 26.8M, 25.2M, 15.4M, 20.8M |
| High | 30, then 61 units | 58.0M | 47.7M | 27.6M | 36.2M | 81.1M, 53.4M, 55.3M, 65.2M |
| Extreme | 30, then 95 units | 115.8M | 96.7M | 38.8M | 53.6M | 174.5M, 115.7M, 98.5M |

The cards alone, which replace the heightfield under them, kept the totals within 0.2M of before at Balanced and lowered them by up to 3M at High. Listing only the cells that can show then took 17% to 46% of the cards out and, at dusk, few columns: the low sun behind cameras a and c can throw any column's shadow into view. The smooth whale shadows made the large drop at High and above. The surface under the cards, drawn once more into each shadow cascade, then added 0.4M to 2.1M at Balanced and High. These are counts, not frame rates: no phone or weaker laptop was available, and Safari and Firefox were not tried.

## Limitations

- Every block has the same width, so early eras look sparse next to the film. Horizontal detail stops at 64-block cells, although the HUD, stepping and playback are exact per block.
- Cylinders show each cell's exact colour near the camera; beyond them, the smooth heightfield blends colours between cells. Exact per-cell colours everywhere need stepped cells, which BitcoinTimelapse.com and the four data looks use. Cylinder height follows the height curve, not a count of outputs.
- Cylinders cost GPU time in close and middle views (see Cylinders under Looks, quality and measured performance). Column detail 8 px, or Column cells off, trades detail back for frame rate.
- Heat starts empty after a seek, and tiles that load during playback start without heat history.
- Instanced columns, SSGI and automatic exposure need WebGPU. On WebGL2, at most 24 tiles upload per frame, so distant tiles can lag during playback.
- God rays work in screen space and appear only when the sun is near the view; the volumetric option gives shadowed light shafts from any angle. Fewer bloom mips narrow the glow without saving GPU time. PCSS estimates blocker distance approximately.
- SSGI stays off while depth of field is on: the two together froze the page for good (WebGPU, Chrome 155, M4 Max, 2026-10-13, also online). The cause is not known yet. SSGI's indirect light is also too faint to see; its visible effect is its ambient occlusion (see Settings audit).
- Flight-mode and plane-mode pointer lock were checked only through the drag fallback (headless Chrome refuses the lock), and the gamepad mapping only with simulated gamepads. Firefox was not tested; Brave passed the browser checks online. Touch gestures were checked with real multi-touch input in Chrome's phone emulation (390 × 844), not yet on a physical phone or in iOS Safari.
- The spend sound was checked in headless and visible Chrome through the ticks it schedules and a recording of its output (about −19 LUFS on busy recent blocks, as loud as the sounds it replaced, and 5.5 dB quieter in 2011, peaks under −6.8 dBFS, nothing below 300 Hz, and on recent blocks about half the energy between 1 and 3 kHz and most of the rest between 3 and 8 kHz; the clicks are synthesized on the audio thread, about 1% of one core at 4,000 a second, so the page spends about 0.15 ms a frame on sound and keeps its frame rate). Safari and Firefox were not tested.
- Locally, the inspector's history section and transaction lookups come from the public site through `serve.mjs`, so they describe its data (history through the film's latest block) and count against its limits. With `?explorer=` naming a native explorer, the cell API shares `/api/pixel`'s rate limit (15 requests/s, burst 40) and transactions are not looked up: the app links to the online landscape. Online, the Worker answers it with 8 requests/s and a burst of 20 per visitor and Worker instance.
- Online, a seek takes about 1–2 s and 5× or Max playback follows the connection's download speed (see Online). Each tip is a new dataset; the automatic update publishes one twice a week. `scripts/landscape_r2_publish.py` stores each chunk and snapshot once in R2, shared by every dataset, and uploads and stores only the new ones, about 60 MB of snapshots a day. The 971,587 dataset was the first built with self-describing snapshots, so it uploaded all of them once more (58 GB); later datasets copy them: the 972,052 dataset uploaded 195 MB, the 972,848 dataset 295 MB, the 974,310 dataset 407 MB and the 974,481 dataset 100 MB. The 974,621 dataset, the first to share them, uploaded and stored 96 MB.
- Unchanged and worth a follow-up: `/api/pixel` and `/api/ranges` share one mutable inverter across request threads, so simultaneous requests for blocks in different epochs could compute wrong column ranges. The new cell endpoint does not use it.

## Files

| Path | Role |
|---|---|
| [`src/cpp/app/Landscape.h`](../src/cpp/app/Landscape.h), [`Landscape.cpp`](../src/cpp/app/Landscape.cpp) | Grid, exact state, `BUVLSN1`, build and verify |
| [`src/cpp/app/landscape_tasks.cpp`](../src/cpp/app/landscape_tasks.cpp) | `landscape_state`, `landscape_build`, `landscape_verify` |
| [`src/cpp/app/utxo_explorer.cpp`](../src/cpp/app/utxo_explorer.cpp) | `GET /api/landscape/cell`, loopback CORS and `-port=` |
| [`landscape/tools/serve.mjs`](../landscape/tools/serve.mjs) | Local server with range requests and cross-origin isolation |
| [`landscape/tools/places-survey.mjs`](../landscape/tools/places-survey.mjs) | Measures each place of the Places menu in a snapshot, for checking its description against new data |
| `landscape/web/data/`, `replay/`, `replay.worker.js`, `client/` | Grid and axis maths, snapshot reader, decoder, exact state, seek planning, worker and client |
| `landscape/web/render/` | Renderer, environment, post pipeline, overlay, resolution scaling and idle drawing (`render/idle.js`) |
| `landscape/web/render/terrain/` | Tile atlas, level of detail, heightfield, columns, palettes, heat, labels and picking |
| `landscape/web/settings.schema.js`, `settings.js`, `settings.quick.js` | Settings schema with looks, quality tiers and needs; the store with saved looks; the quick settings |
| `landscape/web/ui/panel.js`, `ui/quick.js`, `landscape/tools/settings-reference.mjs` | Settings panel, its quick settings, and the generator of the settings reference tables |
| `landscape/web/index.html`, `main.js`, `ui/` | App shell, first-visit welcome (`entry.js`, `ui/entry.js`, `ui/welcome.js`), navigation, playback, timeline, places, minimap, inspector, legend, HUD and sound (`ui/sound.js`, `ui/flash-sound.js` with its AudioWorklet `ui/flash-worklet.js`, `ui/plane-sound.js`) |
| `landscape/web/ui/online.js` | Online versus local: dataset index, cell API and 2D link, first-visit quality |
| `landscape/web/replay/owners.js`, `landscape/web/ui/owners-menu.js` | Owners view: owner record reader, the ledger of held outputs per level and the owner words; the Owners menu |
| [`scripts/landscape_owners.py`](../scripts/landscape_owners.py), [`scripts/landscape_owners_entities.json`](../scripts/landscape_owners_entities.json), [`landscape/tools/owners-check.mjs`](../landscape/tools/owners-check.mjs) | Owner data: reserve-list supplement, extraction and build; the entity spec; the check against the landscape dataset ([landscape-owners.md](landscape-owners.md)) |
| [`cloudflare/utxo-landscape-worker/`](../cloudflare/utxo-landscape-worker/README.md) | The online Worker: static app, dataset from R2, cell API, deploy and publish procedure |
| `scripts/landscape_r2_verify.py`, `scripts/check_landscape_worker.mjs`, `landscape/tools/csp-hash.mjs` | Uploaded-dataset verification, Worker checks, CSP hash of the import map |
| `landscape/tests/` | `node --test landscape/tests/*.test.mjs` (291 tests; the dataset tests skip without a local dataset; Node 22 and later reject the directory form `node --test landscape/tests/`) and the browser checks, including the `touch` check that drives every gesture with real multi-touch input on an emulated phone, the device checks `device-balance`, `device-balance-phone`, `idle` and `device-lost`, and the settings checks `quick-settings`, `looks`, `user-presets`, `advanced-needs` and the opt-in `settings-audit` (`--audit`) |
| `landscape/tools/browser-check.mjs`, `gpu-util.mjs`, `landscape/web/dev/` | Headless Chrome checker (`--mobile` emulates a phone with touch input), GPU utilisation sampler and development harnesses |
| `landscape/web/guide/` | The guide, *What remains*: page, styles, progressive enhancement, curated media and `assets/manifest.json` |
| `scripts/check_landscape_guide.py` | Guide checks: manifest, links, orphan files and size budgets |

The vendored three.js 0.186.0 and lil-gui 0.17 are MIT licensed ([`vendor/three/README.md`](../landscape/web/vendor/three/README.md)); the fonts keep their OFL licences. Upstream code acknowledgments are collected in the [technical credits](../site/technical.html#credits).
