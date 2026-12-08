// Column cells (WebGPU): near the camera every occupied L0 cell is its own column, by default
// an oval cylinder that fills the cell (geo.columnShape 'oval'), or a round cylinder as wide as
// the cell's 64 blocks ('cylinder', leaving the ground visible between amount rows), or a
// box. index.js decides the disc that gets columns (cells at least geo.columnPixels wide on
// screen, around the camera, or moved ahead of it in plane mode; wherever level 0 is drawn while
// only lit owners have height); the heightfield hides itself inside the disc and draws the rest.
//
// A compute pass scans the resident L0 tiles in range, appends occupied cells with an atomic
// counter and writes the indirect draw arguments; the vertex stage reads heights live from
// the atlas, so playback needs no CPU work. Columns come in two levels of detail drawn from
// one instance buffer: cells wider than NEAR_PX on screen (measured from the eye, the ground
// under the camera) use geo.cylinderSides, smaller ones a 4-sided prism (the whole cell for the
// oval, the circle's area for the round cylinder) or the cheaper far style of geo.farColumns
// (near list from the start of the buffer, far list from the end). With geo.columnGap 0 the oval
// and the box leave no ground between occupied cells. When the occupied cells exceed
// geo.instanceBudget, the disc shrinks (measured by an asynchronous read of the counter) so the
// heightfield never shows holes, and it grows back toward the budget while there is room.
// Beyond the disc, a ring of cards (one rectangle per occupied cell, turned to the camera, 4
// triangles) reaches to geo.cardPixels on resident L0 tiles, so the columns do not end in a
// visible line where the smooth heightfield would turn lone cells into pyramids. The cards have
// their own buffer and budget; the heightfield hides itself under them as under the columns.
// Only cells whose column can show are listed: inside the view's four side planes, or, for a
// level that casts shadows, with its shadow (the column swept away from the sun, up to the
// ground or twice the disc radius) reaching into the view. Off-screen cells stay under the
// heightfield's mask, so nothing shows there either way.
import {
  Group, InstancedBufferGeometry, BufferAttribute, Mesh, StorageBufferAttribute, IndirectStorageBufferAttribute,
  Vector2, Vector3, Vector4, DoubleSide, FrontSide,
} from 'three/webgpu';
import {
  Fn, uniform, int, uint, float, vec3, vec4, uvec2, storage, instanceIndex, atomicAdd, atomicLoad,
  Loop, If, min, max, mix, abs, smoothstep, select, normalize, length, round, positionGeometry, positionWorld,
  varying, normalView, transformNormalToView, dFdx, dFdy, fwidth, vec2, dot, clamp, sqrt, cameraPosition,
} from 'three/tsl';
import { tileInfo, SLOT, SLOT_CELLS } from '../../data/grid.js';
import { TerrainNodeMaterial, OWNER_LIFT, OWNER_MIN_PX, ownerShade } from './heightfield.js';

export const MAX_COLUMN_TILES = 512;
export const COLUMN_SHAPES = Object.freeze(['cylinder', 'oval', 'box']);
/**
 * Cells at least this many pixels wide get the full cylinder; smaller ones a 4-sided prism
 * of the same footprint, still shaded round (radial normals), whose square outline does not
 * show at that size.
 */
export const NEAR_PX = 20;
export const FAR_SIDES = 4;
/**
 * How the far level is drawn (geo.farColumns). prism: the 4-sided prism above (12 triangles);
 * card: one rectangle turned about its axis to face the camera, with a flat top (4 triangles);
 * flat: that rectangle alone (2 triangles); cross: two crossed rectangles that do not turn
 * (4 triangles). The rectangles are shaded as if round, from the direction of the camera.
 */
export const FAR_STYLES = Object.freeze(['prism', 'card', 'flat', 'cross']);
/** The disc grows back while fewer than GROW_BELOW of the budget's columns are drawn, aiming at FILL. */
const FILL = 0.97;
const GROW_BELOW = 0.93;
const GROW_MAX = 1.25;
/**
 * Spend flashes light the top of a cylinder: the cap and the top HEAT_TOP of the side at full
 * strength, fading to HEAT_SIDE further down. Whole glowing columns made busy areas near the
 * creation edge look like a bright haze.
 */
export const HEAT_TOP = 0.25;
export const HEAT_SIDE = 0.3;
const COL_W = 0.064;
const ROW_D = 0.1;
/** Owner layer: widest a column grows to stay OWNER_MIN_PX wide on screen, in cells (geo.columnWidth's limit). */
export const OWNER_MAX_CELLS = 4;
/**
 * A card is as wide as its cell's column seen from the camera, times this: cards side by side in
 * a row only touched when seen straight along the rows, and the ground showed through the crack
 * as a thin dark line down the screen.
 */
export const CARD_OVERLAP = 1.03;

function boxGeometry() {
  // Unit box x, z in [0, 1], y in [0, 1] without the bottom face: 8 shared corners and
  // 10 outward triangles; normals come from screen-space derivatives (flat shading), so
  // each column costs 8 vertex invocations instead of 20.
  const pos = new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, // v0..v3 (z = 0)
    0, 0, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1, // v4..v7 (z = 1)
  ]);
  const index = new Uint32Array([
    2, 6, 7, 2, 7, 3, // +y
    0, 2, 3, 0, 3, 1, // -z
    4, 5, 7, 4, 7, 6, // +z
    0, 4, 6, 0, 6, 2, // -x
    1, 3, 7, 1, 7, 5, // +x
  ]);
  const out = new InstancedBufferGeometry();
  out.setAttribute('position', new BufferAttribute(pos, 3));
  out.setIndex(new BufferAttribute(index, 1));
  out.userData = { shape: 'box', sides: 4, triangles: index.length / 3, vertices: pos.length / 3 };
  return out;
}

/**
 * Unit cylinder without a bottom: x, z in [0, 1] (radius 0.5 around 0.5, 0.5), y in [0, 1].
 * Two rings and the cap centre, 2 * sides + 1 vertices and 3 * sides triangles. No normals:
 * the fragment stage derives them (flat for the cap, radial for the sides), so the side and
 * cap faces share the top ring and each column costs fewer vertex invocations.
 */
export function cylinderGeometry(sides = 12) {
  const S = Math.max(3, Math.round(sides));
  const V = 2 * S + 1;
  const pos = new Float32Array(V * 3);
  const put = (i, x, y, z) => pos.set([x, y, z], i * 3);
  for (let i = 0; i < S; i++) {
    const a = (2 * Math.PI * i) / S;
    // Four sides: an axis-aligned square (corners at 45 degrees) with the circle's area.
    const a0 = S === 4 ? a + Math.PI / 4 : a;
    const r = S === 4 ? 0.5 * Math.sqrt(Math.PI / 2) : 0.5;
    const x = 0.5 + r * Math.cos(a0);
    const z = 0.5 + r * Math.sin(a0);
    put(i, x, 0, z); // bottom ring
    put(S + i, x, 1, z); // top ring
  }
  put(2 * S, 0.5, 1, 0.5); // cap centre
  const index = new Uint32Array(9 * S);
  let k = 0;
  for (let i = 0; i < S; i++) {
    const j = (i + 1) % S;
    // Counter-clockwise seen from outside (outward normals).
    index[k++] = i; index[k++] = S + i; index[k++] = S + j;
    index[k++] = i; index[k++] = S + j; index[k++] = j;
    index[k++] = 2 * S; index[k++] = S + j; index[k++] = S + i;
  }
  const out = new InstancedBufferGeometry();
  out.setAttribute('position', new BufferAttribute(pos, 3));
  out.setIndex(new BufferAttribute(index, 1));
  out.userData = { shape: 'cylinder', sides: S, triangles: index.length / 3, vertices: V };
  return out;
}

export function columnGeometry(shape = 'cylinder', sides = 12) {
  return shape === 'box' ? boxGeometry() : cylinderGeometry(sides);
}

/**
 * A rectangle (and with cap a flat top) in billboard coordinates: x across the column
 * (0..1), y up (0..1), z along the direction to the camera (0..1; the rectangle at 0.5).
 */
export function cardGeometry(cap = true) {
  const pos = [0, 0, 0.5, 1, 0, 0.5, 0, 1, 0.5, 1, 1, 0.5];
  const index = [0, 1, 2, 2, 1, 3];
  if (cap) {
    pos.push(0, 1, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1);
    index.push(4, 6, 5, 5, 6, 7);
  }
  const out = new InstancedBufferGeometry();
  out.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  out.setIndex(new BufferAttribute(new Uint32Array(index), 1));
  out.userData = { shape: cap ? 'card' : 'flat', sides: 0, triangles: index.length / 3, vertices: pos.length / 3 };
  return out;
}

/** Two crossed rectangles in the footprint coordinates of cylinderGeometry (x, z 0..1, y 0..1). */
export function crossGeometry() {
  const pos = new Float32Array([
    0, 0, 0.5, 1, 0, 0.5, 0, 1, 0.5, 1, 1, 0.5,
    0.5, 0, 0, 0.5, 0, 1, 0.5, 1, 0, 0.5, 1, 1,
  ]);
  const index = new Uint32Array([0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7]);
  const out = new InstancedBufferGeometry();
  out.setAttribute('position', new BufferAttribute(pos, 3));
  out.setIndex(new BufferAttribute(index, 1));
  out.userData = { shape: 'cross', sides: 0, triangles: 4, vertices: 8 };
  return out;
}

/** Geometry of the far level for a far style and the cell shape. */
export function farGeometry(style, shape, sides) {
  if (style === 'card') return cardGeometry(true);
  if (style === 'flat') return cardGeometry(false);
  if (style === 'cross') return crossGeometry();
  // An oval fills its cell, so far away it becomes the whole cell, still shaded round: a
  // prism of the oval's area would leave a seam around every cell where the ground shows.
  if (shape === 'oval') return boxGeometry();
  return columnGeometry(shape, columnLevels(shape, sides).far);
}

/** Sides of the near and far levels of detail for a shape and the geo.cylinderSides setting. */
export function columnLevels(shape, sides) {
  if (shape === 'box') return { near: 4, far: 4 };
  const S = Math.max(3, Math.round(sides));
  return { near: S, far: Math.min(S, FAR_SIDES) };
}

/** The disc's radius cap after reading back how many cells it needed (Infinity: no cap). */
export function adaptCells(cap, asked, requested, needed, budget) {
  if (needed > budget) return Math.max(8, asked * Math.sqrt((FILL * budget) / needed));
  if (Number.isFinite(cap) && asked >= cap - 1e-6 && needed < GROW_BELOW * budget) {
    const next = asked * Math.min(GROW_MAX, Math.sqrt((FILL * budget) / Math.max(1, needed)));
    return next >= requested ? Infinity : next;
  }
  return cap;
}

export function createColumns({ renderer, atlas, shading, grid, maxBudget = 8000000, view = null }) {
  const U = shading.uniforms;
  const budgetCap = Math.max(1, maxBudget | 0);
  // shortcut: cards hold at most 4M cells (32 MB); they are frustum-limited, so a view needs far fewer.
  const cardCap = Math.min(budgetCap, 4000000);
  const tilesAttr = new StorageBufferAttribute(new Float32Array(MAX_COLUMN_TILES * 4), 4);
  const counterAttr = new StorageBufferAttribute(new Uint32Array(4), 1); // total, near, far, cards
  const instAttr = new StorageBufferAttribute(new Uint32Array(budgetCap * 2), 2);
  const cardAttr = new StorageBufferAttribute(new Uint32Array(cardCap * 2), 2);

  const uFocus = uniform(new Vector2());
  const uCardFocus = uniform(new Vector2()); // centre of the card disc, which holds the column disc
  const uEye = uniform(new Vector2());
  const uR2 = uniform(0);
  const uOut2 = uniform(0); // cards to here (at least uR2)
  const uNear2 = uniform(0);
  const uBudget = uniform(0, 'uint');
  const uCardBudget = uniform(0, 'uint');
  const uGap = uniform(0);
  const uWidth = uniform(1);
  // View side planes (n.p + d >= 0 inside), the direction toward the sun, the longest shadow
  // counted, and which levels cast shadows (near, far).
  const uPlanes = [0, 1, 2, 3].map(() => uniform(new Vector4()));
  const uSun = uniform(new Vector3(0, 1, 0));
  const uShadowMax = uniform(0);
  const uCasts = uniform(new Vector2());

  const tilesNode = storage(tilesAttr, 'vec4', MAX_COLUMN_TILES).toReadOnly();
  const counterAtomic = storage(counterAttr, 'uint', 4).toAtomic();
  const instWrite = storage(instAttr, 'uvec2', budgetCap);
  const instRead = storage(instAttr, 'uvec2', budgetCap).toReadOnly();
  const cardWrite = storage(cardAttr, 'uvec2', cardCap);
  const cardRead = storage(cardAttr, 'uvec2', cardCap).toReadOnly();

  // One level of detail: its own geometry, indirect arguments and mesh; it reads its instance
  // list from read at slot.
  function makeLevel(name, geometry, read, slot) {
    const args = new IndirectStorageBufferAttribute(new Uint32Array([geometry.index.count, 0, 0, 0, 0]), 1);
    const level = {
      name, geometry, args, argsNode: storage(args, 'uint', 5), indexCount: uniform(geometry.index.count, 'uint'),
      mesh: new Mesh(geometry, null), material: null, read, slot,
    };
    level.adopt = (g) => {
      g.setIndirect(args);
      // The indirect arguments decide what is drawn. three.js uses instanceCount only to skip
      // a draw at 0 and to count triangles in renderer.info, so it follows the last count
      // read back from the GPU (at least 1, which keeps the draw alive).
      g.instanceCount = Math.max(1, level.drawn || 0);
      level.indexCount.value = g.index.count;
    };
    level.adopt(geometry);
    level.mesh.name = 'TerrainColumns' + name;
    level.mesh.frustumCulled = false;
    level.mesh.castShadow = true;
    level.mesh.receiveShadow = true;
    return level;
  }
  const near = makeLevel('Near', columnGeometry('cylinder', 12), instRead, instanceIndex);
  // The far list fills the instance buffer from its end.
  const far = makeLevel('Far', columnGeometry('cylinder', FAR_SIDES), instRead, uint(budgetCap - 1).sub(instanceIndex));
  const card = makeLevel('Card', cardGeometry(true), cardRead, instanceIndex);
  const group = new Group();
  group.name = 'TerrainColumns';
  card.mesh.castShadow = false;
  group.add(near.mesh, far.mesh, card.mesh);
  group.visible = false;

  let append = null;
  let layout = -1;
  function buildAppend() {
    const atlasRead = atlas.readNode;
    append = Fn(() => {
      const ti = instanceIndex.div(uint(256));
      const ly = int(instanceIndex.mod(uint(256)));
      const T = tilesNode.element(ti);
      const slot = int(T.x);
      const col0 = int(T.y);
      const row0 = int(T.z);
      const rowBase = slot.mul(int(SLOT_CELLS)).add(ly.add(int(1)).mul(int(SLOT))).add(int(1));
      const row = row0.add(ly);
      const cz = float(row).add(0.5).mul(ROW_D).sub(uCardFocus.y);
      const cz2 = cz.mul(cz).toVar();
      // Whether a column at world (x, z) of height h, plus its shadow when casts is 1, can show.
      const shows = (x, z, h, casts) => {
        const s = min(select(uSun.y.greaterThan(0.02), h.div(uSun.y), uShadowMax), uShadowMax).mul(casts);
        const m = uWidth.mul(0.06).add(0.02);
        let ok = null;
        for (const p of uPlanes) {
          const b = p.x.mul(x).add(p.z.mul(z)).add(p.w);
          const reach = b.add(max(p.y.mul(h), 0)).add(max(s.mul(dot(p.xyz, uSun)).negate(), 0));
          const inside = reach.greaterThan(m.negate());
          ok = ok ? ok.and(inside) : inside;
        }
        return ok;
      };
      If(cz2.lessThan(uOut2), () => {
        Loop(256, ({ i }) => {
          const lx = int(i);
          const raw = atlasRead.element(rowBase.add(lx));
          If(raw.x.greaterThan(0), () => {
            const col = col0.add(lx);
            const wx = float(col).add(0.5).mul(COL_W);
            const wz = float(row).add(0.5).mul(ROW_D);
            const cx = wx.sub(uCardFocus.x);
            const out2 = cx.mul(cx).add(cz2).toVar();
            const d2 = wx.sub(uFocus.x).mul(wx.sub(uFocus.x)).add(wz.sub(uFocus.y).mul(wz.sub(uFocus.y))).toVar();
            const h = shading.heightOf(raw.x, float(row)).toVar();
            const ref = uvec2(uint(rowBase.add(lx)), uint(col).mul(uint(4096)).add(uint(row)));
            If(d2.lessThan(uR2), () => {
              const ex = wx.sub(uEye.x);
              const ez = wz.sub(uEye.y);
              const isNear = ex.mul(ex).add(ez.mul(ez)).lessThan(uNear2).toVar();
              If(shows(wx, wz, h, select(isNear, uCasts.x, uCasts.y)), () => {
                const t = atomicAdd(counterAtomic.element(0), uint(1)).toVar();
                If(t.lessThan(uBudget), () => {
                  If(isNear, () => {
                  const k = atomicAdd(counterAtomic.element(1), uint(1));
                  instWrite.element(k).assign(ref);
                }).Else(() => {
                  const k = atomicAdd(counterAtomic.element(2), uint(1));
                  instWrite.element(uint(budgetCap - 1).sub(k)).assign(ref);
                });
                });
              });
            }).ElseIf(out2.lessThan(uOut2).and(shows(wx, wz, h, float(0))), () => {
              const k = atomicAdd(counterAtomic.element(3), uint(1)).toVar();
              If(k.lessThan(uCardBudget), () => {
                cardWrite.element(k).assign(ref);
              });
            });
          });
        });
      });
    })().compute(256, [64]);
    append.name = 'terrainColumnsAppend';
  }
  const finalize = Fn(() => {
    // Index counts are written here too, so swapping shapes needs no buffer upload.
    near.argsNode.element(0).assign(near.indexCount);
    near.argsNode.element(1).assign(atomicLoad(counterAtomic.element(1)));
    far.argsNode.element(0).assign(far.indexCount);
    far.argsNode.element(1).assign(atomicLoad(counterAtomic.element(2)));
    card.argsNode.element(0).assign(card.indexCount);
    card.argsNode.element(1).assign(min(atomicLoad(counterAtomic.element(3)), uCardBudget));
  })().compute(1, [1]);
  finalize.name = 'terrainColumnsFinalize';

  function buildMaterial(shape, level, farStyle = 'prism') {
    // The far level's rectangles (card, flat, cross) are drawn from both sides and shaded
    // round from the camera; the prism and the near level keep their own faces. The card level
    // is always cards.
    let style = level === far && FAR_STYLES.includes(farStyle) ? farStyle : 'prism';
    if (level === card) style = 'card';
    const billboard = style === 'card' || style === 'flat';
    const m = new TerrainNodeMaterial();
    m.name = 'TerrainColumns' + level.name;
    m.fog = true;
    m.flatShading = true;
    m.side = style === 'prism' ? FrontSide : DoubleSide;
    const ref = level.read.element(level.slot);
    const raw = atlas.readNode.element(int(ref.x));
    // Footprint (world units): an oval or a box filling the cell, or a round cylinder as wide as
    // the cell (its narrower side, 64 blocks); geo.columnGap (0 by default) trims a margin and
    // geo.columnWidth (1) widens it past the cell.
    // shortcut: outside the sparse owner view (index.js heightAt), hover and picking hit the smooth surface, not a column widened by geo.columnWidth; give every view heightAt's column branch if wide columns become common there.
    const w = float(1).sub(uGap).mul(uWidth);
    const sx = w.mul(COL_W);
    const sz = shape === 'cylinder' ? sx : w.mul(ROW_D);
    // Owner layer: a column or card is at least OWNER_MIN_PX wide on screen, as a lit cell of the
    // heightfield is. With Flatten or Hide the rest the lit owners' columns stand far out,
    // where a cell is a pixel or two wide. view = {eye, pxPerUnit, perspective} (index.js).
    const widen = atlas.ownersOn && view;
    const grow = (col, row) => {
      const c = vec3(col.add(0.5).mul(COL_W), 0, row.add(0.5).mul(ROW_D));
      const dist = mix(float(1), length(c.sub(view.eye)), view.perspective);
      return clamp(dist.mul(OWNER_MIN_PX).div(view.pxPerUnit.mul(sx)), 1, max(float(1), float(OWNER_MAX_CELLS * COL_W).div(sx)));
    };
    // A card's half-width across the view and half-depth along it (t: unit (x, z) toward the
    // camera): the extent of the column's footprint, an ellipse or a box, in those directions.
    const cardHalf = (t) => {
      const A = sx.mul(0.5);
      const B = sz.mul(0.5);
      if (shape === 'box') return vec2(A.mul(abs(t.y)).add(B.mul(abs(t.x))).mul(CARD_OVERLAP), A.mul(abs(t.x)).add(B.mul(abs(t.y))));
      return vec2(sqrt(A.mul(A).mul(t.y.mul(t.y)).add(B.mul(B).mul(t.x.mul(t.x)))).mul(CARD_OVERLAP),
        sqrt(A.mul(A).mul(t.x.mul(t.x)).add(B.mul(B).mul(t.y.mul(t.y)))));
    };
    m.positionNode = Fn(() => {
      const r = level.read.element(level.slot);
      const v = atlas.readNode.element(int(r.x));
      const col = r.y.div(uint(4096));
      const row = r.y.mod(uint(4096));
      const h = shading.heightOf(v.x, float(row));
      const p = positionGeometry;
      const g = widen ? grow(float(col), float(row)).toVar() : float(1);
      if (billboard) {
        // Turned about the column's axis to face the camera (in the shadow pass, the light).
        const cxW = float(col).add(0.5).mul(COL_W);
        const czW = float(row).add(0.5).mul(ROW_D);
        const d = vec2(cameraPosition.x.sub(cxW), cameraPosition.z.sub(czW));
        const t = d.div(max(length(d), 1e-4));
        const half = cardHalf(t);
        const a = p.x.sub(0.5).mul(half.x.mul(2)).mul(g);
        const b = p.z.sub(0.5).mul(half.y.mul(2)).mul(g);
        return vec3(cxW.add(t.y.mul(a)).add(t.x.mul(b)), p.y.mul(h), czW.sub(t.x.mul(a)).add(t.y.mul(b)));
      }
      const x0 = float(col).add(0.5).mul(COL_W).sub(sx.mul(g).mul(0.5));
      const z0 = float(row).add(0.5).mul(ROW_D).sub(sz.mul(g).mul(0.5));
      return vec3(x0.add(p.x.mul(sx).mul(g)), p.y.mul(h), z0.add(p.z.mul(sz).mul(g)));
    })();
    const fRaw = varying(raw, 'vColRaw');
    fRaw.setInterpolation('flat');
    const fRow = varying(float(ref.y.mod(uint(4096))), 'vColRow');
    fRow.setInterpolation('flat');
    const fCol = varying(float(ref.y.div(uint(4096))), 'vColCol');
    fCol.setInterpolation('flat');
    const fGrow = widen ? varying(grow(float(ref.y.div(uint(4096))), float(ref.y.mod(uint(4096)))), 'vColGrow') : float(1);
    if (widen) fGrow.setInterpolation('flat');
    // One palette colour per column, looked up per vertex instead of per pixel.
    const colV = varying(shading.cellColor(raw.w, float(ref.y.mod(uint(4096)))), 'vColColor');
    colV.setInterpolation('flat');
    const hV = varying(shading.heightOf(raw.x, float(ref.y.mod(uint(4096)))), 'vColHeight');
    hV.setInterpolation('flat');
    const count = varying(float(atlas.countReadNode.element(int(ref.x))), 'vColCount');
    count.setInterpolation('flat');
    // Normalised height makes exactly N layers whatever the height measure/curve.
    // Only the N-1 internal boundaries are drawn; a single UTXO stays one solid coin.
    const layer = varying(positionGeometry.y, 'vColLayer').mul(count);
    const boundary = round(layer);
    const fw = max(fwidth(layer), 1e-5);
    // Keep boundaries hairline-thin even when a single layer fills the screen.
    const width = min(float(0.035), fw.mul(0.8));
    const seam = float(1).sub(smoothstep(width.sub(fw.mul(0.5)), width.add(fw.mul(0.5)), abs(layer.sub(boundary))));
    const internal = boundary.greaterThanEqual(1).and(boundary.lessThan(count));
    // Fade when layers are under 2-5 pixels tall. Never replace N with a smaller count.
    const fade = float(1).sub(smoothstep(0.2, 0.5, fw));
    // Side or cap: the faces are exactly vertical or horizontal, so the screen-space facet
    // normal in world space tells them apart.
    const wp = positionWorld;
    const facet = dFdx(wp).cross(dFdy(wp));
    const side = select(abs(facet.y).lessThan(length(facet).mul(0.5)), float(1), float(0));
    const groove = select(internal, seam.mul(fade).mul(side), float(0));
    let col = vec3(colV).mul(float(1).sub(groove.mul(0.5)));
    let rimK = null;
    let lift = null;
    if (atlas.ownersOn) {
      // Owner layer: near columns colour their top 'owned' layers (and the cap when any output
      // is owned) in the entity's colour; far columns, too thin for layers, the whole column.
      // Everything else dims; heat (spend flashes) stays.
      const own = atlas.ownerAtIndex(int(ref.x));
      const code = varying(own.code, 'vColOwnerCode');
      code.setInterpolation('flat');
      const owned = varying(own.count, 'vColOwned');
      owned.setInterpolation('flat');
      const held = level === near
        ? owned.greaterThan(0.5).and(layer.greaterThanEqual(count.sub(owned)))
        : code.greaterThan(0.5);
      const oc = shading.ownerColor(code);
      col = select(held, oc.mul(float(1).sub(groove.mul(0.5))), col.mul(U.ownersDim));
      rimK = select(held, float(1), U.ownersDim);
      m.specularDimNode = rimK;
      lift = select(held, oc.mul(OWNER_LIFT), vec3(0, 0, 0));
    }
    let sideN = normalize(facet); // world normal of a side face (the lift's edge fade)
    if (style !== 'prism') {
      // Round shading on flat rectangles: the normal turns across the column as on a cylinder
      // seen from the camera (u = -1 at its left edge, 0 in the middle, 1 at its right edge).
      const cx = round(fCol).add(0.5).mul(COL_W);
      const cz = round(fRow).add(0.5).mul(ROW_D);
      const d = vec2(cameraPosition.x.sub(cx), cameraPosition.z.sub(cz));
      const t = d.div(max(length(d), 1e-4));
      const r = vec2(t.y, t.x.negate());
      const u = clamp(dot(vec2(wp.x.sub(cx), wp.z.sub(cz)), r).div((billboard ? cardHalf(t).x : sx.mul(0.5)).mul(fGrow)), -1, 1);
      const s = sqrt(max(float(1).sub(u.mul(u)), 0));
      const round3 = normalize(vec3(r.x.mul(u).add(t.x.mul(s)), 0, r.y.mul(u).add(t.y.mul(s))));
      sideN = round3;
      m.normalNode = select(side.greaterThan(0.5), transformNormalToView(round3), normalView);
    } else if (shape !== 'box') {
      // Smooth sides: the gradient of the (elliptic) cross-section at this point; the cap keeps
      // the flat facet normal.
      const cx = round(fCol).add(0.5).mul(COL_W);
      const cz = round(fRow).add(0.5).mul(ROW_D);
      const radial = normalize(vec3(wp.x.sub(cx).div(sx.mul(sx)), 0, wp.z.sub(cz).div(sz.mul(sz))));
      sideN = radial;
      m.normalNode = select(side.greaterThan(0.5), transformNormalToView(radial), normalView);
    }
    const below = max(hV.sub(wp.y), 0);
    let ownShade = null;
    if (lift) {
      const toCam = normalize(vec2(cameraPosition.x.sub(wp.x), cameraPosition.z.sub(wp.z)));
      const facing = abs(dot(vec2(sideN.x, sideN.z), toCam));
      const rise = clamp(float(1).sub(below.div(max(hV, 1e-4))), 0, 1);
      ownShade = ownerShade(rise, facing, side); // heightfield.js: dark foot, round side
      lift = lift.mul(ownShade);
    }
    const top = float(1).sub(smoothstep(0, max(hV.mul(HEAT_TOP), 1e-4), below));
    const heatShape = mix(float(1), mix(float(HEAT_SIDE), float(1), top), side);
    const heat = shading.heatEmissive(fRaw.y, fRaw.z, wp.x).mul(heatShape);
    const glow = shading.edgeGlow(wp.x);
    m.colorNode = vec4(col.mul(U.albedo), 1);
    let emissive = (ownShade ? col.mul(U.emissive).mul(ownShade) : col.mul(U.emissive)).add(col.mul(glow)).add(heat).add(rimK ? shading.rimTerm(normalView).mul(rimK) : shading.rimTerm(normalView));
    if (lift) emissive = emissive.add(lift);
    m.emissiveNode = emissive;
    m.roughnessNode = U.roughness;
    m.metalnessNode = U.metalness;
    return m;
  }

  const state = { tiles: 0, candidates: 0, key: '', needed: 0, drawn: 0, near: 0, far: 0, readPending: false,
    dispatches: 0, radiusCells: 0, effectiveCells: 0, budgetCells: Infinity, enabled: false, shape: 'cylinder',
    sides: 12, farSides: FAR_SIDES, farStyle: 'prism', farShadows: true, budget: 0,
    trianglesPerColumn: near.geometry.userData.triangles, trianglesFar: far.geometry.userData.triangles,
    cards: 0, cardsNeeded: 0, cardRequested: 0, cardCells: 0, cardBudgetCells: Infinity, trianglesCard: card.geometry.userData.triangles };
  let built = { shape: 'cylinder', near: 12, far: FAR_SIDES, farStyle: 'prism' };

  function setMaterials() {
    for (const level of [near, far, card]) {
      if (level.material) level.material.dispose();
      level.material = buildMaterial(built.shape, level, built.farStyle);
      level.mesh.material = level.material;
    }
  }

  function ensureBuilt(shape, sides, farStyle) {
    const want = columnLevels(shape, sides);
    if (shape !== built.shape || want.near !== built.near || want.far !== built.far || farStyle !== built.farStyle) {
      // Same instance list and indirect buffers; only the meshes and the materials change.
      for (const [level, make] of [[near, () => columnGeometry(shape, want.near)], [far, () => farGeometry(farStyle, shape, sides)]]) {
        const g = make();
        level.adopt(g);
        level.mesh.geometry = g;
        level.geometry.dispose();
        level.geometry = g;
      }
      const materialsChanged = shape !== built.shape || farStyle !== built.farStyle;
      built = { shape, near: want.near, far: want.far, farStyle };
      Object.assign(state, { shape, sides: want.near, farSides: want.far, farStyle, trianglesPerColumn: near.geometry.userData.triangles,
        trianglesFar: far.geometry.userData.triangles, key: '' }); // key '' rewrites the indirect arguments
      if (materialsChanged && append) setMaterials();
    }
    if (append === null || layout !== atlas.layoutVersion) {
      buildAppend();
      setMaterials();
      layout = atlas.layoutVersion;
    }
  }

  /**
   * Rebuilds the instance list when needed. focus: [x, z] world (the disc centre, which may lie
   * outside the landscape); radiusCells: disc radius in L0 column widths (0 = no columns);
   * nearCells: radius of the full-detail cylinders around eye ([x, z], default focus); shape:
   * 'cylinder' | 'oval' | 'box'; sides: cylinder sides; farStyle: one of FAR_STYLES; farShadows:
   * whether the far level casts shadows; cardCells: radius of the card ring around the disc
   * (L0 column widths; at most radiusCells draws none) around cardFocus ([x, z], default focus;
   * its disc must hold the column disc; the cards cast no shadows, the heightfield under them does);
   * planes: the view's side planes (16 numbers, [nx, ny, nz, d] each, inside where n.p + d >= 0;
   * null lists off-screen cells too); sun: unit vector toward the sun while shadows are cast, or null.
   */
  function update({ enabled, focus, eye = focus, radiusCells, nearCells = Infinity, budget, gap, width = 1, dataVersion, shape = 'cylinder',
    sides = 12, farStyle = 'prism', farShadows = true, cardCells = 0, cardFocus = focus, planes = null, sun = null }) {
    uGap.value = gap;
    uWidth.value = width;
    state.enabled = !!enabled;
    if (!enabled) {
      group.visible = false;
      U.columnFocus.value.set(0, 0, 0);
      U.columnInner.value.set(0, 0, 0);
      state.key = '';
      return;
    }
    ensureBuilt(COLUMN_SHAPES.includes(shape) ? shape : 'cylinder', sides, FAR_STYLES.includes(farStyle) ? farStyle : 'prism');
    far.mesh.castShadow = farShadows !== false;
    state.farShadows = far.mesh.castShadow;
    state.budget = Math.min(budget, budgetCap);
    // The requested radius follows the camera; budgetCells is the radius the instance budget
    // allows, learned from the counter read back after each rebuild.
    state.radiusCells = Math.max(0, radiusCells);
    state.effectiveCells = Math.min(state.radiusCells, state.budgetCells);
    // The cards have their own budget (the same size, in their own buffer) and radius cap.
    state.cardRequested = Math.max(0, cardCells);
    state.cardCells = Math.max(state.effectiveCells, Math.min(state.cardRequested, state.cardBudgetCells));
    const R = state.effectiveCells * COL_W;
    const Rn = Math.min(state.effectiveCells, Math.max(0, nearCells)) * COL_W;
    const Rout = state.cardCells * COL_W;
    U.columnFocus.value.set(cardFocus[0], cardFocus[1], Rout);
    U.columnInner.value.set(focus[0], focus[1], R);
    if (!(Rout > 0)) {
      group.visible = false;
      state.tiles = 0;
      state.drawn = 0;
      state.cards = 0;
      return;
    }
    const L0 = grid.levels[0];
    const c0 = Math.max(0, Math.floor(Math.floor((cardFocus[0] - Rout) / COL_W) / 256));
    const c1 = Math.min(L0.tilesX - 1, Math.floor(Math.floor((cardFocus[0] + Rout) / COL_W) / 256));
    const r0 = Math.max(0, Math.floor(Math.floor((cardFocus[1] - Rout) / ROW_D) / 256));
    const r1 = Math.min(L0.tilesY - 1, Math.floor(Math.floor((cardFocus[1] + Rout) / ROW_D) / 256));
    const T = tilesAttr.array;
    let n = 0;
    let ids = '';
    for (let ty = r0; ty <= r1 && n < MAX_COLUMN_TILES; ty++) {
      for (let tx = c0; tx <= c1 && n < MAX_COLUMN_TILES; tx++) {
        const id = L0.firstTile + ty * L0.tilesX + tx;
        const s = atlas.slotOf(id);
        if (s < 0) continue;
        const t = tileInfo(grid, id);
        const x0 = t.col0 * COL_W;
        const x1 = (t.col0 + t.cols) * COL_W;
        const z0 = t.row0 * ROW_D;
        const z1 = (t.row0 + t.rows) * ROW_D;
        const dx = Math.max(x0 - cardFocus[0], 0, cardFocus[0] - x1);
        const dz = Math.max(z0 - cardFocus[1], 0, cardFocus[1] - z1);
        if (dx * dx + dz * dz >= Rout * Rout) continue;
        T[n * 4] = s;
        T[n * 4 + 1] = t.col0;
        T[n * 4 + 2] = t.row0;
        T[n * 4 + 3] = id;
        ids += id + ',';
        n++;
      }
    }
    state.tiles = n;
    group.visible = n > 0;
    if (!n) {
      state.drawn = 0;
      state.cards = 0;
      return;
    }
    const key = ids + '|' + focus[0].toFixed(3) + ',' + focus[1].toFixed(3) + '|' + cardFocus[0].toFixed(3) + ',' + cardFocus[1].toFixed(3) + '|' + eye[0].toFixed(3) + ',' + eye[1].toFixed(3) +
      '|' + R.toFixed(3) + '|' + Rn.toFixed(3) + '|' + Rout.toFixed(3) + '|' + budget + '|' + dataVersion +
      '|' + (planes ? Array.from(planes.slice(0, 16), (v) => v.toFixed(4)).join() : '') + '|' + (sun ? sun.map((v) => v.toFixed(3)).join() : '') +
      '|' + far.mesh.castShadow + '|' + width;
    if (key === state.key) return;
    state.key = key;
    tilesAttr.clearUpdateRanges();
    tilesAttr.addUpdateRange(0, n * 4);
    tilesAttr.needsUpdate = true;
    counterAttr.array.fill(0);
    counterAttr.needsUpdate = true;
    uR2.value = R * R;
    uOut2.value = Rout * Rout;
    uNear2.value = Rn * Rn;
    uBudget.value = Math.min(budget, budgetCap);
    uCardBudget.value = Math.min(budget, cardCap);
    uFocus.value.set(focus[0], focus[1]);
    uCardFocus.value.set(cardFocus[0], cardFocus[1]);
    uEye.value.set(eye[0], eye[1]);
    uPlanes.forEach((u, i) => (planes ? u.value.fromArray(planes, i * 4) : u.value.set(0, 0, 0, 1)));
    uSun.value.set(...(sun || [0, 1, 0]));
    uShadowMax.value = sun ? 2 * Rout : 0;
    uCasts.value.set(sun ? 1 : 0, sun && far.mesh.castShadow ? 1 : 0);
    append.count = n * 256;
    state.candidates = n * 65536;
    renderer.compute(append);
    renderer.compute(finalize);
    state.dispatches++;
    if (!state.readPending && renderer.getArrayBufferAsync) {
      state.readPending = true;
      const b = Math.min(budget, budgetCap);
      const cb = Math.min(budget, cardCap);
      const asked = state.effectiveCells;
      const requested = state.radiusCells;
      const askedCards = state.cardCells;
      const requestedCards = state.cardRequested;
      const dispatch = state.dispatches;
      renderer.getArrayBufferAsync(counterAttr).then((buf) => {
        const c = new Uint32Array(buf);
        const needed = c[0];
        state.needed = needed;
        state.near = c[1];
        state.far = c[2];
        state.cardsNeeded = c[3];
        state.cards = Math.min(c[3], cb);
        near.drawn = c[1];
        far.drawn = c[2];
        card.drawn = state.cards;
        near.mesh.geometry.instanceCount = Math.max(1, c[1]);
        far.mesh.geometry.instanceCount = Math.max(1, c[2]);
        card.mesh.geometry.instanceCount = Math.max(1, state.cards);
        state.drawn = Math.min(needed, b);
        // Keep every masked cell covered: shrink when over budget; while the budget limits the
        // disc and leaves room, grow it back toward FILL of the budget. Columns are not spread
        // evenly (the disc runs past the landscape's edges), so each step uses the measured count
        // and growth is capped per step; the next rebuild measures again. The card ring does the
        // same with its outer radius (its count covers the ring only, so this is conservative).
        state.budgetCells = adaptCells(state.budgetCells, asked, requested, needed, b);
        if (requestedCards > asked) state.cardBudgetCells = adaptCells(state.cardBudgetCells, askedCards, requestedCards, c[3], cb);
        // Rebuilt while this count was read: rebuild once more so the latest disc is measured.
        if (dispatch !== state.dispatches) state.key = '';
        state.readPending = false;
      }).catch(() => { state.readPending = false; });
    }
  }

  function dispose() {
    near.geometry.dispose();
    far.geometry.dispose();
    card.geometry.dispose();
    near.material?.dispose();
    far.material?.dispose();
    card.material?.dispose();
  }

  return { mesh: group, update, state, dispose, budgetCap };
}
