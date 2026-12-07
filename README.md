# GLB Trimmer

Makes a heavy GLB light, inside the browser. Open a model, pick a triangle budget and a picture size, and get back a
game-ready GLB that is about 98% smaller, with the original's colour, light and shade painted into one small picture.
Nothing is uploaded: there is no server and no Blender. The same code runs in Node.

- `src/trim.js` is the library: one function, `trimGLB`, to import into your own web app.
- `src/rebake.js` is the painting step it uses, written on plain arrays so it can be lifted out.
- `index.html` is a demo page built on them, with no build step.

It is built on [glTF-Transform](https://gltf-transform.dev) (reading and writing glTF),
[meshoptimizer](https://meshoptimizer.org) (the simplifier, WebAssembly) and
[xatlas](https://github.com/jpcy/xatlas) (the unwrap, WebAssembly).

## What to expect

Measured in Chrome 158 on an Apple-silicon Mac, at the defaults: 5,000 triangles, a 512-pixel painted picture.

| Model | Before | After | Smaller | Meshopt-compressed | Time |
|---|---|---|---|---|---|
| Generated character A (from an image-to-3D model) | 10.9 MB, 281,808 triangles | 178 KB, 4,968 triangles | 98.4% | 124 KB (98.9%) | 5.4 s |
| Generated character B | 11.1 MB, 283,952 triangles | 224 KB, 4,950 triangles | 98.0% | 168 KB (98.5%) | 5.6 s |
| Sample ship: hard-surface, 35 parts, 8 materials | 8.0 MB, 293,568 triangles | 171 KB, 4,996 triangles | 97.9% | 90 KB (98.9%) | 3.3 s |

At other budgets, same picture:

| Budget | Character A | Character B | Sample ship |
|---|---|---|---|
| 20,000 triangles | 527 KB (95.2%) | 596 KB (94.6%) | 423 KB (94.7%) |
| 5,000 | 178 KB (98.4%) | 224 KB (98.0%) | 171 KB (97.9%) |
| 1,500 | 78 KB (99.3%) | 114 KB (99.0%) | 75 KB (99.1%), small loose parts dropped |

## Two stages

Trimming is two separate jobs, and it helps to think of them apart.

**Stage 1 cuts the triangles.** A simplifier merges neighbouring points until the budget is reached.

**Stage 2 gives the result its colour.** There are three ways, the `colour` option:

| `colour` | What it does | Reaches the budget on a generated mesh? | Time |
|---|---|---|---|
| `"painted"` (default) | A new unwrap and a new picture, painted from the original, with the original's light and shade painted in | Yes | about 5 s |
| `"rebake"` | The same, colour only | Yes | about 1 s |
| `"picture"` | Keeps the original's unwrap and picture, and shrinks the picture | No: stops at 20,000 to 40,000 | about 0.5 s |

### Why the choice in stage 2 decides what stage 1 can do

A model's picture is wrapped onto it in pieces (the "unwrap"). Along the edge of each piece the mesh has two points
in the same place, one for each side: a seam. If the result is to keep the original's picture, it must keep the
original's unwrap, so the simplifier may not merge across a seam. If it does, a triangle ends up spanning two
pieces of the unwrap and shows whatever lies between them in the picture: a streak of the wrong colour.

A hand-made model has a few dozen pieces. A generated mesh has thousands of tiny ones, with about a third of its
points on a seam. So with `"picture"`, the simplifier runs out of legal moves at 20,000 to 40,000 triangles; forced
further, the picture tears.

A rebake removes the problem instead of working round it. The points on each side of a seam are welded into one, the
mesh becomes a single connected skin, and the simplifier goes straight to the budget (5,000 triangles in a tenth of
a second, moving the surface by under 1% of the model's size). The reduced mesh then gets an unwrap of its own, and
a picture is painted for that unwrap from the original. The original's seams are never looked at again.

## Requirements

- **To use it:** a current browser. Tested in Chrome 158 only. It needs ES modules, import maps, WebAssembly,
  `createImageBitmap` and `OffscreenCanvas`; Firefox and Safari have all of these. A browser that cannot write WebP
  (older Safari) writes PNG instead, and the result says so.
- **To run the samples, the test and the local server:** Node 18 or later (tested on 24.21) and `npm install`.
- **Internet, for the demo page:** it loads its libraries from the jsDelivr CDN. In your own app you would bundle
  them instead.

## Quick start

```sh
npm install          # five packages, no native binaries
npm run samples      # writes samples/ship.glb and samples/ship-points.glb
npm run serve        # http://127.0.0.1:8091/  (this computer only)
```

Open the address it prints, then drop in a GLB, or click "sample ship". Press **Trim it**.

`npm test` runs the library in Node on the samples and prints a table. Give it your own files with
`node scripts/test.mjs a.glb b.glb`.

A page address can also name a model and settings, which is handy for checking a change:
`http://127.0.0.1:8091/?src=samples/ship.glb&triangles=5000&picture=512&colour=painted&go=1`.

## Using it in your own web app

```js
import { trimGLB } from "./src/trim.js";

const bytes = new Uint8Array(await file.arrayBuffer());          // a File from an <input> or a drop
const result = await trimGLB(bytes, { triangles: 5000, pictureSize: 512 });

const url = URL.createObjectURL(new Blob([result.glb], { type: "model/gltf-binary" }));
console.log(result.before.bytes, "->", result.after.bytes, result.stages, result.notes);
```

`trim.js` imports five packages by name: `@gltf-transform/core`, `@gltf-transform/extensions`,
`@gltf-transform/functions`, `meshoptimizer` and `xatlas-wasm`.

- **With a bundler** (Vite, webpack 5, Rollup): `npm install` those five at the versions in `package.json` and
  import `trim.js`. The bundler picks the browser builds, which do not use `sharp`, and emits `xatlas.wasm` as an
  asset. If yours does not, fetch that file yourself and pass its bytes as `options.xatlasWasm`.
- **Without a bundler:** copy the `<script type="importmap">` block from `index.html` into your page. Keep the three
  glTF-Transform packages on the same version, or they will not recognise each other's objects.

**Run it in a Web Worker.** The painting step holds the thread for about five seconds. The demo page runs it on the
main thread and shows a message first, which is acceptable for a demo and not for an app. Nothing in `trim.js`
touches the page (`OffscreenCanvas` and `createImageBitmap` work in workers), so it should move into a worker
unchanged; that has not been tried.

### What comes back

```js
{
  glb,          // Uint8Array: the trimmed file
  before,       // { bytes, triangles, vertices, points, meshes, materials, pictures, pictureBytes, shapeBytes, extensions }
  after,        // the same, read back from the trimmed file
  saved,        // 0.984 means 98.4% smaller
  colour,       // the stage-2 route actually taken: "painted", "rebake" or "picture"
  simplify,     // { method, target, from, triangles, reached, error, tried: [...] }
  rebake,       // { charts, bakeSize, pictureSize, texels, missed, rays, picturesNotRead, picture } or null
  points,       // { from, points, target }, for point clouds
  pictures,     // with "picture": what each kept picture was shrunk from and to
  notes,        // plain-English sentences about anything that did not go as asked; show these to the user
  stages,       // milliseconds per stage: { read, tidy, simplify, unwrap, bvh, bake, picture, write }
  ms,           // the total
}
```

`shapeBytes` is everything that is not a picture. `inspectGLB(bytes)` gives the `before` numbers on their own,
instantly, without decoding anything.

### Options

| Option | Default | Meaning |
|---|---|---|
| `triangles` | 5000 | Stage 1: the triangle budget for the whole model. |
| `colour` | `"painted"` | Stage 2: `"painted"`, `"rebake"` or `"picture"`. |
| `pictureSize` | 512 | The picture's side in pixels. (With `"picture"`: the longest side, and 0 leaves pictures alone.) |
| `pictureFormat` | `"webp"` | Or `"jpeg"`, `"png"`. |
| `pictureQuality` | 0.85 | For WebP and JPEG. |
| `compress` | `"quantize"` | How the shape is stored: `"none"`, `"quantize"` or `"meshopt"`. |
| `light` | 0.55 | `"painted"`: how strongly the light and shade is painted in. 0 none, 1 full. |
| `shadeRays` | 8 | `"painted"`: rays per baked texel for the shade. Fewer is faster and grainier. |
| `bakeReach` | 0.04 | Rebake: how far from the reduced surface the original may lie, as a share of the model's size. |
| `reach` | `"look"` | `"picture"` only. `"look"`: stop above the budget rather than tear the picture. `"number"`: reach it anyway. |
| `maps` | `"colour"` | `"picture"` only. `"colour"` keeps the colour and glow pictures; `"all"` keeps metal, bump and occlusion too. |
| `simplify` | `"auto"` | One method by name: `"strict"`, `"permissive"`, `"sloppy"`. |
| `points` | 50000 | The point budget, for a point cloud. |
| `decodeImage`, `encodeImage`, `resizeImage` | canvas | Your own picture functions; see [In Node](#in-node). |
| `xatlasWasm` | none | The bytes of `xatlas.wasm`, if it is not served beside the module. |
| `draco` | none | A `draco3d` decoder module, needed only to read Draco-compressed files. |
| `onStep` | none | `(text) => void` or a promise, called as each stage starts. |

## The pipeline, stage by stage

This is the default route, `colour: "painted"`.

1. **Read.** glTF-Transform parses the GLB. Meshopt-compressed input is decoded; Draco needs a decoder passed in.
2. **Gather.** Every triangle of every part is put in one list, each part moved to where the scene places it, along
   with what the painting will read: normals, the position on the colour picture, point colours, each material's
   plain colour, and each colour picture decoded to pixels.
3. **Weld by position.** Points in the same place become one point, whatever picture position or normal they
   carried. This is what removes the seams (see above), and it also joins a hard-surface model's separate faces.
4. **Simplify.** meshoptimizer merges neighbouring points, choosing the merges that move the surface least, until
   the budget is reached. If separate parts stop it short, it tries again allowed to drop small loose parts whole,
   and only then falls back to a cruder method that ignores how triangles connect.
5. **Unwrap.** xatlas cuts the reduced mesh into charts that lie nearly flat and packs them into a square, leaving a
   gap of about two texels round each so neighbours never bleed into each other.
6. **Normals.** Each point of the reduced mesh is given the *original's* normals at that place (averaged where they
   are within 60° of each other, so hard edges stay hard). The reduced mesh's points are all points of the
   original, so those normals exist, and they describe the fine surface rather than the coarse triangles. This is
   why a 5,000-triangle result does not look faceted.
7. **Sort the original's triangles** into a tree of boxes (a BVH), so that a ray tests a few dozen triangles
   instead of 280,000.
8. **Paint.** The picture is baked at twice its final size. For every texel that a triangle covers:
   - its place on the triangle gives a point in space and a normal;
   - a ray starts a little outside the reduced surface and comes in along the normal. The first face it meets *from
     the front* is the original's outer skin. (Taking simply the nearest face picks up scraps of surface that
     generated meshes have inside them, and paints dark blotches.) If nothing is met that way, the nearest face
     either way is taken; if there is still nothing, the texel is left empty;
   - the original's colour there is read: its picture at that position, blended in linear light, times its
     plain colour;
   - for the light and shade, a handful of rays are cast over the hemisphere round the original's normal, counting
     how many are blocked within 6% of the model's size (ambient occlusion: creases and undersides come out
     darker), and the normal is compared with a soft key light from the front, above.
9. **Finish the picture.**
   - Light and shade: `shade = (0.35 + 0.65 × lit) × (0.25 + 0.75 × occlusion)`, divided by its own 92nd percentile
     so that the well-lit tops keep their colour, capped at 1.15, then mixed in at strength 0.55, in linear light.
   - The bake is brought down to the picture's size by averaging what each block covers, in linear light.
   - Each chart's edge is grown outwards into the empty texels, a ring at a time, so that smooth filtering and
     the smaller copies a graphics card makes never read black from beside a chart.
   - It is written as WebP, and marked for smooth (linear) filtering.
10. **Pack and write.** One mesh, one plain material (not metal, fully rough), one picture. The points are put in
    the order graphics cards draw fastest, stored tighter if asked, and the GLB is written. The numbers reported
    are read back from that file.

The light-and-shade recipe is a known one for hand-painted-looking game models: the picture carries the detail the
triangles no longer have.

### What it costs

Painting is nearly all of the time, and nearly all of that is the light and shade (eight extra rays per texel).

| Picture | Painted | Rebake (colour only) | Picture's size in the file |
|---|---|---|---|
| 256 px | 3.7 s | 0.9 s | 15 to 23 KB |
| 512 px | 5.5 s | 1.1 s | 34 to 63 KB |
| 1024 px | 22 to 26 s | 2.5 to 2.9 s | 79 to 157 KB |
| 2048 px | 24 to 31 s | 2.9 to 3.7 s | 186 to 406 KB |

(256 px is baked at 1024 like 512 px, and 2048 px is baked at 2048 like 1024 px, which is why the times pair up.)

The stages at the defaults, for generated character A: read and gather 0.06 s, simplify 0.12 s, unwrap 0.2 s,
sorting the original's triangles 0.1 s, painting 4.9 s (3.8 million rays), finishing the picture 0.08 s,
writing 0.02 s. The triangle budget barely matters to the time; the picture size does.

## How it compares with a Blender re-bake

The same recipe is usually run in Blender: wrap a fresh closed skin round the model (a voxel remesh), smooth it, cut
it to the budget, unwrap, and bake with Cycles. Run on the same two generated characters at 5,000 triangles and
512 pixels, and compared by eye in the same viewer:

- **Colour, light and shade:** very close. Same colours, same soft darkening in creases and under arms.
- **Surface:** Blender's is smoother. Its remeshed skin is even and closed, so small rounded features (a face, a
  mitten) hold their shape a little better. Here the original mesh is cut directly, so the same features come out
  slightly more angular, and colour edges slightly more ragged.
- **Hard edges:** kept here; softened there. The sample ship keeps crisp panel edges.
- **Unwrap:** Blender's has a few dozen large pieces. xatlas makes 700 to 1,000 small charts on these meshes, so
  under half of the picture's texels end up used. A larger picture makes up for it.
- **File size:** 178 and 224 KB here, against roughly 430 and 540 KB there, because the picture is WebP rather
  than PNG.
- **Time:** about the same, five seconds.

| | In the browser (this repo) | Blender re-bake |
|---|---|---|
| Reaches 5,000 triangles on a generated mesh, cleanly | Yes | Yes |
| Painted-in light and shade | Yes | Yes |
| Joins overlapping shells into one closed skin | No: inner and overlapping surfaces stay | Yes |
| Keeps hard edges and exact silhouettes | Yes | No |
| A flat-colour, hard-pixel look | No | Yes |
| Makes a surface from a point cloud | No, it only thins the points | Yes |
| Needs | A browser | Blender, and a machine to run it on |

## What it loses

With `"painted"` and `"rebake"`:

- **Metal, shine, bump and occlusion pictures.** The result is one colour picture on a plain surface.
- **Separate materials and parts.** Everything becomes one mesh with one material.
- **Transparency.** A glass canopy becomes a painted, solid one.
- **Skeletons and animation.** A rigged or animated model is not rebaked; it falls back to `"picture"` and says so.
- **Moving light.** The light and shade is painted on, from one fixed direction. It is still lit by the scene as
  well, but the painted shade does not move. Use `"rebake"` if that matters.
- **Small and thin parts**, at very low budgets. At 1,500 triangles the sample ship loses some loose panels.
- **Glow** is added into the painted colour, not kept as glow.

With `"picture"`: the picture's sharpness, the extra pictures unless `maps: "all"`, and on a generated mesh the
budget itself.

## Keeping the original's picture

`colour: "picture"` is the fast, faithful route for models whose unwrap is sound: hand-made models, CAD exports,
anything with a few large pieces. It keeps separate materials, hard edges, rigging, and with `maps: "all"` the
metal and bump pictures too. On the sample ship it reaches 5,510 triangles in a quarter of a second with no visible
change (119 KB, 98.5% smaller).

On generated meshes it stops early, by design. Measured on the two generated characters, asked for 5,000 triangles:

| Method | Stopped at | How it looked |
|---|---|---|
| **strict**, surface may move 0.5% | 54,000 to 60,000 | Clean. A few pin-prick specks close up. |
| **strict**, 1% | 45,000 to 49,000 | Clean at a normal distance; small specks on fine detail. |
| **permissive**, 0.5% | 22,000 to 42,000 | Close to the original, small specks. This is what `reach: "look"` gives. |
| **permissive**, no limit | reaches any budget | Shape is fine; the picture is badly torn at 5,000. |
| **sloppy** | reaches any budget | Unusable: the picture is scrambled. |

Strict never merges across a seam; permissive may; sloppy ignores how triangles connect. `reach: "look"` (the
default) gives 609 KB and 1,135 KB on the two characters (94.4% and 89.8% smaller). `reach: "number"` reaches the
budget and tears the picture. If you want the budget, use a rebake.

## Point clouds

Some image-to-3D tools export coloured points rather than triangles (glTF "mode 0"). There is no surface to
simplify or paint, and this cannot make one. It thins the points to a budget, keeping the spread even and the
colours distinct, and says so in `notes`: 300,000 points to 50,000 is 4.8 MB to 599 KB. A file counts as a point
cloud when it has more than ten times as many points as triangles.

## How the shape is stored

| `compress` | A point costs | Opens in |
|---|---|---|
| `"none"` | 32 bytes (position 12, normal 12, picture position 8) | Everything. |
| `"quantize"` (default) | 20 bytes | three.js, Babylon.js, model-viewer, Blender, Unity (glTFast), and most others. Uses `KHR_mesh_quantization`. |
| `"meshopt"` | about 13 bytes | three.js, Babylon.js and model-viewer, once given the meshopt decoder. Not Blender. Uses `EXT_meshopt_compression`. |

A WebP picture needs `EXT_texture_webp`, which the same viewers support. For the widest reach, use
`compress: "none"` and `pictureFormat: "png"`.

`index.html` shows how to give model-viewer 3.5.0 its meshopt decoder (one line near the top of the script).

## The size estimate

The demo page predicts the file size before you press the button, and "Fit to budget" uses the prediction to pick
settings. The formula, measured on this method's own results:

```
points   = triangles x pointsPerTriangle
shape    = points x bytesPerPoint  +  triangles x 3 x bytesPerCorner  +  about 1,700
picture  = side x side x bytesPerPixel
file     = shape + picture
```

| | `none` | `quantize` | `meshopt` |
|---|---|---|---|
| bytesPerPoint | 32 | 20 | 13 |
| bytesPerCorner | 2 (4 above 65,534 points) | 2 (4 above 65,534 points) | 1 |

| Picture side | 128 | 256 | 512 | 1024 | 2048 |
|---|---|---|---|---|---|
| bytesPerPixel, painted or rebaked, WebP at quality 0.85 | 0.4 | 0.3 | 0.19 | 0.11 | 0.07 |
| bytesPerPixel, the original's picture shrunk, same format | 0.65 | 0.5 | 0.37 | 0.26 | 0.18 |

- **`pointsPerTriangle`** is 1.1 after a rebake: the new unwrap doubles the points along every chart's edge.
  Measured: 1.05 on the ship, 1.13 and 1.31 on the generated characters. With `"picture"` it is taken from the
  model: its own points per triangle times 1.25, held between 0.5 and 1.
- **A rebaked picture is small** for its size, because under half of it is charts and the rest is smooth filler.
- **With `"picture"`**, each kept picture counts for no more than it weighs now.
- **A point cloud** is `points x 16` bytes plain, `x 12` as small numbers, `x 9` with meshopt.

After each result the page corrects itself, scaling shape and picture separately to how that model actually came
out. First estimates for the three test models at the defaults were 192 KB, against 178, 224 and 171 KB actual.
With `"picture"` on a generated mesh the first estimate is far too low, because it cannot foresee where the
simplifier will stop; after one result it knows.

"Fit to budget" picks the largest picture that still leaves room for a fair number of triangles (five for every pixel
across), then as many triangles as the rest allows.

## In Node

Node has no picture decoder and no WebP encoder, so by default:

- **`"painted"` and `"rebake"`** still weld, simplify, unwrap, sort the triangles, cast every ray and paint the
  light and shade. But they cannot read the original's colour pictures, so the colour is each material's plain
  colour, and the picture is written as PNG. `notes` says so. The shape is worked out the same way as in a browser.
- **`"picture"`** leaves pictures at their original size.

To get the real thing in Node, pass your own picture functions:

```js
await trimGLB(bytes, {
  decodeImage: async (imageBytes, mimeType) => ({ data /* RGBA bytes */, width, height }),
  encodeImage: async (rgba, width, height, { format, quality }) => ({ bytes, mimeType: "image/webp" }),
});
```

**About `sharp`.** glTF-Transform's Node build depends on the `sharp` image library, which downloads native
binaries. This project never calls the code that uses it, so `package.json` swaps it for an empty stand-in
(`stubs/sharp`). If you want real pictures in Node, delete the `sharp` line and the `overrides` block from
`package.json`, install `sharp`, and call it from `decodeImage` and `encodeImage`. Browser builds are unaffected
either way.

## Libraries, and why these

| Package | Version | Licence | For |
|---|---|---|---|
| `@gltf-transform/core`, `/extensions`, `/functions` | 4.5.1 | MIT | Reading, editing and writing glTF. |
| `meshoptimizer` | 1.3.0 | MIT | The simplifier, vertex ordering and meshopt compression. |
| `xatlas-wasm` | 0.2.0 | MIT | The unwrap: xatlas compiled to WebAssembly, 173 KB, no dependencies. |

- **xatlas-wasm** was chosen among the WebAssembly builds of xatlas on npm because it is the one currently
  maintained (released November 2026; the others date from 2022 and 2024), is a plain ES module that loads in Node,
  browsers and workers alike, and takes the `.wasm` as bytes if needed. On the page it is loaded straight from its
  package folder on jsDelivr, not through `+esm`, so that it finds its `.wasm` beside it.
- **The ray tree is our own**, about 100 lines in `src/rebake.js`, not `three-mesh-bvh`. That library needs
  `three` alongside it, which would mean a second copy of three.js on a page that already has model-viewer's.
  Plain typed arrays also move into a worker or another codebase more easily. It manages about a million rays a
  second; if you already use three.js, swapping `three-mesh-bvh` in is a change confined to `buildBVH` and
  `raycast`.

## What's in the repo

| Path | What it is |
|---|---|
| `src/trim.js` | The library. `trimGLB`, `inspectGLB`, `isPointCloud`, `DEFAULTS`, and the default picture functions. |
| `src/rebake.js` | Stage 2 on plain arrays: `weldByPosition`, `buildBVH`, `raycast`, `unwrap`, `shadingNormals`, `bake`, `finishPicture`. |
| `index.html` | The demo page: open, presets and controls, size estimate, Fit to budget, before-and-after, download. |
| `scripts/make-samples.mjs` | Writes the sample ship and the sample point cloud. |
| `scripts/test.mjs` | Runs the library in Node at several budgets and routes, checks each result reopens and was really painted, prints a table. |
| `scripts/serve.mjs` | A small static server for this folder, bound to this computer only. |
| `test/browser.html` | Runs the library in a real browser and prints JSON. The numbers above come from it. |
| `stubs/sharp/` | The empty stand-in for `sharp`. |
| `package.json`, `package-lock.json` | Five pinned dependencies and the stand-in. |

## How it was checked

- `npm test`: 18 results on the two samples, painted and keeping the picture. Every one reopens as a GLB with a
  fresh reader, and every rebake is checked to have made charts, cast rays and written one picture.
- The same library, loaded from jsDelivr through the import map, run in headless Chrome 158 on the samples and on
  two generated characters: painted and rebake at four picture sizes and three budgets, and keeping the picture.
- The demo page in headless Chrome: opening by address, trimming, the estimate and Fit to budget, and both viewers
  drawing the result, including a meshopt-compressed one.
- The painted results set beside a Blender re-bake of the same two characters at the same settings, by eye.
- Not checked: Firefox and Safari; dragging a file in by hand; the download link; the two viewers following each
  other; running in a Web Worker; Draco-compressed, rigged and transparent inputs.
