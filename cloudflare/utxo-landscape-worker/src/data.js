// The current landscape dataset, named by the R2 object landscape/current.json (README.md: Automatic updates).
//
// scripts/landscape_node_update.py writes the object on the node after a new dataset has passed its checks, so a
// new tip needs no deploy:
//   {format: 'utxo-landscape-current-1', serial, updatedUtc, dataset: {id, tip}, retainedDatasetIds}
// Without the object, release.js's dataset is current, as before. Each isolate reads it at most once a
// minute. When it cannot be read or is invalid, the last good value keeps serving (release.js's,
// retried after 5 s, while none has loaded). Every dataset release.js names stays servable.
export const POINTER_KEY = 'landscape/current.json';
const FORMAT = 'utxo-landscape-current-1';
const DATASET_ID = /^d\d{1,7}-\d{8}$/;
const TTL_MS = 60000;
const ERROR_TTL_MS = 5000;
// A request for a dataset this instance does not list re-reads the pointer at once, at most this often:
// another instance may already have served the index that names it.
const REFRESH_MS = 5000;

/** p unchanged when it is a usable pointer; throws otherwise. */
export function validatePointer(p) {
  const d = p && p.dataset;
  const ok = p && p.format === FORMAT && Number.isInteger(p.serial) && p.serial > 0 &&
    d && DATASET_ID.test(d.id || '') && Number.isInteger(d.tip) && d.id.startsWith('d' + d.tip + '-') &&
    Array.isArray(p.retainedDatasetIds) && p.retainedDatasetIds.length <= 100 && p.retainedDatasetIds.every((id) => DATASET_ID.test(id));
  if (!ok) throw new Error('invalid ' + POINTER_KEY);
  return p;
}

/**
 * The data the Worker serves: the pointer's dataset (release.js's without one), the servable ids
 * (the pointer's, then release.js's) and the tag that keys cached answers depending on the tip.
 */
export function dataRelease(release, pointer = null) {
  const dataset = pointer ? pointer.dataset : release.dataset;
  const ids = [dataset.id, ...(pointer ? pointer.retainedDatasetIds : []), release.dataset.id, ...release.retainedDatasetIds];
  return Object.freeze({
    serial: pointer ? pointer.serial : 0,
    dataset: Object.freeze({ id: dataset.id, tip: dataset.tip }),
    datasetIds: Object.freeze([...new Set(ids)]),
    cacheTag: pointer ? release.version + '~' + dataset.id : release.version,
  });
}

/**
 * load(env) -> the current dataRelease, from env.VIDEO_BUCKET. load(env, {refresh: true}) re-reads a
 * cached pointer when the last read started at least 5 s ago.
 */
export function dataLoader(release, { now = () => Date.now() } = {}) {
  const baked = dataRelease(release);
  let good = null;
  let expires = 0;
  let lastRead = -Infinity;
  let inflight = null;
  async function read(env) {
    lastRead = now();
    try {
      const object = await env.VIDEO_BUCKET.get(POINTER_KEY);
      good = object ? dataRelease(release, validatePointer(await object.json())) : baked;
      expires = now() + TTL_MS;
    } catch (error) {
      console.error('landscape pointer unavailable', error && error.message ? error.message : error);
      expires = now() + ERROR_TTL_MS;
    }
    return good || baked;
  }
  return function load(env, { refresh = false } = {}) {
    if (now() < expires && !(refresh && now() - lastRead >= REFRESH_MS)) return Promise.resolve(good || baked);
    inflight ??= read(env).finally(() => { inflight = null; });
    return inflight;
  };
}
