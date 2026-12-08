// Heightfield patches for the landscape terrain (landscape/SPEC.md §6).
//
// One instanced patch geometry covers 64 x 64 cells of a tile; every drawn patch is an
// instance with per-instance tile data. The vertex stage reads cell values from the atlas
// and applies the height curve; the fragment stage looks up the exact cell colour.
//
// Smooth mode: vertices on cell centres (u = 0..64 per patch, the last one on the next
// patch's first cell), optional subdivision 2/4 with nearest/bilinear/bicubic smoothing.
// Stepped mode: two vertices per cell edge give flat cell tops joined by vertical walls.
// Skirts hang from every patch edge to hide cracks between levels.
// Whale band (geo.steppedWhales): a stepped mesh draws the whale rows and the smooth meshes
// the rest; each keeps its side of the band edge (mode.band 'in' / 'out').
// On the whale band, a cell narrower than WHALE_MIN_PX on screen is widened (up to
// WHALE_MAX_GROW times its width), so a distant spike stays a solid line instead of breaking
// into dots. Each shared cell boundary moves away from the taller of its two cells, so walls
// stay vertical and the surface stays closed.
import {
  InstancedBufferGeometry, InstancedBufferAttribute, BufferAttribute, Float32BufferAttribute,
  Mesh, MeshStandardNodeMaterial, DynamicDrawUsage,
} from 'three/webgpu';
import {
  Fn, float, int, vec2, vec3, vec4, floor, ceil, min, max, abs, dot, clamp, select, mix, step, smoothstep, normalize, length, fwidth, varying, varyingProperty,
  positionGeometry, positionLocal, positionPrevious, instancedBufferAttribute, transformNormalToView,
  normalView, normalWorldGeometry, positionWorld, cameraPosition, specularColor, specularColorBlended, specularF90,
} from 'three/tsl';
import { PATCH_CELLS } from './lod.js';

export const MAX_PATCH_INSTANCES = 400 * 16;
/** World depth of one level-0 amount row. */
const ROW_Z = 0.1;
/** The stepped side keeps fragments this far past the band edge, so the wall on the edge stays. */
const BAND_EPS = 0.002;
/** Minimum on-screen width (px) of an occupied whale cell. */
export const WHALE_MIN_PX = 1.5;
/** Largest widening of a whale cell (times its width). */
export const WHALE_MAX_GROW = 3;
/** Owner layer: emissive lift of a cell held by a shown entity, so it glows in lit looks too. */
export const OWNER_LIFT = 0.6;
/**
 * Owner layer: share of a lit cell's or column's own glow (emissive strength and the lift) left
 * at its foot and at the two edges of its side seen from the camera. That glow is the same light
 * everywhere, so a crowd of lit columns or spikes merged into one flat area; fading it gives
 * each a bright top, a dark foot and a round side.
 */
export const OWNER_FOOT = 0.15;
export const OWNER_EDGE = 0.2;
/** rise: 0 at the foot, 1 at the top; facing: 0 at a side's edge, 1 where it faces the camera; side: 0 on a top, 1 on a side. */
export const ownerShade = (rise, facing, side) => mix(float(OWNER_FOOT), float(1), rise).mul(mix(float(1), mix(float(OWNER_EDGE), float(1), facing), side));
/**
 * Owner layer: least on-screen width (px) of a lit cell. A narrower one also colours its
 * neighbours out to this width, at most one cell each way, so a sparse owner's cells stay
 * visible at every detail level instead of thinning to dots under a pixel as the camera nears.
 * A smooth surface is lit down the whole slope of a lit cell, half a cell each way, whatever
 * its size: its peak alone is a needle when seen from above.
 */
export const OWNER_MIN_PX = 4;

/**
 * World z where the whale band ends at a level: the far edge of the cell that holds the last
 * whale row (L0 row whiteRow), so the edge falls on a cell boundary at every level.
 * rowScale = 2^rowShift of the level; whiteRow < 0 gives 0 (no band).
 */
export function whaleBandEnd(whiteRow, rowScale) {
  if (!(whiteRow >= 0)) return 0;
  return Math.ceil((whiteRow + 1) / rowScale) * rowScale * ROW_Z;
}

/** Material that keeps velocity correct for displaced vertices (previous = current). */
export class TerrainNodeMaterial extends MeshStandardNodeMaterial {
  static get type() {
    return 'TerrainNodeMaterial';
  }
  setupPosition(builder) {
    const p = super.setupPosition(builder);
    if (builder.needsPreviousData()) positionPrevious.assign(positionLocal);
    return p;
  }
  /**
   * Owner layer: factor (float node) on the surface's reflection of the sun, which does not
   * depend on its colour, so a dimmed cell would keep a sun-coloured sheen at 0 brightness.
   */
  specularDimNode = null;
  setupSpecular() {
    super.setupSpecular();
    const k = this.specularDimNode;
    if (k) for (const s of [specularColor, specularColorBlended, specularF90]) s.assign(s.mul(k));
  }
}

/** Per-instance attribute arrays (shared by all geometry variants). */
export function createPatchInstances(capacity = MAX_PATCH_INSTANCES) {
  const make = () => {
    const a = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    a.setUsage(DynamicDrawUsage);
    return a;
  };
  return { capacity, a: make(), b: make(), c: make(), d: make(), count: 0 };
}

/** Patch geometry. position = (gx, skirt flag, gz) with gx/gz vertex indices. */
export function buildPatchGeometry({ sub = 1, stepped = false, cells = PATCH_CELLS }) {
  const n = stepped ? 2 * cells + 1 : cells * sub + 1;
  const surface = n * n;
  const ring = 4 * n;
  const pos = new Float32Array((surface + ring) * 3);
  let k = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      pos[k++] = i;
      pos[k++] = 0;
      pos[k++] = j;
    }
  }
  // Skirt ring: copies of the four edges with the skirt flag set.
  const edge = [];
  const sideStart = [];
  for (let s = 0; s < 4; s++) {
    sideStart.push(surface + s * n);
    for (let t = 0; t < n; t++) {
      let i;
      let j;
      if (s === 0) { i = 0; j = t; } // x min
      else if (s === 1) { i = n - 1; j = t; } // x max
      else if (s === 2) { i = t; j = 0; } // z min
      else { i = t; j = n - 1; } // z max
      edge.push(j * n + i);
      pos[k++] = i;
      pos[k++] = 1;
      pos[k++] = j;
    }
  }
  const quads = (n - 1) * (n - 1) + 4 * (n - 1);
  const index = new Uint32Array(quads * 6);
  let q = 0;
  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const a = j * n + i;
      const b = j * n + i + 1;
      const c = (j + 1) * n + i;
      const d = (j + 1) * n + i + 1;
      index[q++] = a; index[q++] = c; index[q++] = b;
      index[q++] = b; index[q++] = c; index[q++] = d;
    }
  }
  for (let s = 0; s < 4; s++) {
    for (let t = 0; t < n - 1; t++) {
      const e0 = edge[s * n + t];
      const e1 = edge[s * n + t + 1];
      const s0 = sideStart[s] + t;
      const s1 = sideStart[s] + t + 1;
      // Outward winding: x min and z max share one orientation, x max and z min the other.
      if (s === 0 || s === 3) {
        index[q++] = e0; index[q++] = s0; index[q++] = e1;
        index[q++] = e1; index[q++] = s0; index[q++] = s1;
      } else {
        index[q++] = e0; index[q++] = e1; index[q++] = s0;
        index[q++] = e1; index[q++] = s1; index[q++] = s0;
      }
    }
  }
  const g = new InstancedBufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  if (!stepped) {
    const nrm = new Float32Array((surface + ring) * 3);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    g.setAttribute('normal', new Float32BufferAttribute(nrm, 3));
  }
  g.setIndex(new BufferAttribute(index, 1));
  g.instanceCount = 0;
  g.userData = { sub, stepped, n, triangles: quads * 2 };
  return g;
}

/**
 * Builds the terrain material for a mode.
 * mode: {stepped, sub, smoothing: 'none'|'bilinear'|'bicubic', columns, band: null|'in'|'out'}
 * band 'in' keeps the whale band (z up to whaleBandEnd), 'out' the rest.
 * view: {eye (vec3 uniform), pxPerUnit (pixels per world unit at distance 1, or per world
 * unit for an orthographic camera), perspective (1 or 0)}; used by the whale band's minimum width.
 */
export function buildTerrainMaterial({ atlas, shading, instances, mode, view = null }) {
  const U = shading.uniforms;
  const I0 = int(0);
  const I1 = int(1);
  const I256 = int(256);
  const iA = instancedBufferAttribute(instances.a); // slot, local col0, local row0, rowScale (2^rowShift)
  const iB = instancedBufferAttribute(instances.b); // tile col0, tile row0, cell width, cell depth (world)
  const iC = instancedBufferAttribute(instances.c); // tile id, tilesX, tx, ty
  const iD = instancedBufferAttribute(instances.d); // tilesY, level, tile cols, tile rows (cells inside the grid)
  const sub = mode.stepped ? 1 : mode.sub;

  // Cell fetch within the own slot (local coordinates clamped to the border, -1..256).
  const fetchOwn = (slot, ix, iy) => atlas.fetch(slot, clamp(ix, int(-1), I256).add(I1), clamp(iy, int(-1), I256).add(I1));
  // Cell fetch that may reach one cell beyond the +x/+z border (257): neighbour via page table.
  const fetchAny = (slot, ix, iy) => {
    const tileIdN = int(iC.x);
    const tilesX = int(iC.y);
    const tx = int(iC.z);
    const ty = int(iC.w);
    const tilesY = int(iD.x);
    const ox = ix.greaterThan(I256);
    const oy = iy.greaterThan(I256);
    const dx = select(ox, I1, I0);
    const dy = select(oy, I1, I0);
    const valid = ox.or(oy).and(tx.add(dx).lessThan(tilesX)).and(ty.add(dy).lessThan(tilesY));
    const nid = clamp(tileIdN.add(dx).add(dy.mul(tilesX)), I0, int(atlas.grid.tiles - 1));
    const ps = select(valid, int(atlas.page(nid)), int(-1));
    const useN = ps.greaterThanEqual(I0);
    const s = select(useN, ps, slot);
    const sx = select(useN, ix.sub(dx.mul(I256)).add(I1), min(ix, I256).add(I1));
    const sy = select(useN, iy.sub(dy.mul(I256)).add(I1), min(iy, I256).add(I1));
    return atlas.fetch(s, sx, sy);
  };

  const material = new TerrainNodeMaterial();
  material.name = 'TerrainMaterial';
  material.fog = true;
  material.flatShading = !!mode.stepped;

  const vCell = varyingProperty('vec2', 'vTerrainCell');
  const vNormal = varyingProperty('vec3', 'vTerrainNormal');

  // ---- vertex (one graph; writes the varyings as side effects) ---------------------------
  material.positionNode = Fn(() => {
    const slot = int(iA.x);
    const lc0 = iA.y;
    const lr0 = iA.z;
    const rowScale = iA.w;
    const tc0 = iB.x;
    const tr0 = iB.y;
    const cw = iB.z;
    const ch = iB.w;
    const gx = positionGeometry.x;
    const gz = positionGeometry.z;
    const colsT = iD.z;
    const rowsT = iD.w;
    const isSkirt = positionGeometry.y.greaterThan(0.5).and(U.skirt.greaterThan(0.5));
    // Flatten or Hide the rest: a level 0 cell that stands as a column (the fragment mask's test)
    // is flat here. The smooth surface would otherwise climb its flat neighbours' halves to it,
    // a ramp to half the column's height all round its foot.
    const column = (ix, iy) => {
      const dx = tc0.add(float(ix)).add(0.5).mul(cw).sub(U.columnFocus.x);
      const dz = tr0.add(float(iy)).add(0.5).mul(ch).sub(U.columnFocus.y);
      return U.ownersFlat.mul(step(iD.y, 0.5)).mul(step(dx.mul(dx).add(dz.mul(dz)), U.columnFocus.z.mul(U.columnFocus.z)));
    };
    const H = (ix, iy, any = false) => {
      const raw = any ? fetchAny(slot, ix, iy) : fetchOwn(slot, ix, iy);
      const h = shading.heightOf(raw.x, tr0.add(float(iy)).mul(rowScale));
      return (mode.columns && atlas.ownersOn ? h.mul(float(1).sub(column(ix, iy))) : h).toVar();
    };
    let height;
    let px;
    let pz;
    if (mode.stepped) {
      // Cell boundaries clamp to the grid edge; the cell just outside reads 0, closing the
      // last prism with a wall.
      const bx = min(floor(gx.add(1).mul(0.5)), colsT.sub(lc0));
      const bz = min(floor(gz.add(1).mul(0.5)), rowsT.sub(lr0));
      const cx = min(floor(gx.mul(0.5)), colsT.sub(lc0));
      const cz = min(floor(gz.mul(0.5)), rowsT.sub(lr0));
      height = H(int(lc0.add(cx)), int(lr0.add(cz)));
      px = tc0.add(lc0).add(bx).mul(cw);
      pz = tr0.add(lr0).add(bz).mul(ch);
      vCell.assign(vec2(lc0.add(bx), lr0.add(bz)));
      if (mode.band === 'in' && view) {
        // The boundary this vertex sits on separates its cell from the neighbour on side s
        // (+1 for a right/front edge, -1 for a left/back edge). Ties go to the left/back cell.
        const shift = (hN, s, nc, nr, size) => {
          const selfTaller = height.greaterThan(hN).or(height.equal(hN).and(s.greaterThan(0)));
          const wx = tc0.add(lc0).add(select(selfTaller, cx, nc)).add(0.5).mul(cw);
          const wz = tr0.add(lr0).add(select(selfTaller, cz, nr)).add(0.5).mul(ch);
          const dist = select(view.perspective.greaterThan(0.5), length(vec3(wx, 0, wz).sub(view.eye)), float(1)).max(1e-3);
          const grow = clamp(dist.mul(WHALE_MIN_PX).div(view.pxPerUnit.mul(size)), 1, WHALE_MAX_GROW);
          const amount = select(max(height, hN).greaterThan(0), grow.sub(1).mul(0.5).mul(size), float(0));
          return select(selfTaller, s, s.negate()).mul(amount);
        };
        const sx = select(bx.greaterThan(cx), float(1), float(-1));
        const sz = select(bz.greaterThan(cz), float(1), float(-1));
        const hx = H(int(lc0.add(cx).add(sx)), int(lr0.add(cz)));
        const hz = H(int(lc0.add(cx)), int(lr0.add(cz).add(sz)));
        px = px.add(shift(hx, sx, cx.add(sx), cz, cw));
        pz = pz.add(shift(hz, sz, cx, cz.add(sz), ch));
      }
    } else {
      // Vertices beyond the grid edge collapse onto it (no ground strip past the landscape).
      const uu = min(lc0.add(gx.div(sub)), colsT.sub(0.5));
      const vv = min(lr0.add(gz.div(sub)), rowsT.sub(0.5));
      px = tc0.add(uu).add(0.5).mul(cw);
      pz = tr0.add(vv).add(0.5).mul(ch);
      vCell.assign(vec2(uu.add(0.5), vv.add(0.5)));
      let dhdu;
      let dhdv;
      if (sub === 1) {
        const ci = int(uu);
        const cj = int(vv);
        height = H(ci, cj);
        dhdu = H(ci.add(I1), cj, true).sub(H(ci.sub(I1), cj)).mul(0.5);
        dhdv = H(ci, cj.add(I1), true).sub(H(ci, cj.sub(I1))).mul(0.5);
      } else {
        const i0 = int(min(floor(uu), 255));
        const j0 = int(min(floor(vv), 255));
        const fx = uu.sub(float(i0));
        const fy = vv.sub(float(j0));
        const h = [];
        for (let b = -1; b <= 2; b++) {
          const rowH = [];
          for (let a = -1; a <= 2; a++) {
            const corner = (a === -1 || a === 2) && (b === -1 || b === 2);
            if (mode.smoothing !== 'bicubic' && corner) {
              rowH.push(null); // corners are not needed by central differences
              continue;
            }
            rowH.push(H(i0.add(int(a)), j0.add(int(b)), a === 2 || b === 2));
          }
          h.push(rowH);
        }
        const at = (a, b) => h[b + 1][a + 1];
        const gU = (a, b) => at(a + 1, b).sub(at(a - 1, b)).mul(0.5);
        const gV = (a, b) => at(a, b + 1).sub(at(a, b - 1)).mul(0.5);
        if (mode.smoothing === 'bicubic') {
          const w = (t) => {
            const t2 = t.mul(t);
            const t3 = t2.mul(t);
            return [
              t3.negate().add(t2.mul(2)).sub(t).mul(0.5),
              t3.mul(3).sub(t2.mul(5)).add(2).mul(0.5),
              t3.mul(-3).add(t2.mul(4)).add(t).mul(0.5),
              t3.sub(t2).mul(0.5),
            ];
          };
          const dw = (t) => {
            const t2 = t.mul(t);
            return [
              t2.mul(-3).add(t.mul(4)).sub(1).mul(0.5),
              t2.mul(9).sub(t.mul(10)).mul(0.5),
              t2.mul(-9).add(t.mul(8)).add(1).mul(0.5),
              t2.mul(3).sub(t.mul(2)).mul(0.5),
            ];
          };
          const wx = w(fx);
          const wy = w(fy);
          const dwx = dw(fx);
          const dwy = dw(fy);
          let hh = float(0);
          let hu = float(0);
          let hv = float(0);
          for (let b = 0; b < 4; b++) {
            let rx = float(0);
            let rdx = float(0);
            for (let a = 0; a < 4; a++) {
              rx = rx.add(h[b][a].mul(wx[a]));
              rdx = rdx.add(h[b][a].mul(dwx[a]));
            }
            hh = hh.add(rx.mul(wy[b]));
            hu = hu.add(rdx.mul(wy[b]));
            hv = hv.add(rx.mul(dwy[b]));
          }
          height = max(hh, 0);
          dhdu = hu;
          dhdv = hv;
        } else if (mode.smoothing === 'bilinear') {
          const lerp2 = (v00, v10, v01, v11) => v00.mul(float(1).sub(fx)).add(v10.mul(fx)).mul(float(1).sub(fy))
            .add(v01.mul(float(1).sub(fx)).add(v11.mul(fx)).mul(fy));
          height = lerp2(at(0, 0), at(1, 0), at(0, 1), at(1, 1));
          dhdu = lerp2(gU(0, 0), gU(1, 0), gU(0, 1), gU(1, 1));
          dhdv = lerp2(gV(0, 0), gV(1, 0), gV(0, 1), gV(1, 1));
        } else {
          // nearest cell centre (terraced)
          const sx = fx.greaterThanEqual(0.5);
          const sz = fy.greaterThanEqual(0.5);
          const pick = (f) => select(sz, select(sx, f(1, 1), f(0, 1)), select(sx, f(1, 0), f(0, 0)));
          height = pick(at);
          dhdu = pick(gU);
          dhdv = pick(gV);
        }
      }
      vNormal.assign(normalize(vec3(dhdu.div(cw).negate(), 1, dhdv.div(ch).negate())));
    }
    const py = select(isSkirt, U.skirtDepth.negate(), height);
    return vec3(px, py, pz);
  })();

  const vInfo = varying(vec4(iA.x, iB.y, iA.w, iD.y), 'vTerrainInfo');
  vInfo.setInterpolation('flat');
  if (!mode.stepped) material.normalNode = transformNormalToView(normalize(vNormal));

  // ---- fragment (shared nodes so colour and emissive evaluate the cell once) -------------
  const slotF = int(vInfo.x);
  const tr0F = vInfo.y;
  const rowScaleF = vInfo.z;
  let raw;
  let cell; // the containing cell, exact: what the column test reads
  let cy;
  let ox; // the cell the owner layer colours: exact when stepped, the nearest cell when smooth
  let op; // the fragment's position in cell units (cell ox spans ox..ox + 1)
  let heat;
  let peak; // height of the top this fragment belongs to (the owner layer's foot fade)
  const heightAtRow = (c, y) => shading.heightOf(c.x, tr0F.add(float(y)).mul(rowScaleF));
  if (mode.stepped) {
    // Exact: one palette colour per cell (walls take the taller neighbour's cell).
    const c = vCell.sub(normalWorldGeometry.xz.mul(0.01));
    const cx = clamp(int(floor(c.x)), int(-1), I256).toVar();
    cy = clamp(int(floor(c.y)), int(-1), I256).toVar();
    raw = atlas.fetch(slotF, cx.add(I1), cy.add(I1)).toVar();
    cell = raw;
    heat = shading.heatEmissive(raw.y, raw.z, positionWorld.x);
    ox = cx;
    op = c;
    peak = heightAtRow(raw, cy);
  } else {
    // Smooth surfaces: bilinear colour value between cell centres, so slopes around isolated
    // cells keep their palette colour instead of the ground colour. Heat blends the final
    // flash brightness of the four cells, so a single spent cell flashes at full strength
    // at its centre instead of being diluted by its cold neighbours.
    const f = vCell.sub(0.5);
    const fx0 = floor(f.x);
    const fy0 = floor(f.y);
    const tx = f.x.sub(fx0);
    const ty = f.y.sub(fy0);
    const x0 = clamp(int(fx0), int(-1), I256).toVar();
    const y0 = clamp(int(fy0), int(-1), I256).toVar();
    const x1 = min(x0.add(I1), I256);
    const y1 = min(y0.add(I1), I256);
    const c00 = atlas.fetch(slotF, x0.add(I1), y0.add(I1)).toVar();
    const c10 = atlas.fetch(slotF, x1.add(I1), y0.add(I1)).toVar();
    const c01 = atlas.fetch(slotF, x0.add(I1), y1.add(I1)).toVar();
    const c11 = atlas.fetch(slotF, x1.add(I1), y1.add(I1)).toVar();
    const lerp2 = (a, b, c, d) => a.mul(float(1).sub(tx)).add(b.mul(tx)).mul(float(1).sub(ty))
      .add(c.mul(float(1).sub(tx)).add(d.mul(tx)).mul(ty));
    raw = lerp2(c00, c10, c01, c11).toVar();
    // Not a select: the column mask reads this first, and a value first computed inside one
    // branch of a select (fx0) reads as 0 on the other branch from then on, so half of every
    // cell took its colour, heat and owner from the tile's first column.
    const sx = step(0.5, tx);
    cell = mix(mix(c00, c10, sx), mix(c01, c11, sx), step(0.5, ty));
    const hi = (cc) => shading.heatIntensity(cc.y, cc.z, positionWorld.x);
    heat = shading.heatEmissiveOf(lerp2(hi(c00), hi(c10), hi(c01), hi(c11)));
    cy = select(ty.lessThan(0.5), y0, y1).toVar();
    ox = select(tx.lessThan(0.5), x0, x1).toVar();
    op = vCell;
    // The surface runs between these four cell centres, so the tallest is the top of its slope.
    peak = max(max(heightAtRow(c00, y0), heightAtRow(c10, y0)), max(heightAtRow(c01, y1), heightAtRow(c11, y1)));
  }
  const l0row = tr0F.add(float(cy)).mul(rowScaleF);
  let col = shading.cellColor(raw.w, l0row).toVar();
  const wp = positionWorld;
  const occupied = select(raw.w.greaterThan(0), float(1), float(0));
  const glow = shading.edgeGlow(wp.x).mul(occupied);
  const gridI = shading.gridLines(wp.x, wp.z);
  let rim = shading.rimTerm(normalView).mul(occupied);
  let lift = null;
  let ownShade = null;
  let grid = U.gridColor.mul(gridI);
  // Column mode: columns and cards stand on L0 cell centres inside the focus circle (columns
  // alone inside columnInner), on resident L0 tiles.
  let columnsHere = null;
  let insideOf = null;
  if (mode.columns) {
    const L0 = atlas.grid.levels[0];
    const l0c = clamp(floor(wp.x.div(0.064)), 0, L0.columns - 1);
    const l0r = clamp(floor(wp.z.div(0.1)), 0, L0.rows - 1);
    const tid = int(l0r).div(I256).mul(int(L0.tilesX)).add(int(l0c).div(I256)).add(int(L0.firstTile));
    const resident = atlas.page(tid).greaterThanEqual(0);
    insideOf = (cf) => {
      const dx = l0c.add(0.5).mul(0.064).sub(cf.x);
      const dz = l0r.add(0.5).mul(0.1).sub(cf.y);
      return dx.mul(dx).add(dz.mul(dz)).lessThan(cf.z.mul(cf.z)).and(resident);
    };
    columnsHere = insideOf(U.columnFocus);
  }
  if (atlas.ownersOn) {
    // Owner layer: cells holding outputs of a shown entity take its colour and glow; the
    // rest dim. Heat (spend flashes) stays as it is. The grid dims with the raised cells it
    // crosses, or it would trace their tips in white; on the ground and on lit cells it stays.
    // A fragment within reach (cells) of a lit neighbour takes its colour (OWNER_MIN_PX).
    const own = atlas.ownerAt(slotF, ox.add(I1), cy.add(I1)).code.toVar();
    const reach = clamp(fwidth(op).mul(OWNER_MIN_PX).sub(1).mul(0.5), mode.stepped ? 0 : 0.5, 1).toVar();
    const fx = op.x.sub(float(ox)).toVar();
    const fy = op.y.sub(float(cy)).toVar();
    const side = (f, r, d) => (d < 0 ? f.lessThan(r) : f.greaterThan(float(1).sub(r)));
    let spread = float(0);
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const n = atlas.ownerAt(slotF, clamp(ox.add(int(1 + dx)), int(0), int(257)), clamp(cy.add(int(1 + dy)), int(0), int(257))).code;
      const hit = dx && dy ? side(fx, reach.x, dx).and(side(fy, reach.y, dy)) : dx ? side(fx, reach.x, dx) : side(fy, reach.y, dy);
      spread = max(spread, select(hit, n, float(0)));
    }
    // Where columns stand a lit cell is a column, at least as wide (columns.js): no lit ground round it.
    if (columnsHere) spread = spread.mul(select(columnsHere, float(0), float(1)));
    // own first and no select around the neighbours: the cell, the reach (fwidth) and the
    // positions are then computed before any branch, not inside the first one that needs them.
    const code = own.add(spread.mul(float(1).sub(step(0.5, own)))).toVar();
    const owned = code.greaterThan(0.5);
    const oc = shading.ownerColor(code);
    col = select(owned, oc, col.mul(U.ownersDim)).toVar();
    rim = rim.mul(select(owned, float(1), U.ownersDim));
    // The same fade as a column's (columns.js), by how steep the surface is instead of side or cap.
    const nW = mode.stepped ? normalWorldGeometry : normalize(vNormal);
    const steep = min(length(nW.xz), 1);
    const facing = min(abs(dot(nW.xz, normalize(cameraPosition.xz.sub(wp.xz)))).div(max(steep, 1e-4)), 1);
    ownShade = select(owned, ownerShade(clamp(wp.y.div(max(peak, 1e-4)), 0, 1), facing, steep), float(1)).toVar();
    lift = select(owned, oc.mul(OWNER_LIFT), vec3(0, 0, 0)).mul(ownShade);
    material.specularDimNode = select(owned, float(1), U.ownersDim);
    grid = grid.mul(select(owned, float(1), mix(float(1), U.ownersDim, smoothstep(0, 0.02, wp.y))));
  }
  let emissive = (ownShade ? col.mul(U.emissive).mul(ownShade) : col.mul(U.emissive)).add(col.mul(glow)).add(heat).add(rim).add(grid);
  if (lift) emissive = emissive.add(lift);
  material.colorNode = vec4(col.mul(U.albedo), 1);
  material.emissiveNode = emissive;
  material.roughnessNode = U.roughness;
  material.metalnessNode = U.metalness;
  let keep = null;
  let keepShadow = null;
  if (mode.band === 'in' || mode.band === 'out') {
    const bandEnd = ceil(U.whiteRow.add(1).div(rowScaleF)).mul(rowScaleF).mul(ROW_Z);
    keep = mode.band === 'in' ? wp.z.lessThanEqual(bandEnd.add(BAND_EPS)) : wp.z.greaterThan(bandEnd);
  }
  if (mode.columns) {
    // Hide the heightfield where the columns and cards stand. The same test selects them. In the
    // shadow maps it hides only under the columns proper: the cards cast no shadows, so the
    // surface under them casts for them.
    let outside = columnsHere.not();
    let outsideShadow = insideOf(U.columnInner).not();
    // Columns stand only where the height value is above 0, so a cell Flatten the rest leaves with
    // colour but no height keeps its terrain. Gated on the owner layer: other views keep their material.
    if (atlas.ownersOn) {
      const flat = cell.x.lessThanEqual(0).and(cell.w.greaterThan(0));
      outside = outside.or(flat);
      outsideShadow = outsideShadow.or(flat);
    }
    keepShadow = keep ? keep.and(outsideShadow) : outsideShadow;
    keep = keep ? keep.and(outside) : outside;
  }
  if (keep) material.maskNode = keep;
  if (keepShadow) material.maskShadowNode = keepShadow;
  material.userData.mode = { ...mode };
  return material;
}

export function createHeightfieldMesh(geometry, material) {
  const mesh = new Mesh(geometry, material);
  mesh.name = 'TerrainHeightfield';
  mesh.frustumCulled = false;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}
