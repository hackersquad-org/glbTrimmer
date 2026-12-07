/**
 * Trims a GLB to a triangle budget and a picture size. Runs in the browser and in Node; no server, no Blender.
 *
 *     import { trimGLB } from "./src/trim.js";
 *     const result = await trimGLB(bytes, { triangles: 5000, pictureSize: 512 });
 *     result.glb      // Uint8Array: the trimmed GLB
 *     result.before   // { bytes, triangles, vertices, points, pictures, pictureBytes, shapeBytes, ... }
 *     result.after    // the same numbers, read back from the trimmed file
 *
 * Trimming is two stages.
 *   Stage 1 cuts the triangles down to a budget (meshoptimizer, WebAssembly).
 *   Stage 2 gives the result its colour, one of three ways (the `colour` option):
 *     "painted"  the reduced mesh gets a new unwrap and a new picture, painted from the original, with the
 *                original's light and shade painted in. The default.
 *     "rebake"   the same, colour only.
 *     "picture"  the model keeps its own unwrap and its own picture, shrunk.
 * The choice in stage 2 decides what stage 1 may do. Keeping the original's picture means keeping its unwrap,
 * and the simplifier must then mind the unwrap's seams, which stops it early on meshes with many seams. A new
 * picture has a new unwrap, so the seams are welded away first and the budget is simply reached.
 *
 * In order: read the GLB (glTF-Transform); stage 1; stage 2 (src/rebake.js does the painting); store the shape
 * tighter if asked; write a GLB. A point cloud has no surface, so its points are thinned and that is all.
 *
 * The bare imports below resolve from node_modules in Node or a bundler, and from an import map in a plain
 * web page (see index.html).
 */
import { Document, WebIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTTextureWebP } from "@gltf-transform/extensions";
import { compactPrimitive, dedup, flatten, join, listTextureSlots, meshopt, prune, quantize, reorder, unpartition, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import { bake, buildBVH, finishPicture, shadingNormals, unwrap, weldByPosition } from "./rebake.js";

export const DEFAULTS = {
  triangles: 5000,        // stage 1: the triangle budget for the whole model
  colour: "painted",      // stage 2: "picture" keeps the original's picture, shrunk; "rebake" paints a new picture
                          // from the original; "painted" does that and paints in the original's light and shade
  pictureSize: 512,       // the longest side of the picture, in pixels (with "picture", 0 leaves pictures alone)
  pictureFormat: "webp",  // "webp", "jpeg" or "png"
  pictureQuality: 0.85,   // 0 to 1, for webp and jpeg
  maps: "colour",         // "colour": keep only the colour (and glow) pictures; "all": keep every picture
  compress: "quantize",   // how the shape is stored: "none" (plain floats), "quantize" (small integers), "meshopt"
  reach: undefined,       // with "picture" only. "look" (the default): stop above the budget rather than tear the
                          // picture; "number": reach the budget. A rebake always reaches the budget.
  simplify: "auto",       // "auto", "strict", "permissive" or "sloppy" (see the README)
  maxError: 0.01,         // with reach "look": how far the surface may move, as a share of the model's size
  points: 50000,          // the point budget, for a point cloud
  uvWeight: 1,            // how much the simplifier minds stretching the picture...
  normalWeight: 0.5,      // ...and flattening creases, against moving the surface
  light: 0.55,            // "painted": how strongly the light and shade is painted in (0 none, 1 full)
  shadeRays: 8,           // "painted": rays per baked texel for the ambient occlusion (the bake is 2x the picture, so x4)
  bakeReach: 0.04,        // rebake: how far from the reduced surface the original may lie, as a share of the model's size
  resizeImage: undefined, // "picture": async (bytes, mimeType, { size, format, quality, slots }) => { bytes, mimeType, width, height } | null
  decodeImage: undefined, // rebake: async (bytes, mimeType) => { data: RGBA bytes, width, height } | null
  encodeImage: undefined, // rebake: async (rgba, width, height, { format, quality }) => { bytes, mimeType }
  xatlasWasm: undefined,  // rebake: the bytes of xatlas.wasm, if your bundler does not serve it beside the module
  draco: undefined,       // a draco3d decoder module, only needed to read Draco-compressed files
  onStep: undefined,      // (text) => void, called as each step starts
};

const TRIANGLES = 4, POINTS = 0;
const NEAR_ENOUGH = 1.15;   // a result within 15% over the budget counts as reaching it
let io = null;

/** The numbers of a GLB, read straight from its header: no decoding, so it is instant on any size of file. */
export function inspectGLB(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) {
    throw new Error("That is not a GLB (binary glTF 2.0) file.");
  }
  const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + view.getUint32(12, true))));
  let triangles = 0, vertices = 0, points = 0;
  for (const mesh of doc.meshes || []) {
    for (const prim of mesh.primitives || []) {
      const count = doc.accessors[prim.attributes.POSITION].count;
      const mode = prim.mode === undefined ? TRIANGLES : prim.mode;
      if (mode === POINTS) points += count;
      if (mode !== TRIANGLES) continue;
      vertices += count;
      triangles += Math.floor((prim.indices === undefined ? count : doc.accessors[prim.indices].count) / 3);
    }
  }
  const images = (doc.images || []).filter((im) => im.bufferView !== undefined).map((im) => doc.bufferViews[im.bufferView].byteLength);
  const pictureBytes = images.reduce((a, b) => a + b, 0);
  return {
    bytes: bytes.byteLength, triangles, vertices, points,
    meshes: (doc.meshes || []).length, materials: (doc.materials || []).length,
    pictures: images.length, pictureBytes, shapeBytes: bytes.byteLength - pictureBytes,
    extensions: doc.extensionsUsed || [],
    moving: (doc.animations || []).length > 0 || (doc.skins || []).length > 0,
  };
}

/** True when the file is mostly loose points (some tools add a few marker triangles to a point cloud). */
export const isPointCloud = (stats) => stats.points > 10 * stats.triangles;

/**
 * Trim a GLB. `bytes` is a Uint8Array or ArrayBuffer; `options` are DEFAULTS, any of them overridden.
 * Returns { glb, before, after, saved, colour, simplify, rebake, points, pictures, notes, stages, ms }.
 */
export async function trimGLB(bytes, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const notes = [], stages = {}, started = now();
  let stage = null, stageStarted = started;
  // called as each stage starts: times the one before, and lets the page say what is happening
  const step = async (name, text) => {
    if (stage) stages[stage] = Math.round((stages[stage] || 0) + now() - stageStarted);
    stage = name; stageStarted = now();
    if (text && o.onStep) await o.onStep(text);
  };
  bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const before = inspectGLB(bytes);
  if (before.extensions.includes("KHR_draco_mesh_compression") && !o.draco) {
    throw new Error("This file is Draco-compressed. Pass a draco3d decoder as options.draco, or export it without Draco.");
  }

  await step("read", "Reading");
  await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);
  if (!io) {
    io = new WebIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });
  }
  if (o.draco) io.registerDependencies({ "draco3d.decoder": o.draco });
  let doc = await io.readBinary(bytes);
  doc.setLogger(QUIET);

  // Stage 2 decides how stage 1 may work. Keeping the original's picture means keeping its unwrap, so the
  // simplifier must mind the unwrap's seams. A rebake makes a new unwrap, so the seams can be ignored.
  let colour = o.colour;
  if (colour !== "picture" && isPointCloud(before)) colour = "picture";   // points have no surface to paint
  if (colour !== "picture" && !before.triangles) colour = "picture";
  if (colour !== "picture" && before.moving) {
    colour = "picture";
    notes.push("This model has a skeleton or animation, which a rebake would lose, so its own picture was kept instead.");
  }
  let simplify, rebake = null, points = { from: before.points, points: before.points, target: o.points }, pictures = [];
  if (colour === "picture") {
    ({ simplify, points, pictures } = await keepPicture(doc, { ...o, reach: o.reach || "look" }, before, notes, step));
  } else {
    ({ doc, simplify, rebake } = await paintPicture(doc, { ...o, colour }, notes, step));
  }

  // ---- pack and write ----
  await step("write", "Writing");
  await doc.transform(prune({ keepAttributes: false, keepSolidTextures: true }), unpartition());
  if (o.compress === "meshopt") {
    await doc.transform(meshopt({ encoder: MeshoptEncoder, level: "medium" }));
  } else {
    await doc.transform(reorder({ encoder: MeshoptEncoder }));   // an order that graphics cards draw fastest
    if (o.compress === "quantize") await doc.transform(quantize());
  }
  const glb = await io.writeBinary(doc);
  const after = inspectGLB(glb);
  await step(null);
  return { glb, before, after, saved: 1 - after.bytes / before.bytes, colour, simplify, rebake, points, pictures, notes, stages, ms: Math.round(now() - started) };
}

const QUIET = { debug() {}, info() {}, warn() {}, error() {} };   // the transforms are chatty; `notes` says what matters

/** Stage 2, "picture": the model keeps its own unwrap and its own picture, shrunk. */
async function keepPicture(doc, o, before, notes, step) {
  await step("tidy", "Tidying");
  await doc.transform(dedup());
  if (before.moving) {
    // Joining parts would break a skeleton or an animation that moves them one by one, so they stay separate.
    notes.push("Its parts were not joined; each was simplified where it stood.");
  } else {
    await doc.transform(flatten(), join());
  }
  await doc.transform(weld());
  if (o.maps === "colour") keepColourOnly(doc.getRoot(), notes);

  await step("simplify", "Simplifying");
  const simplify = simplifyTriangles(doc, o, notes);
  const points = thinPoints(doc, o, notes);
  if (isPointCloud(before)) {
    notes.push("This is a point cloud. The points were thinned; no surface was made from them, so there is nothing to paint a picture onto.");
  }
  await doc.transform(prune({ keepAttributes: false, keepSolidTextures: true }));

  await step("picture", "Shrinking the pictures");
  const pictures = await shrinkPictures(doc, o, notes);
  return { simplify, points, pictures };
}

/**
 * Stage 2, "rebake" and "painted": the reduced mesh gets a new unwrap and a new picture, painted from the
 * original. Returns a new document holding just that mesh and its picture.
 */
async function paintPicture(doc, o, notes, step) {
  // ---- the original, as one soup of triangles in the scene's own space ----
  await step("tidy", "Gathering the triangles");
  const high = await gather(doc, o, notes);
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < high.positions.length; i++) { const k = i % 3, v = high.positions[i]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  const extent = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;

  // ---- stage 1: one point per place, then cut to the budget ----
  await step("simplify", "Simplifying");
  const welded = weldByPosition(high.positions, high.indices);
  const from = welded.indices.length / 3, target = Math.max(4, Math.min(o.triangles, from)) * 3;
  const simplify = { method: "none", target: o.triangles, from, triangles: from, reached: true, error: 0, tried: [] };
  let indices = welded.indices;
  if (from > o.triangles) {
    // With the seams welded away there is nothing to tear, so the gentlest method that reaches the budget is
    // taken: the ordinary simplifier; the same, allowed to drop small loose parts whole; then the sloppy one.
    for (const method of o.simplify === "auto" || !o.simplify ? ["strict", "prune", "sloppy"] : [o.simplify]) {
      const t = now();
      const [out, error] = method === "sloppy"
        ? MeshoptSimplifier.simplifySloppy(welded.indices, welded.positions, 3, null, target, 1)
        : MeshoptSimplifier.simplify(welded.indices, welded.positions, 3, target, 1, method === "prune" ? ["Prune"] : []);
      const reached = out.length <= target * NEAR_ENOUGH && out.length >= 12;
      simplify.tried.push({ method, triangles: out.length / 3, error, ms: Math.round(now() - t), reached });
      if (out.length >= 12 && (indices === welded.indices || out.length < indices.length)) { indices = out; Object.assign(simplify, { method, triangles: out.length / 3, error, reached }); }
      if (reached) break;
    }
    if (!simplify.reached) notes.push(`The simplifier stopped at ${simplify.triangles.toLocaleString("en-US")} triangles, above the ${o.triangles.toLocaleString("en-US")} asked for.`);
    else if (simplify.method === "prune") notes.push("To reach the number, some small loose parts were dropped whole.");
    else if (simplify.method === "sloppy") notes.push("Only the sloppy simplifier reached the number. It ignores how triangles connect, so expect a lumpy outline.");
  }
  // only the points the remaining triangles use
  const used = new Int32Array(welded.positions.length / 3).fill(-1), kept = [];
  indices = indices.map((i) => { if (used[i] < 0) { used[i] = kept.length; kept.push(i); } return used[i]; });
  const lowPositions = new Float32Array(kept.length * 3);
  kept.forEach((i, j) => lowPositions.set(welded.positions.subarray(i * 3, i * 3 + 3), j * 3));

  // ---- stage 2: a new unwrap, and a picture painted from the original ----
  const side = o.pictureSize || 1024;
  const size = Math.round(Math.min(2048, Math.max(1024, side * 2)) / side) * side;   // baked bigger, then brought down
  await step("unwrap", "Unwrapping");
  const low = await unwrap(lowPositions, indices, { resolution: size, padding: Math.ceil(3 * size / side), wasmBinary: o.xatlasWasm });
  // the original's own normals at each place the reduced mesh kept, for its shading
  let original = null;
  if (high.normals) {
    const start = new Uint32Array(kept.length + 1);
    for (let v = 0; v < welded.remap.length; v++) { const p = used[welded.remap[v]]; if (p >= 0) start[p + 1]++; }
    for (let p = 0; p < kept.length; p++) start[p + 1] += start[p];
    const fill = start.slice(0, kept.length), normals = new Float32Array(start[kept.length] * 3);
    for (let v = 0; v < welded.remap.length; v++) {
      const p = used[welded.remap[v]];
      if (p < 0) continue;
      const l = Math.hypot(high.normals[v * 3], high.normals[v * 3 + 1], high.normals[v * 3 + 2]) || 1, at = fill[p]++ * 3;
      normals[at] = high.normals[v * 3] / l; normals[at + 1] = high.normals[v * 3 + 1] / l; normals[at + 2] = high.normals[v * 3 + 2] / l;
    }
    original = { start, normals };
  }
  low.normals = shadingNormals(low.positions, low.indices, low.from, 60, original);
  await step("bvh", "Sorting the original's triangles");
  const bvh = buildBVH(high.positions, high.indices);
  await step("bake", o.colour === "painted" ? "Painting the colour, light and shade" : "Painting the colour");
  const baked = bake({ low, high, bvh, size, reach: extent * o.bakeReach, shade: o.colour === "painted" ? { rays: o.shadeRays, distance: extent * 0.06 } : null });
  if (!baked.covered.some((c) => c)) throw new Error("The rebake found nothing to paint from. Try colour: \"picture\".");
  await step("picture", "Finishing the picture");
  const rgba = finishPicture(baked, size, side, o.light);
  const picture = await (o.encodeImage || encodePicture)(rgba, side, side, { format: o.pictureFormat || "webp", quality: o.pictureQuality });

  // ---- the result: one mesh, one plain material, one picture ----
  const out = new Document();
  out.setLogger(QUIET);
  const buffer = out.createBuffer();
  const texture = out.createTexture("colour").setImage(picture.bytes).setMimeType(picture.mimeType);
  if (picture.mimeType === "image/webp") out.createExtension(EXTTextureWebP).setRequired(true);
  const material = out.createMaterial("painted").setBaseColorTexture(texture).setMetallicFactor(0).setRoughnessFactor(1);
  material.getBaseColorTextureInfo().setMagFilter(9729).setMinFilter(9987).setWrapS(33071).setWrapT(33071);   // smooth filtering, no repeat
  const count = low.positions.length / 3;
  const prim = out.createPrimitive().setMaterial(material)
    .setIndices(out.createAccessor().setType("SCALAR").setBuffer(buffer).setArray(count <= 65534 ? new Uint16Array(low.indices) : low.indices))
    .setAttribute("POSITION", out.createAccessor().setType("VEC3").setBuffer(buffer).setArray(low.positions))
    .setAttribute("NORMAL", out.createAccessor().setType("VEC3").setBuffer(buffer).setArray(low.normals))
    .setAttribute("TEXCOORD_0", out.createAccessor().setType("VEC2").setBuffer(buffer).setArray(low.uvs));
  const name = (doc.getRoot().listScenes()[0] || doc.getRoot().listNodes()[0])?.getName() || "model";
  out.createScene(name).addChild(out.createNode(name).setMesh(out.createMesh(name).addPrimitive(prim)));
  const rebake = {
    charts: low.charts, atlasUsed: low.used, bakeSize: size, pictureSize: side, texels: baked.stats.texels, missed: baked.stats.missed, rays: baked.stats.rays,
    originalPictures: high.materials.filter((m) => m.image).length, picturesNotRead: high.unread, shade: o.colour === "painted", picture: { bytes: picture.bytes.byteLength, mimeType: picture.mimeType },
  };
  return { doc: out, simplify, rebake };
}

/**
 * Every triangle of the scene in one list, each part moved to where the scene puts it, with what the bake
 * reads from the original: normals, the spot on the colour picture, point colours, and each material's plain
 * colour and decoded colour picture.
 */
async function gather(doc, o, notes) {
  const root = doc.getRoot(), parts = [], materials = [], index = new Map(), decoded = new Map();
  let unread = 0, skipped = 0;
  const materialOf = async (material) => {
    if (index.has(material)) return index.get(material);
    const entry = { factor: [1, 1, 1], glow: [0, 0, 0], image: null, texCoord: 0 };
    if (material) {
      entry.factor = material.getBaseColorFactor().slice(0, 3);
      if (!material.getEmissiveTexture()) entry.glow = material.getEmissiveFactor().slice(0, 3);
      const texture = material.getBaseColorTexture();
      if (texture && texture.getImage()) {
        entry.texCoord = material.getBaseColorTextureInfo().getTexCoord();
        if (!decoded.has(texture)) {
          let image = null;
          try { image = await (o.decodeImage || decodePicture)(texture.getImage(), texture.getMimeType()); } catch { image = null; }
          decoded.set(texture, image);
          if (!image) unread++;
        }
        entry.image = decoded.get(texture);
      }
    }
    index.set(material, materials.length);
    materials.push(entry);
    return materials.length - 1;
  };
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const m = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== TRIANGLES || !prim.getAttribute("POSITION")) { skipped++; continue; }
      const material = await materialOf(prim.getMaterial());
      const count = prim.getAttribute("POSITION").getCount();
      const positions = Float32Array.from(floats(prim.getAttribute("POSITION"), 3));
      const normals = prim.getAttribute("NORMAL") ? Float32Array.from(floats(prim.getAttribute("NORMAL"), 3)) : null;
      for (let i = 0; i < count * 3; i += 3) {
        const x = positions[i], y = positions[i + 1], z = positions[i + 2];
        positions[i] = m[0] * x + m[4] * y + m[8] * z + m[12]; positions[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]; positions[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        if (normals) {
          const a = normals[i], b = normals[i + 1], c = normals[i + 2];
          normals[i] = m[0] * a + m[4] * b + m[8] * c; normals[i + 1] = m[1] * a + m[5] * b + m[9] * c; normals[i + 2] = m[2] * a + m[6] * b + m[10] * c;
        }
      }
      const uv = prim.getAttribute("TEXCOORD_" + materials[material].texCoord), col = prim.getAttribute("COLOR_0");
      parts.push({
        count, positions, normals, material, uvs: uv ? floats(uv, 2) : null, colours: col ? floats(col, 3) : null,
        indices: prim.getIndices() ? prim.getIndices().getArray() : Uint32Array.from({ length: count }, (_, i) => i),
      });
    }
  }
  const points = parts.reduce((a, p) => a + p.count, 0), corners = parts.reduce((a, p) => a + p.indices.length - (p.indices.length % 3), 0);
  if (!corners) throw new Error("There are no triangles in this file to work on.");
  const high = {
    positions: new Float32Array(points * 3), indices: new Uint32Array(corners), triMaterial: new Uint16Array(corners / 3), materials, unread,
    normals: parts.some((p) => p.normals) ? new Float32Array(points * 3) : null,
    uvs: parts.some((p) => p.uvs) ? new Float32Array(points * 2) : null,
    colours: parts.some((p) => p.colours) ? new Float32Array(points * 3).fill(1) : null,
  };
  let base = 0, at = 0;
  for (const p of parts) {
    high.positions.set(p.positions, base * 3);
    if (p.normals) high.normals.set(p.normals, base * 3);
    if (p.uvs) high.uvs.set(p.uvs, base * 2);
    if (p.colours) high.colours.set(p.colours, base * 3);
    for (let i = 0; i + 2 < p.indices.length; i += 3, at += 3) {
      high.indices[at] = base + p.indices[i]; high.indices[at + 1] = base + p.indices[i + 1]; high.indices[at + 2] = base + p.indices[i + 2];
      high.triMaterial[at / 3] = p.material;
    }
    base += p.count;
  }
  if (unread) {
    notes.push(typeof OffscreenCanvas === "function"
      ? `${unread} of the original's colour pictures could not be read, so those parts were painted in their material's plain colour.`
      : "The original's colour pictures were not read: there is no picture decoder outside a browser (pass options.decodeImage). The new unwrap, the rays and the light and shade all ran; the colour is each material's plain colour.");
  }
  if (skipped) notes.push(`${skipped} part${skipped === 1 ? " is" : "s are"} not made of triangles (lines or points) and ${skipped === 1 ? "was" : "were"} left out.`);
  return high;
}

/** The default picture reader: the browser's decoder and a canvas. Null where there is no canvas (Node). */
export async function decodePicture(bytes, mimeType) {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return null;
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  return { data: context.getImageData(0, 0, bitmap.width, bitmap.height).data, width: bitmap.width, height: bitmap.height };
}

/** The default picture writer: a canvas in the browser; in Node, a plain PNG (Node cannot write WebP). */
export async function encodePicture(rgba, width, height, { format, quality }) {
  if (typeof OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d").putImageData(new ImageData(rgba, width, height), 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/" + format, quality });
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type };
  }
  // A PNG is a few labelled chunks; the pixels are rows of bytes, zlib-compressed.
  const { deflateSync } = await import(/* @vite-ignore */ "node:" + "zlib");
  const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const chunk = (type, data) => {
    const out = new Uint8Array(12 + data.length), view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set([...type].map((c) => c.charCodeAt(0)), 4);
    out.set(data, 8);
    let crc = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) crc = table[(crc ^ out[i]) & 255] ^ (crc >>> 8);
    view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
    return out;
  };
  const head = new Uint8Array(13), rows = new Uint8Array(height * (width * 3 + 1));
  new DataView(head.buffer).setUint32(0, width); new DataView(head.buffer).setUint32(4, height); head.set([8, 2, 0, 0, 0], 8);   // 8 bits, RGB
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let k = 0; k < 3; k++) rows[y * (width * 3 + 1) + 1 + x * 3 + k] = rgba[(y * width + x) * 4 + k];
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array(0))];
  const bytes = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  parts.reduce((at, p) => (bytes.set(p, at), at + p.length), 0);
  return { bytes, mimeType: "image/png" };
}

function now() {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Drop the pictures that only matter under realistic lighting, and make the surface plain (not metal, not shiny). */
function keepColourOnly(root, notes) {
  let dropped = 0;
  for (const material of root.listMaterials()) {
    if (material.getMetallicRoughnessTexture()) {
      // Without its metal picture the material's plain "metal" number would apply everywhere, and a fully metal
      // surface draws nearly black under simple lighting. So it becomes plain: no metal, fully rough.
      material.setMetallicRoughnessTexture(null).setMetallicFactor(0).setRoughnessFactor(1);
      dropped++;
    }
    if (material.getNormalTexture()) { material.setNormalTexture(null); dropped++; }
    if (material.getOcclusionTexture()) { material.setOcclusionTexture(null); dropped++; }
  }
  if (dropped) notes.push(`Kept the colour picture only: ${dropped} metal, bump or occlusion picture${dropped === 1 ? " was" : "s were"} dropped.`);
}

/** Every distinct triangle or point primitive in the file (a primitive can be shared by several meshes). */
function listPrimitives(doc, mode) {
  const seen = new Set();
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() === mode && prim.getAttribute("POSITION")) seen.add(prim);
    }
  }
  return [...seen];
}

/** An attribute as plain floats, `size` numbers a vertex, whatever it is stored as. */
function floats(accessor, size = accessor.getElementSize()) {
  const array = accessor.getArray();
  if (array instanceof Float32Array && size === accessor.getElementSize()) return array;
  const out = new Float32Array(accessor.getCount() * size), el = [];
  for (let i = 0; i < accessor.getCount(); i++) {
    accessor.getElement(i, el);
    for (let j = 0; j < size; j++) out[i * size + j] = el[j] || 0;
  }
  return out;
}

/**
 * One simplification of one primitive. Returns [the new index list, how far the surface moved].
 *   strict      follows the surface and never merges across a seam of the picture's unwrap. On a mesh with many
 *               seams (most generated meshes) it runs out of legal moves well above a small budget
 *   permissive  the same, but allowed to merge across seams (the picture may smear a little there)
 *   sloppy      ignores how the triangles connect and merges points on a grid; always reaches the budget, and
 *               shows it: lumpy silhouettes, torn pictures
 */
function simplifyOnce(method, indices, positions, attributes, stride, weights, target, maxError) {
  if (method === "sloppy") return MeshoptSimplifier.simplifySloppy(indices, positions, 3, null, target, maxError);
  const flags = method === "permissive" ? ["Permissive"] : [];
  if (!stride) return MeshoptSimplifier.simplify(indices, positions, 3, target, maxError, flags);
  return MeshoptSimplifier.simplifyWithAttributes(indices, positions, 3, attributes, stride, weights, null, target, maxError, flags);
}

function simplifyTriangles(doc, o, notes) {
  const prims = listPrimitives(doc, TRIANGLES).filter((p) => p.getIndices());
  const count = (p) => p.getIndices().getCount() / 3;
  const total = prims.reduce((a, p) => a + count(p), 0);
  const result = { method: "none", target: o.triangles, from: total, triangles: total, reached: total <= o.triangles * NEAR_ENOUGH, error: 0, tried: [] };
  if (!total || total <= o.triangles) return result;

  // each primitive gets a share of the budget in proportion to its triangles
  const work = prims.map((prim) => {
    const positions = floats(prim.getAttribute("POSITION"));
    // The simplifier is also told about the picture's unwrap and the normals, so it prefers collapses that
    // do not stretch the picture or flatten a crease.
    const uv = prim.getAttribute("TEXCOORD_0"), normal = prim.getAttribute("NORMAL");
    const stride = (uv ? 2 : 0) + (normal ? 3 : 0);
    const attributes = new Float32Array(positions.length / 3 * stride), weights = [];
    let at = 0;
    for (const [accessor, size, weight] of [[uv, 2, o.uvWeight], [normal, 3, o.normalWeight]]) {
      if (!accessor) continue;
      const src = floats(accessor, size);
      for (let i = 0; i < positions.length / 3; i++) for (let j = 0; j < size; j++) attributes[i * stride + at + j] = src[i * size + j];
      for (let j = 0; j < size; j++) weights.push(weight);
      at += size;
    }
    const target = Math.max(3, Math.floor(count(prim) * o.triangles / total) * 3);
    return { prim, indices: new Uint32Array(prim.getIndices().getArray()), positions, attributes, stride, weights, target };
  });

  const attempt = (method, limit) => {
    const t = now();
    const outs = work.map((w) => {
      const out = simplifyOnce(method, w.indices, w.positions, w.attributes, w.stride, w.weights, w.target, limit);
      return out[0].length ? out : [w.indices, 0];   // never simplify a part away entirely
    });
    const made = { method, triangles: outs.reduce((a, [idx]) => a + idx.length / 3, 0), error: Math.max(...outs.map(([, e]) => e)), ms: Math.round(now() - t), outs };
    made.reached = made.triangles <= o.triangles * NEAR_ENOUGH;
    result.tried.push({ method: made.method, triangles: made.triangles, error: made.error, ms: made.ms, reached: made.reached });
    return made;
  };
  // Which methods to try, and how far each may move the surface. Measured on generated meshes (README, "What
  // the simplifier can and cannot do"): strict stays clean up to about 1% of the model's size; permissive starts
  // to tear the picture at half that; past those, triangles keep going but the picture comes apart.
  const forced = o.reach === "number";
  const plan = o.simplify !== "auto" ? [[o.simplify, forced ? 1 : o.simplify === "permissive" ? o.maxError / 2 : o.maxError]]
    : forced ? [["strict", o.maxError], ["permissive", o.maxError / 2], ["permissive", 1], ["sloppy", 1]]
    : [["strict", o.maxError], ["permissive", o.maxError / 2]];
  let best = null;
  for (const [method, limit] of plan) {
    // sloppy is the last resort: only when the others stop more than half as much again over the budget
    if (method === "sloppy" && best && best.triangles <= o.triangles * 1.5) break;
    const made = attempt(method, limit);
    if (!best || made.triangles < best.triangles) best = made;
    if (made.reached) break;
  }
  work.forEach((w, i) => {
    const old = w.prim.getIndices();
    w.prim.setIndices(doc.createAccessor().setType("SCALAR").setBuffer(old.getBuffer()).setArray(best.outs[i][0]));
    if (old.listParents().length === 1) old.dispose();
    compactPrimitive(w.prim);   // drops the points no triangle uses any more
    const idx = w.prim.getIndices();
    if (w.prim.getAttribute("POSITION").getCount() <= 65534) idx.setArray(new Uint16Array(idx.getArray()));
  });
  Object.assign(result, { method: best.method, triangles: best.triangles, reached: best.reached, error: best.error });
  const said = (x) => x.toLocaleString("en-US");
  if (!best.reached && !forced) {
    notes.push(`Stopped at ${said(best.triangles)} triangles, above the ${said(o.triangles)} asked for. Going lower would tear the picture: its unwrap is cut into many small pieces, and the simplifier has to merge across their edges. Paint a new picture instead (colour: "painted" or "rebake"), or choose "reach the number" to force it.`);
  } else if (!best.reached) {
    notes.push(`The simplifier stopped at ${said(best.triangles)} triangles, above the ${said(o.triangles)} asked for.`);
  } else if (best.method === "permissive" && best.error > o.maxError / 2) {
    notes.push("To reach the number, the simplifier merged across the seams of the picture's unwrap. Expect the picture to be torn along them; a larger budget will look better.");
  } else if (best.method === "sloppy") {
    notes.push("Only the sloppy simplifier reached the number. It ignores how triangles connect, so expect a lumpy outline and a scrambled picture.");
  }
  return result;
}

function thinPoints(doc, o, notes) {
  const prims = listPrimitives(doc, POINTS);
  const total = prims.reduce((a, p) => a + p.getAttribute("POSITION").getCount(), 0);
  const result = { from: total, points: total, target: o.points };
  if (!total || total <= o.points) return result;
  result.points = 0;
  for (const prim of prims) {
    const n = prim.getAttribute("POSITION").getCount();
    const target = Math.max(1, Math.floor(n * o.points / total));
    const colour = prim.getAttribute("COLOR_0");
    // keeps points that are spread evenly over the shape, and favours keeping different colours apart
    const kept = colour
      ? MeshoptSimplifier.simplifyPoints(floats(prim.getAttribute("POSITION")), 3, target, floats(colour, 3), 3, 1e-2)
      : MeshoptSimplifier.simplifyPoints(floats(prim.getAttribute("POSITION")), 3, target);
    const buffer = prim.getAttribute("POSITION").getBuffer();
    prim.setIndices(doc.createAccessor().setType("SCALAR").setBuffer(buffer).setArray(kept));
    compactPrimitive(prim);
    prim.getIndices().dispose();   // every remaining point is used once, so the index list says nothing
    result.points += kept.length;
  }
  return result;
}

/** The default picture shrinker: the browser's own decoder, canvas and encoder. Null where there is no canvas (Node). */
export async function canvasResize(bytes, mimeType, { size, format, quality }) {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return null;
  const blob = new Blob([bytes], { type: mimeType });
  const full = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const scale = size ? Math.min(1, size / Math.max(full.width, full.height)) : 1;
  const width = Math.max(1, Math.round(full.width * scale)), height = Math.max(1, Math.round(full.height * scale));
  const bitmap = scale < 1
    ? await createImageBitmap(blob, { resizeWidth: width, resizeHeight: height, resizeQuality: "high", premultiplyAlpha: "none", colorSpaceConversion: "none" })
    : full;
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  const out = await canvas.convertToBlob({ type: "image/" + format, quality });
  // A browser that cannot write the asked-for format writes PNG instead and says so in the blob's type.
  return { bytes: new Uint8Array(await out.arrayBuffer()), mimeType: out.type, width, height, from: [full.width, full.height] };
}

async function shrinkPictures(doc, o, notes) {
  const done = [];
  const textures = doc.getRoot().listTextures();
  if (!textures.length || (!o.pictureSize && !o.pictureFormat)) return done;
  const resize = o.resizeImage || canvasResize;
  let skipped = 0, webp = false;
  for (const texture of textures) {
    const image = texture.getImage(), mimeType = texture.getMimeType();
    const entry = { slots: listTextureSlots(texture), from: { bytes: image ? image.byteLength : 0, mimeType, size: texture.getSize() }, to: null };
    done.push(entry);
    if (!image || !/^image\/(png|jpeg|webp)$/.test(mimeType)) { skipped++; continue; }   // e.g. KTX2: left as it is
    let made = null;
    try {
      made = await resize(image, mimeType, { size: o.pictureSize, format: o.pictureFormat || "webp", quality: o.pictureQuality, slots: entry.slots });
    } catch (e) {
      notes.push(`A picture could not be re-encoded (${e.message}); it was left as it was.`);
    }
    if (!made) { skipped++; continue; }
    const smaller = !entry.from.size || made.width < entry.from.size[0] || made.height < entry.from.size[1];
    if (!smaller && made.bytes.byteLength >= image.byteLength) continue;   // already small enough: the original is better
    texture.setImage(made.bytes).setMimeType(made.mimeType);
    entry.to = { bytes: made.bytes.byteLength, mimeType: made.mimeType, size: [made.width, made.height] };
    webp = webp || made.mimeType === "image/webp";
  }
  if (webp) doc.createExtension(EXTTextureWebP).setRequired(true);
  if (skipped && !o.resizeImage && typeof OffscreenCanvas !== "function") {
    notes.push("The pictures were left at their original size: there is no canvas outside a browser. Pass options.resizeImage to shrink them here.");
  } else if (skipped) {
    notes.push(`${skipped} picture${skipped === 1 ? " was" : "s were"} left as ${skipped === 1 ? "it was" : "they were"} (a format this cannot re-encode).`);
  }
  return done;
}

