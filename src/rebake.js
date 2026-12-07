/**
 * Stage 2 of the trimmer: giving the reduced mesh its colour by painting a new picture for it.
 *
 * The reduced mesh gets a fresh unwrap (xatlas, WebAssembly). Then, for every texel of the new picture, the
 * matching spot on the ORIGINAL model is found with a short ray, and the original's colour there is copied in.
 * Optionally the original's light and shade is painted in too. Because the new picture belongs to the new
 * mesh, the original's unwrap and its seams stop mattering, and stage 1 can cut as far as it likes.
 *
 * Nothing here knows about glTF. It works on plain typed arrays, so it can be lifted out on its own:
 *
 *   weldByPosition   one point per place, so the surface is connected and has no seams
 *   buildBVH         a tree of boxes over the original's triangles, so a ray tests dozens of them, not all
 *   unwrap           xatlas: cuts the reduced mesh into flat-ish charts and packs them into a square
 *   shadingNormals   normals for the reduced mesh that keep hard edges hard
 *   bake             the rays, the colour, the light and shade
 *   finishPicture    brings the bake down to the picture's size and grows the charts' edges outwards
 */
import createXAtlas from "xatlas-wasm";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// ---------------------------------------------------------------------------------------------------------
// one point per place
// ---------------------------------------------------------------------------------------------------------

/**
 * Merge points that sit in the same place, whatever else they carry (a different spot on the picture, a
 * different normal). The original's unwrap is cut into pieces, with two points along every cut; merged, the
 * surface is one connected skin and the simplifier is free to work across the old cuts.
 */
export function weldByPosition(positions, indices) {
  const count = positions.length / 3, remap = new Uint32Array(count), seen = new Map();
  const welded = new Float32Array(positions.length);
  let unique = 0;
  for (let i = 0; i < count; i++) {
    const key = positions[i * 3] + "," + positions[i * 3 + 1] + "," + positions[i * 3 + 2];
    let j = seen.get(key);
    if (j === undefined) {
      j = unique++;
      seen.set(key, j);
      welded[j * 3] = positions[i * 3]; welded[j * 3 + 1] = positions[i * 3 + 1]; welded[j * 3 + 2] = positions[i * 3 + 2];
    }
    remap[i] = j;
  }
  // triangles that collapsed to a line or a point are dropped
  const out = new Uint32Array(indices.length);
  let n = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = remap[indices[t]], b = remap[indices[t + 1]], c = remap[indices[t + 2]];
    if (a !== b && b !== c && a !== c) { out[n++] = a; out[n++] = b; out[n++] = c; }
  }
  return { positions: welded.slice(0, unique * 3), indices: out.slice(0, n), remap };
}

// ---------------------------------------------------------------------------------------------------------
// rays against the original
// ---------------------------------------------------------------------------------------------------------

/**
 * A bounding-volume hierarchy: every triangle is in a box, boxes are grouped into bigger boxes, up to one box
 * round everything. A ray that misses a box misses all that is in it. Built by splitting each group through
 * the middle of its longest side.
 */
export function buildBVH(positions, indices) {
  const n = indices.length / 3, LEAF = 4;
  const lo = new Float32Array(n * 3), hi = new Float32Array(n * 3), mid = new Float32Array(n * 3);
  for (let t = 0; t < n; t++) {
    for (let k = 0; k < 3; k++) {
      const a = positions[indices[t * 3] * 3 + k], b = positions[indices[t * 3 + 1] * 3 + k], c = positions[indices[t * 3 + 2] * 3 + k];
      lo[t * 3 + k] = Math.min(a, b, c); hi[t * 3 + k] = Math.max(a, b, c); mid[t * 3 + k] = (a + b + c) / 3;
    }
  }
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  const bounds = new Float32Array(Math.max(1, 2 * n) * 6), first = new Int32Array(Math.max(1, 2 * n)), size = new Int32Array(Math.max(1, 2 * n));
  const split = new Uint8Array(Math.max(1, 2 * n));   // which way each group was cut: its first half lies lower along this axis
  let nodes = 1;
  const todo = [0, 0, n];
  while (todo.length) {
    const end = todo.pop(), start = todo.pop(), node = todo.pop();
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], cbox = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = start; i < end; i++) {
      const t = order[i] * 3;
      for (let k = 0; k < 3; k++) {
        if (lo[t + k] < box[k]) box[k] = lo[t + k];
        if (hi[t + k] > box[k + 3]) box[k + 3] = hi[t + k];
        if (mid[t + k] < cbox[k]) cbox[k] = mid[t + k];
        if (mid[t + k] > cbox[k + 3]) cbox[k + 3] = mid[t + k];
      }
    }
    bounds.set(box, node * 6);
    if (end - start <= LEAF) { first[node] = start; size[node] = end - start; continue; }
    const axis = [0, 1, 2].reduce((best, k) => (cbox[k + 3] - cbox[k] > cbox[best + 3] - cbox[best] ? k : best), 0);
    const cut = (cbox[axis] + cbox[axis + 3]) / 2;
    let i = start, j = end - 1;
    while (i <= j) {
      if (mid[order[i] * 3 + axis] < cut) i++;
      else { const swap = order[i]; order[i] = order[j]; order[j] = swap; j--; }
    }
    if (i === start || i === end) i = (start + end) >> 1;   // all in one place: halve them anyhow
    first[node] = nodes; size[node] = 0; split[node] = axis;
    todo.push(nodes, start, i, nodes + 1, i, end);
    nodes += 2;
  }
  // each triangle as a corner and two edges, in the tree's order, ready for the ray test
  const tris = new Float32Array(n * 9);
  for (let i = 0; i < n; i++) {
    const a = indices[order[i] * 3] * 3, b = indices[order[i] * 3 + 1] * 3, c = indices[order[i] * 3 + 2] * 3;
    for (let k = 0; k < 3; k++) {
      tris[i * 9 + k] = positions[a + k]; tris[i * 9 + 3 + k] = positions[b + k] - positions[a + k]; tris[i * 9 + 6 + k] = positions[c + k] - positions[a + k];
    }
  }
  return { bounds, first, size, split, order, tris, stack: new Int32Array(128), hit: { tri: -1, u: 0, v: 0 } };
}

/**
 * The nearest triangle a ray meets between tMin and tMax, or with `any` the first one found (enough to know
 * whether something is in the way). With `frontOnly`, triangles met from behind are passed through.
 * Returns the distance, or -1; which triangle and where on it go in bvh.hit.
 */
export function raycast(bvh, ox, oy, oz, dx, dy, dz, tMin, tMax, any, frontOnly) {
  const { bounds, first, size, split, tris, stack, hit } = bvh;
  const ix = 1 / (dx || 1e-20), iy = 1 / (dy || 1e-20), iz = 1 / (dz || 1e-20);
  let best = tMax, found = -1, sp = 0;
  stack[sp++] = 0;
  while (sp) {
    const node = stack[--sp], b = node * 6;
    // where the ray enters and leaves this box, a pair of sides at a time
    let t0 = (bounds[b] - ox) * ix, t1 = (bounds[b + 3] - ox) * ix;
    let near = t0 < t1 ? t0 : t1, far = t0 < t1 ? t1 : t0;
    t0 = (bounds[b + 1] - oy) * iy; t1 = (bounds[b + 4] - oy) * iy;
    if (t0 < t1) { if (t0 > near) near = t0; if (t1 < far) far = t1; } else { if (t1 > near) near = t1; if (t0 < far) far = t0; }
    t0 = (bounds[b + 2] - oz) * iz; t1 = (bounds[b + 5] - oz) * iz;
    if (t0 < t1) { if (t0 > near) near = t0; if (t1 < far) far = t1; } else { if (t1 > near) near = t1; if (t0 < far) far = t0; }
    if (near > far || far < tMin || near > best) continue;
    const count = size[node];
    if (!count) {
      // the half the ray reaches first is looked at first, so a near hit can rule the far half out
      const lowFirst = (split[node] === 0 ? dx : split[node] === 1 ? dy : dz) >= 0;
      stack[sp++] = first[node] + (lowFirst ? 1 : 0); stack[sp++] = first[node] + (lowFirst ? 0 : 1);
      continue;
    }
    for (let i = first[node], end = i + count; i < end; i++) {
      // Möller–Trumbore: solve for where the ray crosses the triangle's plane, in the triangle's own coordinates
      const t = i * 9;
      const e1x = tris[t + 3], e1y = tris[t + 4], e1z = tris[t + 5], e2x = tris[t + 6], e2y = tris[t + 7], e2z = tris[t + 8];
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (det > -1e-30 && det < 1e-30) continue;
      if (frontOnly && det < 0) continue;   // the ray would be coming out through the back of this triangle
      const inv = 1 / det, sx = ox - tris[t], sy = oy - tris[t + 1], sz = oz - tris[t + 2];
      const u = (sx * px + sy * py + sz * pz) * inv;
      if (u < -1e-5 || u > 1.00001) continue;
      const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * inv;
      if (v < -1e-5 || u + v > 1.00001) continue;
      const d = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (d < tMin || d >= best) continue;
      best = d; found = i; hit.u = u; hit.v = v;
      if (any) { hit.tri = bvh.order[found]; return best; }
    }
  }
  if (found < 0) return -1;
  hit.tri = bvh.order[found];
  return best;
}

// ---------------------------------------------------------------------------------------------------------
// a fresh unwrap
// ---------------------------------------------------------------------------------------------------------

let xatlasModule = null;

/**
 * Unwrap a mesh with xatlas: cut it into charts that lie nearly flat, and pack the charts into a square.
 * A point on a cut is split in two, one for each chart, so the result has more points than went in.
 * Returns the new points (each with the place it came from, `from`), their spot on the picture (0..1, with
 * the picture's top-left as the origin, the way glTF counts), and the triangles.
 */
export async function unwrap(positions, indices, { resolution = 1024, padding = 6, wasmBinary } = {}) {
  if (!xatlasModule) xatlasModule = await createXAtlas(wasmBinary ? { wasmBinary } : undefined);
  const atlas = xatlasModule.createAtlas();
  try {
    const failed = atlas.addMesh({ positions, indices });
    if (failed !== xatlasModule.AddMeshError.Success) throw new Error("xatlas could not read the mesh: " + xatlasModule.addMeshErrorString(failed));
    // `padding` is the gap left round each chart, in texels, so that neighbours never bleed into each other
    atlas.generate({}, { resolution, padding, rotateCharts: true, bilinear: true, blockAlign: false, createImage: false });
    const mesh = atlas.getMesh(0), side = Math.max(atlas.width, atlas.height, 1);
    const from = new Uint32Array(mesh.vertexCount), uvs = new Float32Array(mesh.vertexCount * 2), out = new Float32Array(mesh.vertexCount * 3);
    mesh.vertices.forEach((v, i) => {
      from[i] = v.xref;
      uvs[i * 2] = v.uv[0] / side; uvs[i * 2 + 1] = v.uv[1] / side;
      out[i * 3] = positions[v.xref * 3]; out[i * 3 + 1] = positions[v.xref * 3 + 1]; out[i * 3 + 2] = positions[v.xref * 3 + 2];
    });
    return { positions: out, uvs, from, indices: new Uint32Array(mesh.indices), charts: atlas.chartCount, used: atlas.getUtilization(0) };
  } finally {
    atlas.destroy();
  }
}

/**
 * Normals for the unwrapped mesh. Each point takes the average facing of the triangles that meet at its
 * place, but only of those within `crease` degrees of its own: so a rounded surface shades smoothly and
 * a box keeps its hard edges.
 *
 * Better, when `original` is given: each point takes the ORIGINAL's normals at that place instead (again only
 * those within `crease` degrees of its own facing). The reduced mesh's points are all points of the original,
 * so the original's normals are there to be had, and they describe the fine surface, not the coarse
 * triangles: the reduced mesh then catches the light the way the original did, and looks far less faceted.
 * `original` is { start, normals }: for place p, the normals are normals[start[p]*3 .. start[p+1]*3].
 */
export function shadingNormals(positions, indices, from, crease = 60, original = null) {
  const tris = indices.length / 3, faceN = new Float32Array(tris * 3);   // facing, with length = twice the area
  for (let t = 0; t < tris; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const e1x = positions[b] - positions[a], e1y = positions[b + 1] - positions[a + 1], e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a], e2y = positions[c + 1] - positions[a + 1], e2z = positions[c + 2] - positions[a + 2];
    faceN[t * 3] = e1y * e2z - e1z * e2y; faceN[t * 3 + 1] = e1z * e2x - e1x * e2z; faceN[t * 3 + 2] = e1x * e2y - e1y * e2x;
  }
  // the triangles round each place (points split by the unwrap share a place)
  const places = from.reduce((m, p) => Math.max(m, p), 0) + 1;
  const start = new Uint32Array(places + 1);
  for (let i = 0; i < indices.length; i++) start[from[indices[i]] + 1]++;
  for (let p = 0; p < places; p++) start[p + 1] += start[p];
  const fill = start.slice(0, places), around = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) around[fill[from[indices[i]]]++] = (i / 3) | 0;
  // each point's own facing: the triangles that use that very point
  const own = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i] * 3, t = ((i / 3) | 0) * 3;
    own[v] += faceN[t]; own[v + 1] += faceN[t + 1]; own[v + 2] += faceN[t + 2];
  }
  const normals = new Float32Array(positions.length), limit = Math.cos(crease * Math.PI / 180);
  for (let v = 0; v < positions.length / 3; v++) {
    const ol = Math.hypot(own[v * 3], own[v * 3 + 1], own[v * 3 + 2]) || 1;
    const ox = own[v * 3] / ol, oy = own[v * 3 + 1] / ol, oz = own[v * 3 + 2] / ol;
    let x = 0, y = 0, z = 0;
    if (original) {
      const N = original.normals;
      for (let k = original.start[from[v]] * 3, end = original.start[from[v] + 1] * 3; k < end; k += 3) {
        if (N[k] * ox + N[k + 1] * oy + N[k + 2] * oz >= limit) { x += N[k]; y += N[k + 1]; z += N[k + 2]; }
      }
    }
    if (x || y || z) {
      const l = Math.hypot(x, y, z);
      normals[v * 3] = x / l; normals[v * 3 + 1] = y / l; normals[v * 3 + 2] = z / l;
      continue;
    }
    for (let k = start[from[v]]; k < start[from[v] + 1]; k++) {
      const t = around[k] * 3, l = Math.hypot(faceN[t], faceN[t + 1], faceN[t + 2]);
      if (l > 0 && (faceN[t] * ox + faceN[t + 1] * oy + faceN[t + 2] * oz) / l >= limit) { x += faceN[t]; y += faceN[t + 1]; z += faceN[t + 2]; }
    }
    const l = Math.hypot(x, y, z);
    if (l > 0) { normals[v * 3] = x / l; normals[v * 3 + 1] = y / l; normals[v * 3 + 2] = z / l; } else { normals[v * 3] = ox; normals[v * 3 + 1] = oy; normals[v * 3 + 2] = oz; }
  }
  return normals;
}

// ---------------------------------------------------------------------------------------------------------
// the bake
// ---------------------------------------------------------------------------------------------------------

// The soft key light, from the front, above and a little to one side. (glTF's axes: +Y up, +Z to the front.)
const KEY = (() => { const k = [-0.35, 0.82, 0.45], l = Math.hypot(...k); return k.map((v) => v / l); })();
const LINEAR = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c > 0.04045 ? ((c + 0.055) / 1.055) ** 2.4 : c / 12.92; });

/**
 * Bake the original onto the unwrapped mesh, `size` texels a side.
 *
 * `low` is the unwrapped mesh: { positions, normals, uvs, indices }.
 * `high` is the original as one soup of triangles: { positions, indices, normals?, uvs?, colours?,
 *   triMaterial, materials: [{ factor: [r, g, b], glow: [r, g, b], image: { data, width, height } | null }] },
 *   with `bvh` built over its positions and indices.
 * `reach` is how far along the normal, inwards, the original may lie (a few % of the model's size); the ray
 *   starts three-quarters of that outside.
 * `shade`, when given, also works out light and shade: { rays, distance }.
 *
 * For every texel that a triangle of `low` covers:
 *   1. where it is on the triangle gives a point in space and a normal
 *   2. a ray along the normal, from just outside, finds the original's outer skin
 *   3. the original's colour there is read: its picture at that spot, times its plain colour
 *   4. with `shade`: how open the spot is to the sky (ambient occlusion: a handful of rays over the
 *      hemisphere, counting how many are blocked nearby), and how squarely it faces the key light
 *
 * Returns { colour (linear RGB), covered (1 where a colour was found), shade (raw, before it is evened out) }.
 */
export function bake({ low, high, bvh, size, reach, shade }) {
  const colour = new Float32Array(size * size * 3), covered = new Uint8Array(size * size), shadeRaw = shade ? new Float32Array(size * size) : null;
  const stats = { texels: 0, missed: 0, rays: 0 };
  const { positions: P, normals: N, uvs: UV, indices: I } = low;
  const hit = bvh.hit, hp = high.positions, hi = high.indices, hn = high.normals, huv = high.uvs, hc = high.colours;
  const rays = shade ? shade.rays : 0, bias = reach * 0.002, out = reach * 0.75;
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    // the triangle in the picture, in texels
    const ax = UV[a * 2] * size, ay = UV[a * 2 + 1] * size, bx = UV[b * 2] * size, by = UV[b * 2 + 1] * size, cx = UV[c * 2] * size, cy = UV[c * 2 + 1] * size;
    const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (area > -1e-9 && area < 1e-9) continue;   // no room in the picture (xatlas left it out)
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), x1 = Math.min(size - 1, Math.ceil(Math.max(ax, bx, cx)));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy))), y1 = Math.min(size - 1, Math.ceil(Math.max(ay, by, cy)));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const at = y * size + x;
        if (covered[at]) continue;
        // where the texel's centre is on the triangle, as three weights that add up to 1
        const px = x + 0.5, py = y + 0.5;
        const wb = ((px - ax) * (cy - ay) - (cx - ax) * (py - ay)) / area, wc = ((bx - ax) * (py - ay) - (px - ax) * (by - ay)) / area, wa = 1 - wb - wc;
        if (wa < -1e-4 || wb < -1e-4 || wc < -1e-4) continue;
        stats.texels++;
        const ox = wa * P[a * 3] + wb * P[b * 3] + wc * P[c * 3], oy = wa * P[a * 3 + 1] + wb * P[b * 3 + 1] + wc * P[c * 3 + 1], oz = wa * P[a * 3 + 2] + wb * P[b * 3 + 2] + wc * P[c * 3 + 2];
        let nx = wa * N[a * 3] + wb * N[b * 3] + wc * N[c * 3], ny = wa * N[a * 3 + 1] + wb * N[b * 3 + 1] + wc * N[c * 3 + 1], nz = wa * N[a * 3 + 2] + wb * N[b * 3 + 2] + wc * N[c * 3 + 2];
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;

        // The spot of the original this texel shows. A ray starts a little way outside the reduced surface and
        // comes in along the normal; the first face it meets from the front is the original's outer skin (a
        // generated mesh often has scraps of surface inside it, which must not be picked). If the original's
        // faces turn out to face the other way, or it is a single sheet, the nearest face either way is taken.
        stats.rays++;
        let d = raycast(bvh, ox + nx * out, oy + ny * out, oz + nz * out, -nx, -ny, -nz, 0, out + reach, false, true);
        let tri = hit.tri, u = hit.u, v = hit.v, sign = -1;
        if (d >= 0) d -= out;   // now measured from the reduced surface, inwards
        else {
          stats.rays += 2;
          d = raycast(bvh, ox, oy, oz, nx, ny, nz, -bias, reach, false); sign = 1; tri = hit.tri; u = hit.u; v = hit.v;
          const back = raycast(bvh, ox, oy, oz, -nx, -ny, -nz, -bias, d < 0 ? reach : d, false);
          if (back >= 0) { d = back; sign = -1; tri = hit.tri; u = hit.u; v = hit.v; }
          if (d < 0) { stats.missed++; continue; }   // nothing there: left empty, and filled from its neighbours later
        }
        const w = 1 - u - v, i0 = hi[tri * 3], i1 = hi[tri * 3 + 1], i2 = hi[tri * 3 + 2];

        // the original's colour there
        const m = high.materials[high.triMaterial[tri]];
        let r = m.factor[0], g = m.factor[1], bl = m.factor[2];
        if (m.image && huv) {
          const img = m.image;
          let s = w * huv[i0 * 2] + u * huv[i1 * 2] + v * huv[i2 * 2], q = w * huv[i0 * 2 + 1] + u * huv[i1 * 2 + 1] + v * huv[i2 * 2 + 1];
          s = (s - Math.floor(s)) * img.width - 0.5; q = (q - Math.floor(q)) * img.height - 0.5;   // pictures repeat
          const sx = Math.floor(s), sy = Math.floor(q), fx = s - sx, fy = q - sy;
          const xa = (sx + img.width) % img.width, xb = (sx + 1) % img.width, ya = (sy + img.height) % img.height, yb = (sy + 1) % img.height;
          const p00 = (ya * img.width + xa) * 4, p10 = (ya * img.width + xb) * 4, p01 = (yb * img.width + xa) * 4, p11 = (yb * img.width + xb) * 4, data = img.data;
          const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;   // blended in linear light
          r *= w00 * LINEAR[data[p00]] + w10 * LINEAR[data[p10]] + w01 * LINEAR[data[p01]] + w11 * LINEAR[data[p11]];
          g *= w00 * LINEAR[data[p00 + 1]] + w10 * LINEAR[data[p10 + 1]] + w01 * LINEAR[data[p01 + 1]] + w11 * LINEAR[data[p11 + 1]];
          bl *= w00 * LINEAR[data[p00 + 2]] + w10 * LINEAR[data[p10 + 2]] + w01 * LINEAR[data[p01 + 2]] + w11 * LINEAR[data[p11 + 2]];
        }
        if (hc) {
          r *= w * hc[i0 * 3] + u * hc[i1 * 3] + v * hc[i2 * 3]; g *= w * hc[i0 * 3 + 1] + u * hc[i1 * 3 + 1] + v * hc[i2 * 3 + 1]; bl *= w * hc[i0 * 3 + 2] + u * hc[i1 * 3 + 2] + v * hc[i2 * 3 + 2];
        }
        colour[at * 3] = r + m.glow[0]; colour[at * 3 + 1] = g + m.glow[1]; colour[at * 3 + 2] = bl + m.glow[2];
        covered[at] = 1;
        if (!shade) continue;

        // the original's own normal there (its detail is what the light and shade should show), turned to
        // face the same way as the reduced mesh
        let hx, hy, hz;
        if (hn) {
          hx = w * hn[i0 * 3] + u * hn[i1 * 3] + v * hn[i2 * 3]; hy = w * hn[i0 * 3 + 1] + u * hn[i1 * 3 + 1] + v * hn[i2 * 3 + 1]; hz = w * hn[i0 * 3 + 2] + u * hn[i1 * 3 + 2] + v * hn[i2 * 3 + 2];
        }
        if (!hn || (hx === 0 && hy === 0 && hz === 0)) {
          const e1x = hp[i1 * 3] - hp[i0 * 3], e1y = hp[i1 * 3 + 1] - hp[i0 * 3 + 1], e1z = hp[i1 * 3 + 2] - hp[i0 * 3 + 2];
          const e2x = hp[i2 * 3] - hp[i0 * 3], e2y = hp[i2 * 3 + 1] - hp[i0 * 3 + 1], e2z = hp[i2 * 3 + 2] - hp[i0 * 3 + 2];
          hx = e1y * e2z - e1z * e2y; hy = e1z * e2x - e1x * e2z; hz = e1x * e2y - e1y * e2x;
        }
        const hl = (Math.hypot(hx, hy, hz) || 1) * (hx * nx + hy * ny + hz * nz < 0 ? -1 : 1);
        hx /= hl; hy /= hl; hz /= hl;
        // ambient occlusion: rays spread over the hemisphere (more near the normal, as light arrives), each
        // asked only "is anything within `distance`?"
        const qx = ox + sign * d * nx + hx * bias, qy = oy + sign * d * ny + hy * bias, qz = oz + sign * d * nz + hz * bias;
        let tx = Math.abs(hx) < 0.9 ? 0 : hy, ty = Math.abs(hx) < 0.9 ? -hz : -hx, tz = Math.abs(hx) < 0.9 ? hy : 0;   // any direction square to the normal
        const tl = Math.hypot(tx, ty, tz) || 1;
        tx /= tl; ty /= tl; tz /= tl;
        const sx2 = hy * tz - hz * ty, sy2 = hz * tx - hx * tz, sz2 = hx * ty - hy * tx;
        let turn = Math.imul(at ^ 0x9e3779b9, 0x85ebca6b); turn = ((turn ^ (turn >>> 15)) >>> 0) / 4294967296 * 6.2831853;   // a different twist for each texel
        let blocked = 0;
        for (let k = 0; k < rays; k++) {
          const rad = Math.sqrt((k + 0.5) / rays), ang = turn + k * 2.3999632, up = Math.sqrt(1 - rad * rad);
          const ca = rad * Math.cos(ang), sa = rad * Math.sin(ang);
          if (raycast(bvh, qx, qy, qz, ca * tx + sa * sx2 + up * hx, ca * ty + sa * sy2 + up * hy, ca * tz + sa * sz2 + up * hz, 0, shade.distance, true) >= 0) blocked++;
        }
        stats.rays += rays;
        const ao = rays ? 1 - blocked / rays : 1;
        const lit = 0.5 + 0.5 * Math.max(-1, Math.min(1, hx * KEY[0] + hy * KEY[1] + hz * KEY[2]));
        shadeRaw[at] = (0.35 + 0.65 * lit) * (0.25 + 0.75 * ao);
      }
    }
  }
  return { colour, covered, shade: shadeRaw, stats };
}

/**
 * From the bake to the finished picture, `side` texels a side, as RGBA bytes ready to encode.
 *   - the light and shade is evened out so the lit tops keep their own colour (the 92nd percentile becomes
 *     "no change"), then mixed in at `light` strength (0 none, 1 full), in linear light
 *   - the bake is brought down to size by averaging what each block covers, again in linear light, so dark
 *     and bright mix as the eye mixes them
 *   - each chart's edge is grown outwards into the empty texels, a ring at a time, so that smooth filtering
 *     and the smaller copies a graphics card makes never read black from beside a chart
 */
export function finishPicture({ colour, covered, shade }, size, side, light = 0.55) {
  const step = size / side, sum = new Float32Array(side * side * 3), weight = new Float32Array(side * side);
  let top = 1;
  if (shade) {
    const lit = [];
    for (let i = 0; i < covered.length; i++) if (covered[i]) lit.push(shade[i]);
    const sorted = Float32Array.from(lit).sort(), at = (sorted.length - 1) * 0.92, low = Math.floor(at);
    top = sorted.length ? Math.max(sorted[low] + (sorted[Math.min(sorted.length - 1, low + 1)] - sorted[low]) * (at - low), 1e-3) : 1;
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!covered[i]) continue;
      const k = shade ? 1 - light + light * Math.min(shade[i] / top, 1.15) : 1;
      const o = (Math.floor(y / step) * side + Math.floor(x / step));
      sum[o * 3] += Math.min(1, colour[i * 3] * k); sum[o * 3 + 1] += Math.min(1, colour[i * 3 + 1] * k); sum[o * 3 + 2] += Math.min(1, colour[i * 3 + 2] * k);
      weight[o]++;
    }
  }
  const filled = new Uint8Array(side * side);
  let ring = [];
  for (let o = 0; o < side * side; o++) {
    if (!weight[o]) continue;
    sum[o * 3] /= weight[o]; sum[o * 3 + 1] /= weight[o]; sum[o * 3 + 2] /= weight[o];
    filled[o] = 1;
  }
  // the first ring: empty texels that touch a filled one
  const queued = new Uint8Array(side * side);
  const neighbours = (o, each) => {
    const x = o % side, y = (o / side) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if ((dx || dy) && x + dx >= 0 && x + dx < side && y + dy >= 0 && y + dy < side) each(o + dy * side + dx);
    }
  };
  for (let o = 0; o < side * side; o++) if (filled[o]) neighbours(o, (p) => { if (!filled[p] && !queued[p]) { queued[p] = 1; ring.push(p); } });
  while (ring.length) {
    // every texel of a ring takes the average of the filled texels round it, all at once
    const values = new Float32Array(ring.length * 3);
    ring.forEach((o, i) => {
      let n = 0;
      neighbours(o, (p) => { if (filled[p]) { values[i * 3] += sum[p * 3]; values[i * 3 + 1] += sum[p * 3 + 1]; values[i * 3 + 2] += sum[p * 3 + 2]; n++; } });
      values[i * 3] /= n; values[i * 3 + 1] /= n; values[i * 3 + 2] /= n;
    });
    const next = [];
    ring.forEach((o, i) => { sum[o * 3] = values[i * 3]; sum[o * 3 + 1] = values[i * 3 + 1]; sum[o * 3 + 2] = values[i * 3 + 2]; });
    ring.forEach((o) => { filled[o] = 1; });
    ring.forEach((o) => neighbours(o, (p) => { if (!filled[p] && !queued[p]) { queued[p] = 1; next.push(p); } }));
    ring = next;
  }
  const rgba = new Uint8ClampedArray(side * side * 4);
  for (let o = 0; o < side * side; o++) {
    for (let k = 0; k < 3; k++) {
      const c = Math.min(1, Math.max(0, sum[o * 3 + k]));
      rgba[o * 4 + k] = Math.round(255 * (c > 0.0031308 ? 1.055 * c ** (1 / 2.4) - 0.055 : 12.92 * c));   // from linear light to the way pictures store it
    }
    rgba[o * 4 + 3] = 255;
  }
  return rgba;
}

export { now };
