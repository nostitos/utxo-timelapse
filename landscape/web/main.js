// UTXO Timelapse Landscape: app shell (landscape/SPEC.md §8).
//
// Creates the settings store, the replay client and the view, wires worker frames to the
// view, settings to their consumers, and runs the frame loop:
//   follow tip -> controls -> playback -> view.update -> replay.setTiles (when desired tiles change) -> view.render
// ?webgl=1 forces WebGL2, ?data=URL picks the dataset (default: the current dataset named by
// /dataset/index.json online, /dataset/ locally), ?explorer=URL the cell API (default: the
// page's own server), ?explorer2d=URL the 2D link,
// ?startup=adaptive|high the first-visit quality (ui/online.js). The URL hash keeps b, cam,
// mode, follow and the settings preset and overrides.

import { createPlayback, defaultStartBlock } from './ui/playback.js';
import { createTipFollow } from './ui/follow.js';
import { decodeHash, encodeHash, ownerIds } from './ui/hash.js';
import { createShare } from './ui/share.js';
import { buildShareUrl } from './ui/share-link.js';
import { resolvePlace } from './ui/places.js';
import { createControls } from './ui/controls.js';
import { handleKey } from './ui/keys.js';
import { startFrameLoop } from './ui/frame-loop.js';
import { createPlaneHud } from './ui/plane-hud.js';
import { createPlaneSound } from './ui/plane-sound.js';
import { createSound } from './ui/sound.js';
import { createFlashSound } from './ui/flash-sound.js';
import { createPlaneModel } from './render/plane-model.js';
import { CRAFTS, CRAFT_ORDER, craftSpec, nextCraft } from './ui/plane.js';
import { createStackSats, startStackSats, stopStackSats, stepStackSats } from './ui/stack-sats.js';
import { loadFun, saveFun, recordBest, bestOf } from './ui/fun-store.js';
import { createFunMenu, createFunCard } from './ui/fun-menu.js';
import { createCoins } from './render/coins.js';
import { createHud } from './ui/hud.js';
import { createTimeline } from './ui/timeline.js';
import { createPlacesMenu } from './ui/places-menu.js';
import { createOwnersMenu, ownerGroup, OTHER_OWNERS } from './ui/owners-menu.js';
import { createLegend } from './ui/legend.js';
import { createMinimap } from './ui/minimap.js';
import { createInspector } from './ui/inspector.js';
import { createHover } from './ui/hover.js';
import { createTxView } from './ui/tx.js';
import { createTxRibbons } from './render/tx-ribbons.js';
import { createHelp } from './ui/help.js';
import { createToast } from './ui/toast.js';
import { createLoading } from './ui/loading.js';
import { fmtInt, fmtAmount, escapeHtml, isoUtc } from './ui/format.js';
import { resolveEndpoints, resolveDataUrl, startupMode, chooseStartup, deviceTraits, isLowEnd, ownersUrl } from './ui/online.js';
import { checkOwnerManifest } from './replay/owners.js';
import { gridFromManifest, columnBlocks, worldX, worldZ } from './data/grid.js';
import { FILM_AXIS, rowAmountRange } from './data/axis.js';

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** The real modules; a dev page can pass stubs to startApp instead. */
export async function loadDeps() {
  const [client, render, schema, settings, panel] = await Promise.all([
    import('./client/replay-client.js'),
    import('./render/index.js'),
    import('./settings.schema.js'),
    import('./settings.js'),
    import('./ui/panel.js'),
  ]);
  return {
    createReplayClient: client.createReplayClient,
    createLandscapeView: render.createLandscapeView,
    probeCapabilities: render.probeCapabilities,
    SCHEMA: schema.SCHEMA,
    PRESETS: schema.PRESETS,
    createSettingsStore: settings.createSettingsStore,
    createPanel: panel.createPanel,
  };
}

export async function startApp(deps = null, { query = new URLSearchParams(location.search) } = {}) {
  const $ = (id) => document.getElementById(id);
  const loading = createLoading($('loading'));
  const toast = createToast($('toast'));
  const notice = (message, kind = 'info', key = null) => toast.show(message, kind, key);
  const hook = (window.__landscape = { ready: false, error: null });
  const forceWebGL = query.get('webgl') === '1';
  const endpoints = resolveEndpoints({ hostname: location.hostname, origin: location.origin, query });
  const explorerBase = endpoints.apiBase;
  let dataUrl = new URL(query.get('data') || '/dataset/', location.href).href;
  let stage = 'modules';

  try {
    loading.set('Loading modules');
    deps = deps || (await loadDeps());

    stage = 'gpu';
    loading.set('Checking the GPU');
    const caps = deps.probeCapabilities
      ? await deps.probeCapabilities({ forceWebGL })
      : { webgpu: !forceWebGL && 'gpu' in navigator, backend: !forceWebGL && 'gpu' in navigator ? 'webgpu' : 'webgl2' };
    hook.capabilities = caps;

    // Quality belongs to the device: startup preset (High, capped on WebGL2) < localStorage.
    // Online, a first visit (nothing saved) starts at an adaptive quality even when it comes
    // through a link. The URL hash then sets the view, its look and their settings, but never
    // the quality or the device's settings (store.fromURL with {view: true}).
    const store = deps.createSettingsStore(deps.SCHEMA, deps.PRESETS, { capabilities: caps });
    let stored = false;
    try {
      stored = store.load() === true;
    } catch (err) {
      console.warn('settings: stored values ignored', err);
    }
    const initial = decodeHash(location.hash);
    const device = {
      backend: forceWebGL ? 'webgl2' : caps.backend || (caps.webgpu ? 'webgpu' : 'webgl2'), fallback: !!caps.fallback, ...deviceTraits(),
    };
    const startup = chooseStartup({ mode: startupMode({ query, local: endpoints.local }), firstVisit: !stored, ...device });
    if (startup) {
      store.applyPreset(startup.preset);
      store.setMany(startup.settings);
      hook.startup = startup;
    }
    if (initial.settings) {
      try {
        store.fromURL(location.hash, { view: true });
      } catch (err) {
        notice('Some settings in the link were not applied', 'warn');
      }
    }

    stage = 'data';
    loading.set('Opening the dataset');
    dataUrl = await resolveDataUrl({ query, href: location.href });
    // A low-end device keeps fewer downloaded change chunks: playback then refetches more when it
    // rewinds, but the worker stays well inside a phone's memory.
    const replay = await deps.createReplayClient({ dataUrl, maxResidentTiles: store.get('geo.tileBudget'), chunkCacheMB: isLowEnd(device) ? 128 : 512 });
    const manifest = replay.manifest;
    const grid = gridFromManifest(manifest);
    const tip = manifest.tip;
    const axis = manifest.axis || FILM_AXIS;
    let lastStatus = null;
    replay.onStatus((s) => {
      lastStatus = s;
      if (!hook.ready) loading.status(s);
    });
    replay.onError((err) => {
      console.error('replay', err);
      notice('Replay: ' + (err && err.message ? err.message : String(err)), 'error', 'replay-error');
    });

    stage = 'renderer';
    loading.set('Starting the renderer');
    const canvas = $('view');
    let deviceLost = false;
    const view = await deps.createLandscapeView({
      canvas, settings: store, manifest, rows: replay.rows, blocktimes: replay.blocktimes,
      forceWebGL, labelsElement: $('labels'), overlayElement: $('overlay'),
      onDeviceLost: () => {
        deviceLost = true;
        loading.fatal('The graphics device was lost.', '<p>Reload the page to continue.</p>');
      },
    });
    if (typeof store.setCapabilities === 'function') {
      store.setCapabilities({ ...(view.capabilities || {}), backend: view.backend, webgpu: view.backend === 'webgpu' });
    }
    if (view.backend === 'webgl2' && !forceWebGL) notice('WebGPU is unavailable here; using WebGL2 with presets up to High', 'warn');

    // ---- settings -> worker ----------------------------------------------------
    const applyMeasures = () => {
      const height = store.get('amp.measure');
      const colour = store.get('color.measure');
      replay.setMeasures({ height, color: colour === 'height' ? height : colour });
    };
    applyMeasures();
    replay.setHeatHalfLife(store.get('amp.heatHalfLife'));
    replay.setMaxResidentTiles(store.get('geo.tileBudget'));

    // ---- UI --------------------------------------------------------------------
    const playback = createPlayback({ replay, tip, snapshots: replay.snapshotBlocks || [] });
    // Follow tip: map and flight mode move along x with the delivered block (ui/follow.js).
    const follow = createTipFollow();
    const crosshair = $('crosshair');
    let hashDirty = true;
    // Plane mode needs a keyboard or mouse to steer; touch-only devices keep the map controls.
    const touchOnly = deviceTraits().coarseOnly;
    const MODE_NOTICES = {
      map: 'Map mode',
      flight: 'Flight: mouse to look, WASD to fly, E/Q up and down, Esc for map mode',
    };
    // One sound switch (the Sound button and M, off by default) for the spend flashes and the
    // plane engine, which share its audio context.
    const sound = createSound();
    const planeSound = createPlaneSound({ sound });
    const flashSound = createFlashSound({ sound });
    // Each frame's new flash sprites, with the camera.
    if (typeof view.onFlashes === 'function' && typeof view.cameraView === 'function') {
      view.onFlashes((list, meta) => {
        if (!sound.running || meta.reason !== 'advance') return;
        flashSound.spawn(list, { ...meta, camera: view.cameraView() });
      });
    }
    /** M and the Sound button; Flashes off leaves nothing to hear in map mode, so say so. */
    function toggleSound() {
      const on = sound.toggle();
      const hint = on && !(Number(store.get('amp.flashSize')) > 0) ? ' \u00b7 turn on Flashes to hear spends' : '';
      notice(on ? 'Sound on' + hint : 'Sound off', 'info', 'sound');
      return on;
    }
    // Plane mode draws cylinders farther out and moves that disc ahead of the camera, by the
    // craft's detailReach and detailShift (the plane: 1.6x and 0.6 radii, so the sharp area
    // reaches about 2.5x as far in front of it).
    function applyDetail(mode) {
      if (typeof view.setDetailAhead !== 'function') return;
      if (mode === 'plane') {
        const S = craftSpec(controls.craft);
        view.setDetailAhead(S.detailShift, S.detailReach);
      } else view.setDetailAhead(0, 1);
    }
    let timeline = null;

    const controls = createControls({
      view, canvas, settings: store,
      extent: { minX: 0, maxX: worldX(tip + 1), minZ: 0, maxZ: worldZ(grid.rows) },
      canFly: !touchOnly,
      onInspect: (x, y) => clickAt(x, y),
      onNotice: notice,
      onPad: (action) => {
        if (action === 'craft') cycleCraft();
        else if (action === 'game') startRun();
      },
      onModeChange: (mode) => {
        // Plane mode marks the nose with its own circle; the centre crosshair is flight mode's.
        crosshair.hidden = mode !== 'flight';
        document.body.classList.toggle('flight', mode === 'flight');
        document.body.classList.toggle('plane', mode === 'plane');
        applyDetail(mode);
        if (timeline) timeline.setFly(mode !== 'map');
        // Called inside the key press or click that takes off, so the browser lets the sound start.
        if (mode === 'plane') planeSound.start();
        else planeSound.stop();
        // Landing (or switching to flight mode) abandons a Stack sats run and closes its card.
        if (mode !== 'plane') abandonRun();
        hashDirty = true;
        const message = mode === 'plane' ? craftSpec(controls.craft).name + ' \u00b7 Enter stacks sats \u00b7 Esc to land' : MODE_NOTICES[mode] || 'Map mode';
        notice(message, 'info', 'mode');
      },
    });
    // The craft models and the coins need the real scene; dev pages with a stub view run without them.
    const planeModel = view.scene ? createPlaneModel({ scene: view.scene }) : null;
    const coinModels = view.scene ? createCoins({ scene: view.scene }) : null;
    // Transaction ribbons (ui/tx.js); dev shells without a scene get a stand-in that draws nothing.
    const txRibbons = view.scene ? createTxRibbons() : { set() {}, update() {}, highlight() {}, pulse() {}, picks: new Float32Array(0), highlighted: -1, vertices: 0 };
    if (txRibbons.object3d) view.scene.add(txRibbons.object3d);
    const planeHud = createPlaneHud({
      container: $('planehud'), nose: $('plane-nose'), keys: $('planekeys'), pops: $('funpops'), camera: view.camera, canvas, grid,
      rows: replay.rows, blocktimes: replay.blocktimes, settings: store, sound: planeSound,
    });

    // ---- Fly menu: crafts and Stack sats (ui/fun-menu.js, ui/stack-sats.js) -------------------
    const funData = loadFun();
    controls.setCraft(funData.craft);
    const game = createStackSats({ rows: replay.rows });
    const groundExtent = { minX: 0, maxX: worldX(tip + 1), minZ: 0, maxZ: worldZ(grid.rows) };
    const funMenu = createFunMenu({
      container: $('fun'),
      getCraft: () => controls.craft,
      getBest: (craft) => bestOf(funData, 'stack-sats', craft),
      onCraft: (id) => setCraft(id),
      onPlay: (kind) => {
        if (kind === 'stack-sats') startRun();
        else if (kind === 'camera') controls.setMode('flight');
        else if (controls.mode !== 'plane') controls.setMode('plane');
      },
    });
    const funCard = createFunCard({
      container: $('funcard'),
      onAgain: () => startRun(),
      onLand: () => controls.setMode('map'),
    });

    /** Choose the craft (remembered); in flight it changes at once. Not during a Stack sats run. */
    function setCraft(id, { quiet = false } = {}) {
      if (!CRAFTS[id] || touchOnly) return false;
      if (game.running) {
        if (!quiet) notice('Change craft after this run', 'info', 'craft');
        return false;
      }
      controls.setCraft(id);
      funData.craft = id;
      saveFun(undefined, funData);
      if (controls.mode === 'plane') applyDetail('plane');
      funMenu.render();
      if (!quiet) notice(craftSpec(id).name + (controls.mode === 'plane' ? '' : ' \u00b7 T takes off'), 'info', 'craft');
      return true;
    }
    function cycleCraft() {
      return setCraft(nextCraft(controls.craft));
    }
    /** Start (or restart) a Stack sats run, taking off first in map or flight mode. */
    function startRun() {
      if (touchOnly) return;
      funCard.hide();
      funMenu.close();
      placesMenu.close();
      if (controls.mode !== 'plane') controls.setMode('plane');
      else controls.lock();
      if (controls.mode !== 'plane') return;
      startStackSats(game, controls.craft);
      notice('Stack sats: 60 s \u00b7 follow the coin trails', 'info', 'mode');
    }
    /** The minute is up: record the best for the craft and show the end card with a free cursor. */
    function finishRun() {
      const result = { sats: game.score, coins: game.collected };
      const r = recordBest(funData, 'stack-sats', game.craft, result);
      if (r.isBest) saveFun(undefined, funData);
      funMenu.render();
      controls.releaseLock();
      funCard.show({ ...result, seconds: game.duration, craft: game.craft, best: r.best, isBest: r.isBest });
    }
    function abandonRun() {
      stopStackSats(game);
      funCard.hide();
    }

    // Boxes closed with their × stay hidden until the page reloads; nothing is saved. Changing
    // the box's Overlays setting clears it, so Settings can bring it back without a reload.
    const dismissed = new Set();
    const dismiss = (id) => {
      dismissed.add(id);
      applyDisplay();
    };
    const hud = createHud($('hud'), { onDismiss: () => dismiss('hud') });
    const help = createHelp($('help'), { touchFirst: touchOnly });
    const legend = createLegend({ container: $('legend'), settings: store, onDismiss: () => dismiss('legend'),
      onEditHeight: () => {
        togglePanel(true);
        panel.filter('');
        const row = panel.quick.row('heightCurve');
        row.scrollIntoView({ block: 'center' });
        row.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
      },
    });
    const minimap = createMinimap({
      container: $('minimap'), grid, rows: replay.rows, settings: store,
      onNavigate: (x, z, { dragging }) => moveViewTo(x, z, dragging),
      onDismiss: () => dismiss('minimap'),
    });
    const inspector = createInspector({
      container: $('inspector'), marker: $('marker'), replay, grid, rows: replay.rows, blocktimes: replay.blocktimes,
      axis, explorerBase, link2d: endpoints.link2d, local: endpoints.local,
      onSelect: () => selectionChanged(),
      onClose: () => {
        selectionChanged();
        txView.showCard();
      },
      onTrace: (created, sat, spent) => txView.trace(created, sat, spent),
      onShare: () => openShare('cell'),
      camera: view.camera, canvas, heightAt: (x, z) => view.heightAt(x, z),
      owners: () => ownerInfo(),
    });
    // A transaction (ui/tx.js): its card takes the inspector's panel while no cell is inspected.
    const txView = createTxView({
      container: $('inspector'), ribbons: txRibbons, camera: view.camera, canvas, heightAt: (x, z) => view.heightAt(x, z),
      rows: replay.rows, blocktimes: replay.blocktimes, apiBase: explorerBase, local: endpoints.local,
      seek: (b) => seekPlacingCamera(b), pause: () => playback.pause(), getBlock: () => replay.block,
      poseLookingAt: (target, o) => controls.poseLookingAt(target, o),
      flyTo: (pose) => {
        if (controls.mode !== 'map') controls.setMode('map');
        return controls.flyTo(pose);
      },
      cameraFollows: () => follow.active, trailMax: () => store.get('tx.trail'), ribbonMax: () => store.get('tx.ribbons'), dustMax: () => store.get('tx.dust'), txShape: () => store.get('tx.shape'),
      // A placeholder's top: the cell's height with these coins (sat each) back in it, in the height measure.
      ghostTop: (x, z, sats) => {
        const measure = store.get('amp.measure');
        const extra = measure === 'count' ? sats.length : sats.reduce((s, v) => s + (measure === 'value' ? v / 1e8 : Math.max(1, v / 5e8)), 0);
        return view.heightWith(x, z, extra);
      },
      lightGround: () => groundLight(), inspectorOpen: () => inspector.isOpen, closeInspector: () => inspector.close(),
      onChange: () => selectionChanged(), onShare: () => openShare('tx'), onRender: () => view.invalidate?.(),
      signature: () => (view.terrain?.drawSignature ? view.terrain.drawSignature() : ''), notice,
      owners: {
        available: () => !!owners.manifest, lit: () => owners.visible.length > 0, tip: () => owners.manifest.tip, kind: () => owners.kind,
        entities: () => owners.display, bytes: () => owners.manifest.files.long.bytes,
        lookup: (points) => replay.ownersOf({ url: owners.url, manifest: owners.manifest, points }),
        light: (id) => setOwnersVisible([...owners.visible, id]),
      },
    });
    // What the pointer (the crosshair in flight mode) is aimed at, from local data only, in a
    // card docked under the HUD.
    const hover = createHover({
      container: $('hover'), canvas, pick: (x, y) => view.pick(x, y), replay, grid, rows: replay.rows, blocktimes: replay.blocktimes,
      mode: () => controls.mode, anchor: $('hud'), enabled: !touchOnly, owners: () => ownerInfo(),
    });
    const placesMenu = createPlacesMenu({
      container: $('places'), getBlock: () => replay.block,
      onPlace: (id) => flyToPlace(id).catch((err) => notice(String(err.message || err), 'warn')),
    });

    // ---- owners: the owner layer (replay/owners.js) ----------------------------------
    // The site's owner dataset (/owners/index.json, then owners.json) loads in the background;
    // until it has, the Owners button stays hidden and a link's own= waits for it.
    // The many small owners (ownerGroup) are lit only together, as Other exchanges in one colour:
    // display gives them its colour, slots their first member's code, and links name them once.
    // Type data (/types/index.json, docs/landscape-types.md) is a second dataset of the same form.
    // One of the two is lit at a time: sets holds both, and the fields beside it are the lit one's.
    const owners = { url: null, manifest: null, visible: [], pending: null, group: [], display: null, slots: null, kind: 'owners', sets: [], loading: 2 };
    const ownerIndex = (id) => (owners.manifest ? owners.manifest.entities.findIndex((e) => e.id === id) : -1);
    const groupIds = () => owners.group.map((i) => owners.manifest.entities[i].id);
    /** Entity ids to light for these ids: Other exchanges or any of its members stands for all of them. */
    function expandOwnerIds(ids) {
      const out = [];
      for (const id of ownerIds(ids)) {
        const i = ownerIndex(id);
        if (owners.group.length && (id === OTHER_OWNERS.id || owners.group.includes(i))) out.push(...groupIds());
        else if (i >= 0) out.push(id);
      }
      return [...new Set(out)];
    }
    /** The lit owners for links and saved views: the group as OTHER_OWNERS.id. */
    function sharedOwnerIds() {
      const members = new Set(groupIds());
      const rest = owners.visible.filter((id) => !members.has(id));
      return rest.length < owners.visible.length ? [...rest, OTHER_OWNERS.id] : rest;
    }
    function ownerInfo() {
      if (!owners.manifest || !owners.visible.length) return null;
      return { entities: owners.display, visible: new Set(owners.visible.map(ownerIndex)) };
    }
    function ownersState() {
      const meta = replay.meta && replay.meta.owners;
      return { manifest: owners.manifest, group: owners.group, sets: owners.sets, visible: new Set(owners.visible), meta: meta && !meta.error ? meta : null, block: replay.block,
        loading: owners.visible.length > 0 && !(meta && meta.active !== undefined) };
    }
    // The worker's owner layer: the lit entities and whether the rest is hidden (owners.only) or flat (owners.flat).
    const sendOwners = () => replay.setOwners({ url: owners.url, manifest: owners.manifest, visible: owners.visible.map(ownerIndex),
      slots: owners.slots, only: owners.visible.length > 0 && !!store.get('owners.only'),
      flat: owners.visible.length > 0 && !!store.get('owners.flat') });
    /** Lights exactly these owners or types (entity ids; unknown ones are ignored). The first known id picks the dataset. */
    function setOwnersVisible(ids) {
      const wanted = ownerIds(ids);
      const set = owners.sets.find((s) => wanted.some((id) => (id === OTHER_OWNERS.id ? s.group.length > 0 : s.manifest.entities.some((e) => e.id === id))));
      if (!set && owners.loading && (wanted.length || !owners.manifest)) {
        owners.pending = wanted;
        return;
      }
      if (set && set.manifest !== owners.manifest) {
        owners.visible = [];
        Object.assign(owners, set);
      }
      if (!owners.manifest) return;
      const list = expandOwnerIds(ids);
      if (list.join(',') === owners.visible.join(',')) return;
      owners.visible = list;
      const indices = list.map(ownerIndex);
      sendOwners();
      view.setOwners(indices.length ? owners.display.map((e) => e.color) : null);
      const grouped = indices.filter((i) => owners.group.includes(i));
      legend.setOwners([...indices.filter((i) => !grouped.includes(i)).map((i) => owners.manifest.entities[i]), ...(grouped.length ? [OTHER_OWNERS] : [])],
        owners.kind === 'types' ? 'Types' : 'Owners');
      if (timeline) timeline.setOwners(indices.length > 0);
      ownersMenu.update(ownersState());
      selectionChanged();
    }
    const ownersMenu = createOwnersMenu({
      container: $('owners') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'owners', className: 'popover', hidden: true })),
      store,
      onToggle: (id, on) => {
        const ids = expandOwnerIds([id]);
        if (on && !ids.length) setOwnersVisible([id]); // the other dataset: it replaces what is lit
        else setOwnersVisible(on ? [...owners.visible, ...ids] : owners.visible.filter((x) => !ids.includes(x)));
      },
    });
    function toggleOwnersMenu() {
      if (!owners.manifest) return;
      if (controls.mode === 'plane') controls.setMode('map');
      funMenu.close();
      placesMenu.close();
      ownersMenu.update(ownersState());
      ownersMenu.toggle();
    }
    const panel = deps.createPanel({
      container: $('panel'), store, schema: deps.SCHEMA, presets: deps.PRESETS, capabilities: view.capabilities,
      onExport: (json) => ({ ...json, view: viewState() }),
      onImport: (json) => restoreView(json && json.view),
      getShareURL: () => buildShareUrl(location.href, captureShare(false), { selectedCell: inspector.isOpen }),
      // The Performance section's live readout (ui/quick.js).
      perf: () => {
        const s = view.stats || {};
        const uniform = !!store.get('geo.uniform');
        const columnsOn = !uniform && view.backend === 'webgpu' && !!store.get('geo.columns');
        return {
          gpuMs: s.gpuMs, frameMs: s.frameMs, fps: s.fps,
          columns: columnsOn ? { drawn: s.columns || 0, needed: s.columnNeeded || 0, budget: s.columnBudget || store.get('geo.instanceBudget'),
            reach: s.columnRadius || 0, requested: s.columnRequested || 0 } : null,
          uniform: uniform && Number.isInteger(s.uniformLevel)
            ? { level: s.uniformLevel, short: (s.uniformDeferred || 0) > 0, coarser: s.uniformCoarser || 0 } : null,
        };
      },
    });
    // Dev shell harnesses may predate the share dialog in index.html.
    const shareDialog = $('share') || document.body.appendChild(Object.assign(document.createElement('dialog'), { id: 'share' }));
    shareDialog.setAttribute('aria-labelledby', 'share-title');
    const share = createShare({ dialog: shareDialog, getSnapshot: captureShare });
    function captureShare(pause = true) {
      const state = playback.state;
      if (!Number.isInteger(replay.block) || (pause && (state.op === 'seek' || state.scrubbing))) throw new Error('Wait for the block to finish loading, then share this view.');
      const cell = inspector.isOpen ? inspector.selection : null;
      let cellDescription = '';
      if (cell) {
        const [first, last] = columnBlocks(grid, cell.col);
        const range = rowAmountRange(replay.rows, cell.row);
        const amount = !range ? 'No integer amount' : range.max === Infinity ? '≥ ' + fmtAmount(range.min) : fmtAmount(range.min) + '–' + fmtAmount(range.max);
        cellDescription = 'Blocks ' + fmtInt(first) + '–' + fmtInt(last) + ' · ' + amount;
      }
      const snapshot = { block: replay.block, cam: controls.getPose(), follow: follow.active, own: sharedOwnerIds(),
        settings: store.viewURL(), cell, cellDescription, date: isoUtc(replay.blocktimes[replay.block]), playing: state.playing,
        tx: txView.txid, txDescription: txView.description };
      if (pause) {
        playback.pause();
        if (controls.mode !== 'map') controls.setMode('map');
      }
      return snapshot;
    }
    function openShare(mode = 'view') {
      try { share.openDialog(mode); }
      catch (err) { notice(err.message || String(err), 'info', 'share'); }
    }
    timeline = createTimeline({
      container: $('timeline'), tip, blocktimes: replay.blocktimes, playback,
      onSeek: (b) => playback.seek(b),
      onTx: (txid) => txView.open(txid).catch((err) => notice(err.message || String(err), 'warn', 'tx')),
      onNotice: notice,
      onPlaces: () => {
        funMenu.close();
        ownersMenu.close();
        placesMenu.toggle();
      },
      onSettings: () => togglePanel(),
      onHelp: () => help.toggle(),
      onFollow: () => setFollow(!follow.active),
      onFly: touchOnly ? null : () => {
        // Lit while flying: a click lands. In map mode it opens the Fly menu.
        if (controls.mode !== 'map') {
          funMenu.close();
          controls.setMode('map');
          return;
        }
        placesMenu.close();
        ownersMenu.close();
        funMenu.toggle();
      },
      onSound: () => toggleSound(),
      onShare: () => openShare(),
      onOwners: () => toggleOwnersMenu(),
    });
    timeline.setSound(sound.on);
    sound.onChange((on) => timeline.setSound(on));
    const loadOwnerSet = (kind, root) => ownersUrl(location.href, undefined, root).then(async (url) => {
      if (!url) return;
      const r = await fetch(new URL('owners.json', url).href, { cache: 'no-cache' });
      if (!r.ok) throw new Error('owners.json: HTTP ' + r.status);
      const manifest = checkOwnerManifest(await r.json());
      const group = kind === 'owners' ? ownerGroup(manifest.entities) : [];
      const set = { kind, url, manifest, group,
        display: manifest.entities.map((e, i) => (group.includes(i) ? { ...e, color: OTHER_OWNERS.color } : e)),
        slots: group.length ? manifest.entities.map((e, i) => (group.includes(i) ? group[0] : i)) : null };
      owners.sets.push(set);
      owners.sets.sort((a, b) => (a.kind < b.kind ? -1 : 1)); // Owners, then Types
      if (!owners.manifest || (kind === 'owners' && !owners.visible.length)) Object.assign(owners, set);
      timeline.setOwnersAvailable(true);
      help.setOwners(true);
      ownersMenu.update(ownersState());
    }).catch((err) => console.warn(kind + ' data unavailable:', err && err.message ? err.message : err)).finally(() => {
      owners.loading--;
      const pending = owners.pending;
      owners.pending = null;
      if (pending && pending.length) setOwnersVisible(pending);
    });
    loadOwnerSet('owners', '/owners/');
    loadOwnerSet('types', '/types/');

    /** Turn Follow tip on or off; on, the camera stays put and moves on with the tip from here. */
    function setFollow(on, { quiet = false } = {}) {
      const want = !!on;
      if (want === follow.active) return;
      if (want) follow.enable(replay.block);
      else follow.disable();
      timeline.setFollow(want);
      hashDirty = true;
      if (!quiet) notice(want ? 'Following the tip' : 'Stopped following the tip', 'info', 'follow');
    }

    /**
     * Seek for an action that places the camera itself (Places, links, imported views, startup):
     * Follow tip starts again from the new block instead of moving the camera there. Every other
     * seek (scrubber, block and date fields, steps) moves a following camera with the tip.
     */
    function seekPlacingCamera(block) {
      follow.beginJump();
      const p = playback.seek(block);
      const done = () => follow.endJump(replay.block);
      p.then(done, done);
      return p;
    }

    const panelOpen = () => !!(panel && typeof panel.isOpen === 'function' && panel.isOpen());
    // The panel is either open or fully hidden: a collapsed lil-gui title bar would sit on top
    // of the inspector. syncPanel also catches a collapse from the panel's own title bar.
    let panelShown = null;
    function syncPanel() {
      const open = panelOpen();
      if (open === panelShown) return;
      panelShown = open;
      if (!open && typeof panel.hide === 'function') panel.hide();
      $('panel').classList.toggle('open', open);
      document.body.classList.toggle('panel-open', open);
    }
    function togglePanel(force) {
      if (!panel) return;
      const want = force === undefined ? !panelOpen() : force;
      if (want) panel.open();
      else panel.close();
      syncPanel();
    }
    if (panel) {
      panel.close();
      syncPanel();
    }

    function applyDisplay() {
      $('hud').hidden = !store.get('display.hud') || dismissed.has('hud');
      $('legend').hidden = !store.get('display.legend') || dismissed.has('legend');
      $('minimap').hidden = !store.get('display.minimap') || dismissed.has('minimap');
    }
    applyDisplay();

    // Axis labels are light text for the usual dark ground; on a light one (Paper) they turn dark,
    // and so do a transaction's outputs (ui/tx.js).
    function groundLight() {
      const hex = /^#([0-9a-f]{6})$/i.exec(String(store.get('color.ground')));
      const n = hex ? parseInt(hex[1], 16) : 0;
      return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 > 0.6;
    }
    function applyLabelInk() {
      $('labels').classList.toggle('lbl-on-light', groundLight());
    }
    applyLabelInk();

    store.subscribe('*', (changes) => {
      const ids = new Set(changes.map((c) => c.id));
      if (ids.has('amp.measure') || ids.has('color.measure')) applyMeasures();
      if (ids.has('color.ground')) applyLabelInk();
      txView.refresh();
      if (ids.has('amp.heatHalfLife')) replay.setHeatHalfLife(store.get('amp.heatHalfLife'));
      if ((ids.has('owners.only') || ids.has('owners.flat')) && owners.visible.length) sendOwners();
      if (ids.has('owners.only') || ids.has('owners.flat') || ids.has('owners.dim') || ids.has('geo.columnWidth')) ownersMenu.update(ownersState());
      if (ids.has('geo.tileBudget')) replay.setMaxResidentTiles(store.get('geo.tileBudget'));
      if (ids.has('display.hud')) dismissed.delete('hud');
      if (ids.has('display.legend')) dismissed.delete('legend');
      if (ids.has('display.minimap')) dismissed.delete('minimap');
      if (ids.has('display.hud') || ids.has('display.legend') || ids.has('display.minimap')) applyDisplay();
      hashDirty = true;
    });

    playback.onEvent((type, detail) => {
      if (type === 'end') notice('Reached block ' + fmtInt(detail.block) + ', the latest available block', 'info', 'end');
      if (type === 'error') notice('Playback stopped: ' + (detail && detail.message ? detail.message : String(detail)), 'error');
    });

    // ---- frames -> view ----------------------------------------------------------
    let gotData = false;
    replay.onFrame((frame) => {
      minimap.applyFrame(frame);
      view.applyFrame(frame);
      view.setBlock(frame.block);
      const om = frame.meta && frame.meta.owners;
      if (om && om.error && owners.visible.length) {
        setOwnersVisible([]);
        notice('Owner data could not be loaded: ' + om.error, 'error', 'owners');
      } else if (ownersMenu.open) {
        ownersMenu.update(ownersState());
      }
      // Follow tip: every change of block moves a following camera. Plane mode holds it at every
      // frame, so no tip motion while flying (not even a frame just before landing) moves the
      // camera afterwards.
      if (controls.mode === 'plane') follow.hold(frame.block);
      else follow.frame(frame.block);
      if (!frame.partial && frame.block != null && !gotData) {
        gotData = true;
        // The first complete frame uploads its tiles; resolution scaling waits for the frames after it.
        view.holdScaling(1500);
      }
      hook.lastFrame = { seq: frame.seq, block: frame.block, reason: frame.reason, partial: frame.partial, full: (frame.full || []).length, deltas: frame.deltas && frame.deltas.ids ? frame.deltas.ids.length : 0, stats: frame.stats };
    });

    // ---- camera helpers ----------------------------------------------------------
    function focus() {
      const p = controls.centerPoint();
      return p ? { x: p.x, y: p.y, z: p.z } : { x: worldX(tip) / 2, y: 0, z: worldZ(grid.rows / 2) };
    }
    function ground(x, z) {
      let h = 0;
      try {
        h = view.heightAt(x, z);
      } catch {
        h = 0;
      }
      return Number.isFinite(h) ? h : 0;
    }
    function overviewPose() {
      // The whole chain on a diagonal: genesis far away at the upper left, recent eras close at
      // the lower right, so the relief reads in 3D. The view is aimed past the middle so the tip
      // edge and the amount scale beside it stay above the timeline and left of the screen edge.
      // Distance scales with the dataset length and is widened for narrow windows and narrow
      // fields of view.
      const w = worldX(tip + 1);
      const cam = view.camera;
      const vfov = ((cam.fov || 50) * Math.PI) / 180;
      const aspect = cam.aspect || canvas.clientWidth / Math.max(1, canvas.clientHeight);
      if (aspect < 1) {
        // Portrait (phones): look down the block axis from beyond the tip, recent eras in front and
        // genesis toward the top. The tip edge spans the width just above the timeline (leaving room
        // for the amount labels), and the pitch is solved so block 0 lands near the top. In camera
        // terms a ground point at horizontal distance d sits at depth d*cos + h*sin and height
        // d*sin - h*cos on the view axis (camera height h, downward pitch).
        const across = worldZ(grid.rows);
        const t = Math.tan(vfov / 2);
        const r = canvas.getBoundingClientRect();
        const tl = $('timeline');
        const tlTop = tl && !tl.hidden ? tl.getBoundingClientRect().top : r.bottom;
        const yNear = r.height > 0 ? clamp(1 - (2 * (tlTop - 44 - r.top)) / r.height, -0.9, -0.4) : -0.66;
        const yFar = 0.7;
        const nearDepth = across / (2 * aspect * t);
        const nearUp = yNear * nearDepth * t;
        const solve = (p) => {
          const c = Math.cos(p);
          const s = Math.sin(p);
          const back = nearDepth * c + nearUp * s;
          const h = nearDepth * s - nearUp * c;
          const far = back + w;
          return { back, h, y: (far * s - h * c) / ((far * c + h * s) * t) };
        };
        let lo = 0.05;
        let hi = 1.3;
        for (let i = 0; i < 40; i++) {
          const mid = (lo + hi) / 2;
          if (solve(mid).y < yFar) lo = mid;
          else hi = mid;
        }
        const pitch = (lo + hi) / 2;
        const { back, h } = solve(pitch);
        const ahead = h / Math.tan(pitch);
        return controls.poseLookingAt({ x: w + back - ahead, y: 0, z: across / 2 }, { distance: h / Math.sin(pitch), yaw: 90, pitch: (-pitch * 180) / Math.PI });
      }
      const target = { x: w * 0.64, y: 0, z: worldZ(grid.rows) * 0.5 };
      const fit = Math.max(1, 16 / 9 / Math.max(0.2, aspect)) * (Math.tan((25 * Math.PI) / 180) / Math.tan(vfov / 2));
      const distance = Math.max(40, w * 0.69 * fit);
      return controls.poseLookingAt(target, { distance, yaw: 36, pitch: -31 });
    }
    function moveViewTo(x, z, immediate) {
      const pose = controls.getPose();
      const c = focus();
      const pos = { x: pose.x + (x - c.x), y: pose.y, z: pose.z + (z - c.z) };
      pos.y = Math.max(pos.y, ground(pos.x, pos.z) + 0.05);
      if (immediate) controls.setPose({ ...pos, yaw: pose.yaw, pitch: pose.pitch });
      else controls.flyTo({ position: pos, duration: 0.6 });
    }

    async function flyToPlace(place) {
      const p = resolvePlace(place, { tip, minAmt: replay.rows });
      if (!p) throw new Error('Unknown place: ' + place);
      if (controls.mode !== 'map') controls.setMode('map');
      if (p.kind === 'block') {
        // A block (links and the test hook): seek there and fly to its creation edge.
        const f = focus();
        const target = { x: worldX(p.block) - 9, y: 0, z: clamp(f.z, worldZ(300), worldZ(1900)) };
        target.y = ground(target.x, target.z);
        const pose = controls.poseLookingAt(target, { distance: 75, yaw: 28, pitch: -30 });
        notice(p.title + ' \u00b7 block ' + fmtInt(p.block), 'info', 'place');
        await Promise.all([seekPlacingCamera(p.block), controls.flyTo(pose)]);
      } else {
        // A landmark: the block stays, unless the place is newer than it (or is the newest block).
        const now = Number.isInteger(replay.block) ? replay.block : tip;
        const toTip = now !== tip && (p.tip || now < p.from);
        const edge = toTip ? tip : now;
        let pose;
        if (p.tip) pose = overviewPose();
        else {
          const v = p.view;
          const block = v.edge != null ? clamp(edge + v.edge, 0, edge) : v.block;
          const target = { x: worldX(block), y: 0, z: worldZ(v.row + 0.5) };
          target.y = ground(target.x, target.z);
          pose = controls.poseLookingAt(target, { distance: v.distance, yaw: v.yaw, pitch: v.pitch });
        }
        notice(p.name + ' \u00b7 ' + p.where + (toTip && !p.tip ? ' \u00b7 at the latest block' : ''), 'info', 'place');
        await Promise.all([toTip ? seekPlacingCamera(tip) : null, controls.flyTo(pose)]);
      }
      hashDirty = true;
      return p;
    }

    async function inspectAt(x, y) {
      let hit = null;
      try {
        hit = view.pick(x, y);
      } catch (err) {
        notice('Pick failed: ' + (err && err.message ? err.message : err), 'error');
        return null;
      }
      if (!hit) {
        notice('No terrain under the cursor', 'info', 'inspect');
        return null;
      }
      const opened = inspector.open(hit);
      if (touchOnly) keepClearOfSheet(hit, x, y);
      return opened;
    }

    // A click or the I key on a transaction's ribbon hops along its coin; anywhere else opens the cell.
    function clickAt(x, y) {
      return txView.clickAt(x, y) ? null : inspectAt(x, y);
    }

    // On phones the inspector is a sheet over the bottom (portrait) or the right (landscape) of
    // the view. When it covers the tapped cell, slide the view so the cell shows beside it.
    function keepClearOfSheet(hit, x, y) {
      const sheet = $('inspector');
      if (!sheet || sheet.hidden) return;
      const s = sheet.getBoundingClientRect();
      const c = canvas.getBoundingClientRect();
      const m = 24;
      if (x < s.left - m || x > s.right + m || y < s.top - m || y > s.bottom + m) return;
      if (s.width >= 0.9 * c.width) {
        const top = Math.max(c.top, $('hud').getBoundingClientRect().bottom);
        controls.panPointTo(hit, x, (top + s.top) / 2);
      } else {
        controls.panPointTo(hit, (c.left + s.left) / 2, y);
      }
    }

    // ---- URL hash ---------------------------------------------------------------------
    // Plane mode is not shared: a link made while flying opens in map mode at the camera.
    const shareMode = () => (controls.mode === 'plane' ? 'map' : controls.mode);
    // The address is a link to the view: it carries the look and its settings, not the quality.
    const currentHash = () => encodeHash({ block: replay.block, mode: shareMode(), cam: controls.getPose(), follow: follow.active, cell: inspector.isOpen ? inspector.selection : null, tx: txView.txid, own: sharedOwnerIds() }, store.viewURL());
    const viewState = () => ({ b: replay.block, cam: controls.getPose(), mode: shareMode(), follow: follow.active, cell: inspector.isOpen ? inspector.selection : null, tx: txView.txid, own: sharedOwnerIds() });
    let restoringHash = true, hashRestoreId = 0;
    async function restoreLinkedView(h) {
      const my = ++hashRestoreId;
      restoringHash = true;
      hook.linkReady = false;
      playback.pause();
      if (!h.tx) txView.close();
      inspector.close();
      const cell = h.cell && Number.isInteger(h.cell.col) && Number.isInteger(h.cell.row) &&
        h.cell.col >= 0 && h.cell.col < grid.l0Columns && h.cell.row >= 0 && h.cell.row < grid.rows ? h.cell : null;
      if (h.cell && !cell) notice('The shared cell is outside this dataset.', 'warn', 'shared-cell');
      if (h.cam) controls.setPose(h.cam);
      else if (cell) controls.setPose({ x: worldX((cell.col + .5) * grid.blocksPerColumn), y: 150, z: worldZ(cell.row + .5), yaw: 0, pitch: -89 });
      controls.setMode(h.mode === 'flight' && !cell && !touchOnly ? 'flight' : 'map');
      setFollow(!!h.follow, { quiet: true });
      setOwnersVisible(h.own || []);
      try {
        if (Number.isInteger(h.block)) await seekPlacingCamera(clamp(h.block, 0, tip));
        if (my !== hashRestoreId) return;
        if (cell) await inspector.open({ l0Col: cell.col, l0Row: cell.row, shared: true,
          x: worldX((cell.col + .5) * grid.blocksPerColumn), z: worldZ(cell.row + .5) });
        if (my !== hashRestoreId) return;
        // A transaction link shows the linked block (its own by default) and, without a camera, frames it.
        const txBlock = 'linkBlock' in h ? h.linkBlock : h.block;
        if (h.tx) await txView.open(h.tx, { block: Number.isInteger(txBlock) ? clamp(txBlock, 0, tip) : null, own: true, frame: !h.cam });
        if (my !== hashRestoreId) return;
        if (h.play && !h.cell) playback.play();
      } finally {
        if (my === hashRestoreId) { restoringHash = false; hook.linkReady = true; hashDirty = true; }
      }
    }
    function restoreView(v) {
      if (v) restoreLinkedView({ ...v, block: v.b }).catch(err => notice('View could not be restored: ' + err.message, 'error'));
    }
    let written = location.hash;
    function selectionChanged() {
      hashDirty = true;
      // Discrete selection changes must not leave a stale cell in the address bar
      // until the throttled camera writer runs (including same-fragment navigation).
      if (restoringHash) return;
      const h = currentHash();
      if (h !== written) { history.replaceState(null, '', h || location.pathname + location.search); written = h; }
    }
    let lastHashCheck = 0;
    let lastBlockForHash = null;
    function syncHash(now) {
      if (restoringHash) return;
      if (now - lastHashCheck < 400) return;
      lastHashCheck = now;
      const block = replay.block;
      if (!hashDirty && block === lastBlockForHash && !controls.moving) return;
      if (controls.moving && now - (syncHash.lastWrite || 0) < 1500) return;
      const h = currentHash();
      lastBlockForHash = block;
      hashDirty = false;
      if (h !== written) {
        history.replaceState(null, '', h || location.pathname + location.search);
        written = h;
        syncHash.lastWrite = now;
      }
    }
    window.addEventListener('hashchange', () => {
      if (location.hash === written) return;
      written = location.hash;
      const h = decodeHash(location.hash);
      if (h.settings) store.fromURL(location.hash, { view: true });
      restoreLinkedView(h).catch(err => notice('View could not be restored: ' + err.message, 'error'));
    });

    // ---- keyboard -------------------------------------------------------------------
    const keyTargets = { playback, controls, planeHud, follow, help, share, inspector, tx: txView, funMenu, placesMenu, ownersMenu, touchOnly,
      notice, inspectAt: clickAt, cycleCraft, startRun, setFollow, toggleSound, togglePanel, panelOpen, toggleOwnersMenu };
    window.addEventListener('keydown', (e) => handleKey(e, keyTargets));
    // Browsers may keep the sound suspended until a gesture; any key press or click retries.
    window.addEventListener('keydown', () => sound.unlock(), true);
    window.addEventListener('pointerdown', () => sound.unlock(), true);
    window.addEventListener('resize', () => {
      try {
        view.resize();
      } catch (err) {
        console.warn(err);
      }
    });

    // ---- start -------------------------------------------------------------------------
    if (initial.cam) controls.setPose(initial.cam);
    else {
      const o = overviewPose();
      controls.setPose({ x: o.position.x, y: o.position.y, z: o.position.z, yaw: o.yaw, pitch: o.pitch });
    }
    // Flight mode needs a keyboard to steer and to leave; touch-only devices open the link in map mode.
    if (initial.mode === 'flight' && !deviceTraits().coarseOnly) controls.setMode('flight');
    if (initial.follow) setFollow(true, { quiet: true });
    controls.update(0);
    const first = view.update(0);
    if (first && first.desiredTiles) replay.setTiles(first.desiredTiles);
    // A link with a block opens there; otherwise about a week before the tip, so Play plays.
    const startBlock = initial.block != null ? clamp(initial.block, 0, tip)
      : defaultStartBlock(tip, replay.snapshotBlocks || []);
    stage = 'seek';
    loading.set('Replaying to block ' + fmtInt(startBlock));
    restoreLinkedView({ ...initial, block: startBlock, linkBlock: initial.block }).catch((err) => {
      hook.error = String(err && err.message ? err.message : err);
      notice('Seek failed: ' + hook.error, 'error');
    });

    Object.assign(hook, {
      settings: store, replay, view, controls, playback, panel, manifest, grid, tx: txView,
      ui: { hud, timeline, legend, minimap, inspector, share, hover, placesMenu, ownersMenu, help, toast, funMenu, funCard },
      owners: {
        get manifest() { return owners.manifest; },
        get visible() { return owners.visible.slice(); },
        get sets() { return owners.sets; },
        set: (ids) => setOwnersVisible(ids),
      },
      seek: (b) => playback.seek(b),
      flyTo: (place) => flyToPlace(place),
      inspect: (x, y) => inspectAt(x, y),
      hash: () => currentHash(),
      sound: {
        get on() {
          return sound.on;
        },
        /** As M: toggles and shows the notice. */
        toggle: () => toggleSound(),
        set: (on) => sound.set(on),
        get state() {
          return sound.state;
        },
      },
      flashSound: {
        /** {created, context, dRef, lastFrame, totals} (ui/flash-sound.js). */
        get state() {
          return flashSound.state;
        },
      },
      follow: {
        get active() {
          return follow.active;
        },
        /** Blocks the camera still has to glide behind the tip. */
        get lag() {
          return follow.lag;
        },
        toggle: () => setFollow(!follow.active),
        set: (on) => setFollow(on),
      },
      plane: {
        get active() {
          return controls.mode === 'plane';
        },
        get takingOff() {
          return controls.takingOff;
        },
        /** Live flight state (ui/plane.js; angles in radians). Checks may move it. */
        get state() {
          return controls.plane;
        },
        get pose() {
          const p = controls.plane;
          return p ? { x: p.x, y: p.y, z: p.z, yaw: (p.yaw * 180) / Math.PI, pitch: (p.pitch * 180) / Math.PI, bank: (p.bank * 180) / Math.PI, speed: p.speed, throttle: p.throttle, bumps: p.bumps } : null;
        },
        get model() {
          return planeModel ? planeModel.object3d : null;
        },
        /** The craft plane mode flies; setCraft(id) chooses it (refused during a run). */
        get craft() {
          return controls.craft;
        },
        crafts: CRAFT_ORDER,
        setCraft: (id) => setCraft(id, { quiet: true }),
        get coins() {
          return coinModels ? coinModels.object3d : null;
        },
        game: {
          get active() {
            return game.running;
          },
          /** Live ui/stack-sats.js state. Checks may move its coins. */
          get state() {
            return game;
          },
          start: () => startRun(),
          /** End the run now as if the minute were up: records the best and opens the end card. */
          stop: () => {
            if (!game.running) return;
            stopStackSats(game, { finished: true });
            finishRun();
          },
        },
        sound: planeSound,
        takeoff: () => controls.setMode('plane'),
        land: () => controls.setMode('map'),
      },
      fun: {
        get open() {
          return funMenu.open;
        },
        toggle: () => funMenu.toggle(),
        get card() {
          return funCard.open;
        },
      },
      state: () => ({
        ready: hook.ready, block: replay.block, busy: replay.busy, playback: playback.state,
        mode: controls.mode, follow: follow.active, pose: controls.getPose(), backend: view.backend, preset: store.preset,
        inspector: inspector.isOpen ? inspector.current : null, status: lastStatus,
      }),
      idle: () => !replay.busy && !playback.state.op && replay.block != null,
    });

    let lastDesired = '';
    let lastBlockSeen = null;
    // One display frame of the app, in order: camera, games, playback, view, then the interface.
    function step(dt, now) {
      if (deviceLost) return;
      // Follow tip before the controls, so their update draws the shifted camera. Plane mode
      // holds it, so following resumes from wherever the camera lands.
      if (controls.mode === 'plane') follow.hold(replay.block);
      else {
        const dx = follow.step(dt);
        if (dx !== 0) controls.shiftX(dx);
      }
      controls.update(dt);
      // Stack sats steps once the craft has taken off; otherwise only the coin fades advance.
      const flying = controls.mode === 'plane' && !controls.takingOff ? controls.plane : null;
      const ev = stepStackSats(game, game.running ? flying : null, dt, { ground, extent: groundExtent });
      for (const c of ev.collected) {
        planeHud.pop('+' + fmtAmount(c.value));
        planeSound.coin();
      }
      if (ev.ended) finishRun();
      if (coinModels) coinModels.update(game);
      if (planeModel) planeModel.update(controls.plane, dt);
      planeHud.update(controls.plane, replay.block, game);
      planeSound.update(controls.plane);
      playback.tick(dt);
      const u = view.update(dt);
      const desired = u && u.desiredTiles;
      if (desired) {
        const key = desired.join(',');
        if (key !== lastDesired) {
          lastDesired = key;
          replay.setTiles(desired);
        }
      }
      const pstate = playback.state;
      // Frames that must be drawn whatever the camera does; otherwise the view skips frames
      // that would repeat the last one (render/idle.js).
      // The transaction's pulse animates too.
      const txBusy = txView.update(now);
      const active = !hook.ready || pstate.playing || !!pstate.op || replay.busy || controls.mode === 'plane' || game.running ||
        game.coins.length > 0 || txBusy;
      const r = view.render(active);
      if (r && typeof r.catch === 'function') r.catch((err) => console.error('render', err));
      if (gotData && !hook.ready) {
        hook.ready = true;
        loading.done();
        if (startup && startup.notice) notice(startup.notice, 'info', 'startup');
        if (touchOnly) toast.show('Drag to pan \u00b7 pinch to zoom \u00b7 twist to turn \u00b7 two fingers up or down to tilt \u00b7 tap to inspect', 'info', 'touch-hint', 6500);
      }
      const block = replay.block;
      hud.update({ block, meta: replay.meta, playback: pstate, status: lastStatus, backend: view.backend, preset: store.preset, scale: view.stats && view.stats.scale });
      timeline.update(block, pstate);
      if (block !== lastBlockSeen) {
        lastBlockSeen = block;
        inspector.onBlock(block, { playing: pstate.playing });
      }
      inspector.updateMarker();
      hover.update(now);
      syncPanel();
      if (!$('minimap').hidden) minimap.draw({ block, pose: controls.getPose(), footprint: controls.footprint() });
      syncHash(now);
    }
    startFrameLoop(step, {
      onError(err, { message, count, logged }) {
        if (logged) {
          console.error('frame', err);
          notice('Frame error: ' + message, 'error', 'frame-error');
        }
        hook.frameError = { message, count };
        if (!hook.ready && count === 30) loading.problem('The renderer fails on every frame: ' + message);
      },
    });
    return hook;
  } catch (err) {
    hook.error = String(err && err.stack ? err.stack : err);
    showFatal(loading, stage, err, dataUrl, endpoints.local);
    throw err;
  }
}

function showFatal(loading, stage, err, dataUrl, local) {
  const msg = escapeHtml(err && err.message ? err.message : String(err));
  const hints = local ? {
    modules: '<p>A module failed to load. Serve the app with <code>node landscape/tools/serve.mjs</code> from the repository root, then reload.</p>',
    gpu: '<p>The GPU check failed. Try another browser, or force the fallback with <code>?webgl=1</code>.</p>',
    data: '<p>No landscape dataset answered at <code>' + escapeHtml(dataUrl) + '</code>. Start the server with a built dataset:</p>' +
      '<pre>node landscape/tools/serve.mjs --data "/Volumes/4T Data/buv_render/landscape_966827"</pre>',
    renderer: '<p>The renderer could not start. WebGPU needs Safari 26+ or a current Chrome; <code>?webgl=1</code> uses WebGL2.</p>',
    seek: '<p>The first replay failed.</p>',
  } : {
    modules: '<p>Part of the app failed to load. Reload the page.</p>',
    gpu: '<p>The GPU check failed. Try a current Chrome or Safari, or add <code>?webgl=1</code> to the address to use WebGL2.</p>',
    data: '<p>The dataset could not be loaded. Reload the page; if this persists, try again later.</p>',
    renderer: '<p>The renderer could not start. WebGPU needs Safari 26+ or a current Chrome; <code>?webgl=1</code> uses WebGL2.</p>',
    seek: '<p>The first replay failed. Reload the page.</p>',
  };
  loading.fatal(stage === 'data' ? 'The dataset is not available.' : 'The landscape could not start.',
    (hints[stage] || '') + '<p class="loading-error">' + msg + '</p>');
}

if (!globalThis.__LANDSCAPE_NO_AUTOSTART__) {
  startApp().catch((err) => console.error('startApp', err));
}
