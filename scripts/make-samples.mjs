/**
 * Writes two sample models to try the trimmer on, so you need not bring your own.
 *
 *     node scripts/make-samples.mjs [OUT_DIR]        (default: samples/)
 *
 *   ship.glb         a hard-surface "ship": about thirty separate parts that poke through each other, eight
 *                    materials (one with a picture and a metal/roughness picture, two plain metal), about
 *                    300,000 triangles. It stands in for a heavy model from a generator, a scan or a CAD export.
 *   ship-points.glb  the same ship as 300,000 coloured points (glTF "mode 0": dots, no triangles), the way some
 *                    image-to-3D tools export.
 *
 * Everything comes from a fixed random seed, so the files are the same every time.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { Document, NodeIO } from "@gltf-transform/core";

const outDir = process.argv[2] || "samples";
mkdirSync(outDir, { recursive: true });
const POINT_COUNT = 300_000;

let seed = 11;
const random = () => {   // mulberry32: a small seeded random number generator
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (a, b) => a + (b - a) * random();

// ---- the hull's picture: plating in slightly different greys, dark panel lines, a red band ----
const SIDE = 1024, CELL = SIDE / 8;
const hull = new Uint8Array(SIDE * SIDE * 3), rough = new Uint8Array(SIDE * SIDE * 3);
const plates = Array.from({ length: 64 }, () => between(0.85, 1.1));
for (let y = 0; y < SIDE; y++) {
  for (let x = 0; x < SIDE; x++) {
    const line = x % CELL < 4 || y % CELL < 4, band = y >= SIDE * 15 / 32 && y < SIDE * 17 / 32;
    const k = plates[Math.floor(y / CELL) * 8 + Math.floor(x / CELL)];
    const rgb = line ? [52, 55, 62] : band ? [190, 44, 34] : [160 * k, 170 * k, 186 * k];
    hull.set(rgb.map((v) => Math.min(255, Math.round(v))), (y * SIDE + x) * 3);
    rough.set([255, line ? 230 : 120, line ? 0 : 200], (y * SIDE + x) * 3);   // green: roughness, blue: metal
  }
}

/** A PNG file from 8-bit RGB pixels (a PNG is a few labelled chunks; the pixels are zlib-compressed rows). */
function png(rgb, side) {
  const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(8 + body.length);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), 4 + body.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head.set([8, 2, 0, 0, 0], 8);   // 8 bits, RGB
  const rows = Buffer.alloc(side * (side * 3 + 1));
  for (let y = 0; y < side; y++) rows.set(rgb.subarray(y * side * 3, (y + 1) * side * 3), y * (side * 3 + 1) + 1);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]));
}

// ---- shapes: each returns { positions, indices } with every face's points its own (hard edges) ----
function grid(n, m, point) {
  // an n-by-m sheet of quads; point(u, v) says where each corner is
  const positions = [], indices = [];
  for (let j = 0; j <= m; j++) for (let i = 0; i <= n; i++) positions.push(...point(i / n, j / m));
  for (let j = 0; j < m; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
    indices.push(a, b, d, a, d, c);
  }
  return { positions, indices };
}
function merge(sheets) {
  const positions = [], indices = [];
  for (const s of sheets) { const base = positions.length / 3; positions.push(...s.positions); for (const i of s.indices) indices.push(base + i); }
  return { positions, indices };
}
const box = (n) => merge([   // a unit cube, each face an n-by-n sheet
  grid(n, n, (u, v) => [u - 0.5, v - 0.5, 0.5]), grid(n, n, (u, v) => [0.5 - u, v - 0.5, -0.5]),
  grid(n, n, (u, v) => [0.5, u - 0.5, v - 0.5]), grid(n, n, (u, v) => [-0.5, 0.5 - u, v - 0.5]),
  grid(n, n, (u, v) => [0.5 - u, 0.5, v - 0.5]), grid(n, n, (u, v) => [u - 0.5, -0.5, v - 0.5]),
]);
const tube = (around, along) => {   // a unit cylinder along Y, with end caps
  const ring = (u, r, y) => [r * Math.cos(u * 2 * Math.PI) * 0.5, y, r * Math.sin(-u * 2 * Math.PI) * 0.5];
  return merge([grid(around, along, (u, v) => ring(u, 1, v - 0.5)), grid(around, 8, (u, v) => ring(u, v, 0.5)), grid(around, 8, (u, v) => ring(1 - u, v, -0.5))]);
};
const ball = (around) => grid(around, around / 2, (u, v) => {
  const r = Math.sin(v * Math.PI) * 0.5;
  return [r * Math.cos(u * 2 * Math.PI), r * Math.sin(u * 2 * Math.PI), -Math.cos(v * Math.PI) * 0.5];
});

// ---- the model. The front of the ship is +Z, up is +Y (glTF's own axes). ----
const doc = new Document();
const buffer = doc.createBuffer();
const scene = doc.createScene("ship");
const hullPicture = doc.createTexture("hull").setImage(png(hull, SIDE)).setMimeType("image/png");
const roughPicture = doc.createTexture("hull roughness").setImage(png(rough, SIDE)).setMimeType("image/png");
const material = (name, rgb, metal = 0, roughness = 0.6) =>
  doc.createMaterial(name).setBaseColorFactor([...rgb, 1]).setMetallicFactor(metal).setRoughnessFactor(roughness);
const HULL = material("hull plating", [1, 1, 1], 1, 1).setBaseColorTexture(hullPicture).setMetallicRoughnessTexture(roughPicture);
const RED = material("red trim", [0.62, 0.06, 0.04]);
const DARK = material("dark panels", [0.07, 0.08, 0.1]);
const METAL = material("engine metal", [0.3, 0.31, 0.34], 1, 0.35);
const BRASS = material("brass", [0.8, 0.5, 0.15], 1, 0.3);
const GLASS = material("canopy", [0.05, 0.35, 0.45], 0, 0.1);
const GLOW = material("engine glow", [0.2, 0.75, 1.0]).setEmissiveFactor([0.2, 0.75, 1.0]);
const YELLOW = material("markings", [0.9, 0.65, 0.05]);
const UV_SCALE = 0.4;   // the hull picture repeats every 2.5 units
const parts = [];       // kept for the point cloud

/** One part: a unit shape, stretched to `size`, optionally reshaped point by point, and moved to `at`. */
function part(name, shape, mat, size, at, reshape) {
  const positions = new Float32Array(shape.positions.length), indices = Uint32Array.from(shape.indices);
  for (let i = 0; i < positions.length; i += 3) {
    const unit = shape.positions.slice(i, i + 3);
    let p = [unit[0] * size[0], unit[1] * size[1], unit[2] * size[2]];
    if (reshape) p = reshape(unit, p);
    positions.set([p[0] + at[0], p[1] + at[1], p[2] + at[2]], i);
  }
  // normals: each point takes the average facing of the triangles that use it
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
    const e1 = [0, 1, 2].map((k) => positions[b + k] - positions[a + k]), e2 = [0, 1, 2].map((k) => positions[c + k] - positions[a + k]);
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) normals[v + k] += n[k];
  }
  const uvs = new Float32Array(positions.length / 3 * 2);
  for (let i = 0; i < positions.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    for (let k = 0; k < 3; k++) normals[i + k] /= len;
    // the picture is laid on from whichever side the point faces most (a "box projection")
    const axis = [0, 1, 2].reduce((best, k) => Math.abs(normals[i + k]) > Math.abs(normals[i + best]) ? k : best, 0);
    const [u, v] = [0, 1, 2].filter((k) => k !== axis);
    uvs.set([positions[i + u] * UV_SCALE, positions[i + v] * UV_SCALE], i / 3 * 2);
  }
  const prim = doc.createPrimitive().setMaterial(mat)
    .setIndices(doc.createAccessor().setType("SCALAR").setArray(indices).setBuffer(buffer))
    .setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(positions).setBuffer(buffer))
    .setAttribute("NORMAL", doc.createAccessor().setType("VEC3").setArray(normals).setBuffer(buffer));
  if (mat === HULL) prim.setAttribute("TEXCOORD_0", doc.createAccessor().setType("VEC2").setArray(uvs).setBuffer(buffer));
  scene.addChild(doc.createNode(name).setMesh(doc.createMesh(name).addPrimitive(prim)));
  parts.push({ positions, indices, uvs, mat });
}

const lying = (unit, p) => [p[0], p[2], p[1]];   // a tube made along Y, laid along Z (front to back)
part("fuselage", box(64), HULL, [1.2, 0.8, 3.2], [0, 0, -0.4]);
part("nose", box(56), HULL, [1.2, 0.8, 2.2], [0, 0, 2.3], (u, p) => u[2] > 0 ? [p[0] * (1 - 0.7 * u[2] * 2), p[1] * (1 - 0.7 * u[2] * 2) - 0.24 * u[2], p[2]] : p);
part("canopy", ball(128), GLASS, [0.75, 0.62, 1.7], [0, 0.36, 1.25]);
for (const side of [-1, 1]) {
  part("wing", box(56), HULL, [2.6, 0.12, 1.5], [side * 1.8, -0.08, -0.7], (u, p) => { const out = Math.max(0, u[0] * side * 2); return [p[0], p[1], p[2] * (1 - 0.45 * out) - 0.55 * out]; });
  part("wing tip", box(24), RED, [0.22, 0.34, 1.5], [side * 3.15, -0.08, -1.3]);
  part("engine", tube(128, 48), METAL, [0.74, 0.74, 2.2], [side * 0.98, 0.02, -1.5], (u, p) => lying(u, [u[0] * 0.74, u[1] * 2.2, u[2] * 0.74]));
  part("engine ring", tube(128, 8), BRASS, [0.84, 0.84, 0.16], [side * 0.98, 0.02, -0.9], (u, p) => lying(u, [u[0] * 0.84, u[1] * 0.16, u[2] * 0.84]));
  part("engine glow", tube(96, 2), GLOW, [0.56, 0.56, 0.1], [side * 0.98, 0.02, -2.62], (u, p) => lying(u, [u[0] * 0.56, u[1] * 0.1, u[2] * 0.56]));
  part("cannon", tube(48, 16), METAL, [0.1, 0.1, 1.3], [side * 0.36, -0.3, 2.9], (u, p) => lying(u, [u[0] * 0.1, u[1] * 1.3, u[2] * 0.1]));
  part("marking", box(12), YELLOW, [0.9, 0.03, 0.3], [side * 1.7, -0.01, -0.55]);
}
part("tail fin", box(40), RED, [0.1, 1.0, 1.3], [0, 0.85, -1.4], (u, p) => u[1] > 0 ? [p[0], p[1], p[2] * (1 - 1.1 * u[1]) - 0.7 * u[1]] : p);
part("antenna", tube(24, 12), DARK, [0.045, 0.9, 0.045], [0.32, 0.8, -0.5]);
for (let i = 0; i < 16; i++) {   // small raised panels on the roof: detail a small triangle budget cannot keep
  const [w, d, h] = [between(0.12, 0.3), between(0.15, 0.45), between(0.03, 0.09)];
  part("roof panel", box(10), random() < 0.7 ? DARK : YELLOW, [w, h, d], [between(-0.42, 0.42), 0.4 + h / 2, between(-1.8, 0.2)]);
}
await new NodeIO().write(join(outDir, "ship.glb"), doc);

// ---- the same ship as coloured points, scattered evenly over every part's surface ----
const toLinear = (c) => (c > 0.04045 ? ((c + 0.055) / 1.055) ** 2.4 : c / 12.92);
const areaOf = (p, a, b, c) => {
  const e1 = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]), e2 = [0, 1, 2].map((k) => p[c * 3 + k] - p[a * 3 + k]);
  return Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
};
const triangles = [];   // [part, first index, running total of area]
let total = 0;
for (const p of parts) for (let t = 0; t < p.indices.length; t += 3) {
  total += areaOf(p.positions, p.indices[t], p.indices[t + 1], p.indices[t + 2]);
  triangles.push([p, t, total]);
}
const pointPositions = new Float32Array(POINT_COUNT * 3), pointColours = new Uint8Array(POINT_COUNT * 4);
for (let n = 0; n < POINT_COUNT; n++) {
  const want = random() * total;
  let lo = 0, hi = triangles.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (triangles[mid][2] < want) lo = mid + 1; else hi = mid; }
  const [p, t] = triangles[lo], [a, b, c] = [p.indices[t], p.indices[t + 1], p.indices[t + 2]];
  const r1 = Math.sqrt(random()), r2 = random(), w = [1 - r1, r1 * (1 - r2), r1 * r2];   // an even spread inside the triangle
  for (let k = 0; k < 3; k++) pointPositions[n * 3 + k] = w[0] * p.positions[a * 3 + k] + w[1] * p.positions[b * 3 + k] + w[2] * p.positions[c * 3 + k];
  let rgb = p.mat.getBaseColorFactor().slice(0, 3);
  if (p.mat === HULL) {
    const uv = [0, 1].map((k) => w[0] * p.uvs[a * 2 + k] + w[1] * p.uvs[b * 2 + k] + w[2] * p.uvs[c * 2 + k]);
    const x = Math.floor((((uv[0] % 1) + 1) % 1) * SIDE), y = Math.floor((((uv[1] % 1) + 1) % 1) * SIDE);
    rgb = [0, 1, 2].map((k) => toLinear(hull[(y * SIDE + x) * 3 + k] / 255));
  }
  pointColours.set([...rgb.map((v) => Math.round(Math.min(1, v) * 255)), 255], n * 4);
}
const cloud = new Document();
const cloudBuffer = cloud.createBuffer();
const dots = cloud.createPrimitive().setMode(0)   // mode 0: points
  .setAttribute("POSITION", cloud.createAccessor().setType("VEC3").setArray(pointPositions).setBuffer(cloudBuffer))
  .setAttribute("COLOR_0", cloud.createAccessor().setType("VEC4").setNormalized(true).setArray(pointColours).setBuffer(cloudBuffer));
cloud.createScene("ship points").addChild(cloud.createNode("ship points").setMesh(cloud.createMesh("ship points").addPrimitive(dots)));
await new NodeIO().write(join(outDir, "ship-points.glb"), cloud);

const count = parts.reduce((a, p) => a + p.indices.length / 3, 0);
console.log(`${join(outDir, "ship.glb")}: ${parts.length} parts, 8 materials, ${count.toLocaleString("en-US")} triangles`);
console.log(`${join(outDir, "ship-points.glb")}: ${POINT_COUNT.toLocaleString("en-US")} points`);
