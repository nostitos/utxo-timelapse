// Landscape release descriptor (README.md: Publish a dataset, Publish owner data, Deploy).
//
// dataset.id names the immutable R2 prefix landscape/<id>/ served at /dataset/<id>/; its snapshots
// and chunks are shared by every dataset at landscape/blobs/<sha256>. retainedDatasetIds stay
// servable after a switch (open tabs, rollback) and cost only their own small files.
// owners names the owner highlight data: null keeps /owners/index.json a 404, which hides the
// app's Owners view. Publishing sets it to Object.freeze({ id: 'o<tip>-<yyyymmdd>', tip }), the
// immutable R2 prefix landscape/owners/<id>/ served at /owners/<id>/. retainedOwnersIds stay
// servable after a switch or a return to null (open tabs, rollback), like retainedDatasetIds.
// types and retainedTypesIds name the type highlight data the same way (docs/landscape-types.md):
// R2 prefix landscape/types/<id>/ served at /types/<id>/; null hides the app's Types section.
// importMapHash is the CSP hash of index.html's inline import
// map: node landscape/tools/csp-hash.mjs prints it (and --check verifies this file).
export const RELEASE = Object.freeze({
  version: 'landscape-20261210-pointer-refresh',
  dataset: Object.freeze({ id: 'd974621-20261104', tip: 974621 }),
  retainedDatasetIds: Object.freeze(['d974481-20261103', 'd974310-20261102', 'd972848-20261023', 'd972052-20261018', 'd971587-20261015']),
  owners: Object.freeze({ id: 'o974481-20261104', tip: 974481 }),
  retainedOwnersIds: Object.freeze([]),
  types: null,
  retainedTypesIds: Object.freeze([]),
  importMapHash: 'sha256-7QdCEdJk1SXe5Rkyh+evXtkiWImVRL5euBmglVKAwTE=',
});
