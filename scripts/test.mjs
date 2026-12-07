/**
 * Runs the trimmer on some models at a few budgets and prints a table. Also the place to copy from when calling
 * the trimmer from Node.
 *
 *     node scripts/test.mjs                      # the samples (run `npm run samples` first)
 *     node scripts/test.mjs a.glb b.glb          # your own files
 *     node scripts/test.mjs --methods a.glb      # keep the picture, and compare the three simplifiers forced to the budget
 *     node scripts/test.mjs --save out a.glb     # also write each result to out/
 *
 * Node has no picture decoder or WebP encoder, so here a rebake cannot read the original's colour pictures: it
 * still makes the new unwrap, casts every ray and paints the light and shade, on each material's plain colour,
 * and writes the picture as PNG. A kept picture is not shrunk. The notes above each table say so. The triangle
 * and shape numbers are the same as in a browser; the picture numbers are measured by test/browser.html.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { WebIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { MeshoptDecoder } from "meshoptimizer";
import { inspectGLB, isPointCloud, trimGLB } from "../src/trim.js";

// a reader of its own, to check each result opens as a GLB, apart from the trimmer that wrote it
const reader = new WebIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder });

const args = process.argv.slice(2);
const methods = args.includes("--methods");
const saveAt = args.indexOf("--save");
const saveDir = saveAt >= 0 ? args[saveAt + 1] : null;
let files = args.filter((a, i) => !a.startsWith("--") && i !== saveAt + 1 - (saveAt < 0 ? 1e9 : 0));
if (!files.length) files = ["samples/ship.glb", "samples/ship-points.glb"].filter(existsSync);
if (!files.length) { console.error("No models. Run `npm run samples` first, or name some .glb files."); process.exit(1); }
if (saveDir) mkdirSync(saveDir, { recursive: true });

const n = (x) => Math.round(x).toLocaleString("en-US");
const mb = (b) => (b >= 1e6 ? (b / 1e6).toFixed(2) + " MB" : Math.round(b / 1e3) + " KB");
const BUDGETS = [20000, 5000, 1500];
let failed = 0;

for (const file of files) {
  const bytes = new Uint8Array(readFileSync(file));
  const before = inspectGLB(bytes);
  const cloud = isPointCloud(before);
  console.log(`\n${file}: ${mb(before.bytes)}, ${cloud ? n(before.points) + " points" : n(before.triangles) + " triangles"}, ${before.pictures} picture(s) (${mb(before.pictureBytes)}), ${before.meshes} meshes, ${before.materials} materials`);
  const rows = [], said = new Set();
  for (const budget of cloud ? [100000, 50000, 20000] : BUDGETS) {
    // For each budget, the ways of giving the result its colour:
    //   painted   a new unwrap and a new picture painted from the original (the default); reaches the budget
    //   picture   the original's own picture kept: once keeping the look (it may stop above the budget), once
    //             forced to the number. With --methods, each simplifier forced to the number instead.
    const runs = cloud ? [{ compress: "quantize" }, { compress: "meshopt" }]
      : methods ? ["strict", "permissive", "sloppy"].map((simplify) => ({ colour: "picture", reach: "number", simplify }))
      : [{ colour: "painted" }, { colour: "painted", compress: "meshopt" }, { colour: "picture", reach: "look" }, { colour: "picture", reach: "number" }];
    for (const run of runs) {
      const r = await trimGLB(bytes, cloud ? { points: budget, ...run } : { triangles: budget, ...run });
      // read the result back: it must open, have something in it, and (unless it was told to keep the look)
      // be at or near the budget
      const again = inspectGLB(r.glb);
      const got = cloud ? again.points : again.triangles;
      const opened = await reader.readBinary(r.glb).then((d) => d.getRoot().listMeshes().length > 0, () => false);
      const free = cloud || methods || run.reach === "look";
      // a rebake must really have unwrapped and cast its rays, even here where the pictures cannot be read
      const baked = r.colour === "picture" || (r.rebake.charts > 0 && r.rebake.rays > 0 && r.rebake.texels > r.rebake.missed && again.pictures === 1);
      const ok = opened && baked && got > 0 && got <= (cloud ? before.points : before.triangles) && (free || got <= budget * 1.5);
      if (!ok) failed++;
      rows.push({
        budget: n(budget), colour: cloud ? "" : r.colour + (r.colour === "picture" ? ", " + run.reach : ""), simplifier: cloud ? "points" : r.simplify.method, stored: run.compress || "quantize",
        [cloud ? "points" : "triangles"]: n(got), vertices: cloud ? "" : n(again.vertices),
        file: mb(again.bytes), shape: mb(again.shapeBytes), pictures: mb(again.pictureBytes), smaller: (100 * r.saved).toFixed(1) + "%",
        charts: r.rebake ? r.rebake.charts : "", rays: r.rebake ? n(r.rebake.rays) : "", "paint ms": r.rebake ? r.stages.bake : "", ms: r.ms,
        ok: ok ? "yes" : "NO",
      });
      if (saveDir) writeFileSync(join(saveDir, `${basename(file, ".glb")}-${budget}-${Object.values(run).join("-")}.glb`), r.glb);
      for (const note of r.notes) if (!said.has(note)) { said.add(note); console.log("  note: " + note); }
    }
  }
  console.table(rows);
}
if (failed) { console.error(`${failed} result(s) came back empty, were not painted, or missed the budget.`); process.exit(1); }
