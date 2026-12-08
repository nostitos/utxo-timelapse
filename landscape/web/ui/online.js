// Online versus local behaviour of the app shell (docs/landscape.md "Online"). Pure module.
//
// Local runs (localhost, 127.0.0.1, [::1]) keep the development defaults: the dataset served by
// landscape/tools/serve.mjs at /dataset/ and the schema's startup preset (High). Online, the
// site's Worker names the current dataset in /dataset/index.json and a first visit starts at an
// adaptive quality. Either way the page's own server answers the cell API (serve.mjs passes it
// on to the public site) and the 2D link opens the public explorer; ?explorer=URL on a local run
// asks a native explorer for both instead.

export const PUBLIC_2D_EXPLORER = 'https://bitcointimelapse.com/explorer';
export const ADAPTIVE_DISPLAY = Object.freeze({
  'display.autoScale': true, 'display.targetFps': 60, 'display.scaleMin': 0.5, 'display.scaleMax': 1,
});
export const LOW_END_NOTICE = 'Designed for desktop browsers with WebGPU; quality lowered for this device';

export function isLocalHost(hostname) {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(String(hostname || '').toLowerCase());
}

/**
 * Cell API base and 2D explorer links. ?explorer=URL overrides the API base and
 * ?explorer2d=URL the 2D link base.
 * @returns {{local: boolean, apiBase: string, link2d: (block: number, x: number, y: number) => string}}
 */
export function resolveEndpoints({ hostname, origin, query = new URLSearchParams() }) {
  const local = isLocalHost(hostname);
  const trim = (s) => String(s).replace(/\/+$/, '');
  const apiBase = trim(query.get('explorer') || origin);
  const linkBase = query.get('explorer2d') ? trim(query.get('explorer2d')) : local && query.get('explorer') ? apiBase + '/' : PUBLIC_2D_EXPLORER;
  return { local, apiBase, link2d: (block, x, y) => linkBase + '?block=' + block + '&x=' + x + '&y=' + y };
}

/**
 * Dataset URL: ?data=URL wins; otherwise the current dataset named by /dataset/index.json
 * (the online Worker); a missing index (local serve.mjs) or any failure falls back to /dataset/.
 */
export async function resolveDataUrl({ query = new URLSearchParams(), href, fetchImpl = globalThis.fetch }) {
  const explicit = query.get('data');
  if (explicit) return new URL(explicit, href).href;
  try {
    const r = await fetchImpl(new URL('/dataset/index.json', href).href, { cache: 'no-store' });
    if (r.ok) {
      const index = await r.json();
      const url = index && index.current && index.current.url;
      if (typeof url === 'string' && url) return new URL(url, href).href;
    }
  } catch { /* fall back */ }
  return new URL('/dataset/', href).href;
}

/**
 * Owner data URL named by /owners/index.json (the online Worker, or serve.mjs --owners), or
 * null when there is none, which hides the Owners view. Never throws. root '/types/' asks for the
 * type data instead, served the same way.
 */
export async function ownersUrl(href = globalThis.location?.href, fetchImpl = globalThis.fetch, root = '/owners/') {
  try {
    const r = await fetchImpl(new URL(root + 'index.json', href).href, { cache: 'no-store' });
    if (!r.ok) return null;
    const index = await r.json();
    const url = index && index.url;
    return typeof url === 'string' && url.startsWith(root) ? new URL(url, href).href : null;
  } catch {
    return null;
  }
}

/** 'adaptive' online and 'high' locally, unless ?startup=adaptive|high says otherwise. */
export function startupMode({ query = new URLSearchParams(), local }) {
  const v = query.get('startup');
  if (v === 'adaptive' || v === 'high') return v;
  return local ? 'high' : 'adaptive';
}

/** Device traits for chooseStartup (touch-only = coarse primary pointer without hover; dpr = device pixel ratio). */
export function deviceTraits(win = globalThis) {
  const mm = (q) => {
    try {
      return !!(win.matchMedia && win.matchMedia(q).matches);
    } catch {
      return false;
    }
  };
  const mem = win.navigator && typeof win.navigator.deviceMemory === 'number' ? win.navigator.deviceMemory : NaN;
  return { coarseOnly: mm('(pointer: coarse)') && !mm('(hover: hover)'), deviceMemory: mem, dpr: Number(win.devicePixelRatio) || 1 };
}

/**
 * A device that gets the light settings: no WebGPU, a software (fallback) WebGPU adapter, touch
 * only, or 4 GB of memory or less (only Chromium reports memory).
 */
export function isLowEnd({ backend, fallback = false, coarseOnly = false, deviceMemory = NaN }) {
  return backend !== 'webgpu' || !!fallback || !!coarseOnly || (Number.isFinite(deviceMemory) && deviceMemory <= 4);
}

/**
 * Startup quality. Only an adaptive first visit (no saved settings; a link's settings do not
 * count, since links never set the quality) changes anything: Balanced with auto resolution
 * scaling, or Performance with a notice on a low-end device (isLowEnd). A touch-only screen
 * above 2 device pixels per CSS pixel renders at most about 2 (0.65 of a 3x screen).
 * Returns null otherwise.
 */
export function chooseStartup({ mode, firstVisit, backend, fallback = false, coarseOnly = false, deviceMemory = NaN, dpr = 1 }) {
  if (mode !== 'adaptive' || !firstVisit) return null;
  const lowEnd = isLowEnd({ backend, fallback, coarseOnly, deviceMemory });
  const settings = { ...ADAPTIVE_DISPLAY };
  if (coarseOnly && dpr > 2) settings['display.scaleMax'] = Math.max(0.5, Math.floor((2 / dpr) * 20) / 20);
  return {
    preset: lowEnd ? 'Performance' : 'Balanced',
    settings,
    notice: lowEnd ? LOW_END_NOTICE : null,
  };
}

