/**
 * Serves this folder to this computer only, so the demo page can be opened without installing a web server.
 * (A page opened straight from disk cannot load ES modules, which is why it needs one at all.)
 *
 *     node scripts/serve.mjs [PORT]        (default 8091)
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const port = +(process.argv[2] || 8091);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".glb": "model/gltf-binary", ".png": "image/png", ".css": "text/css" };

createServer((req, res) => {
  let path = normalize(join(root, decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (path !== root && !path.startsWith(root + sep)) { res.writeHead(403).end("no"); return; }   // nothing outside this folder
  if (existsSync(path) && statSync(path).isDirectory()) path = join(path, "index.html");
  if (!existsSync(path)) { res.writeHead(404).end("not found"); return; }
  res.writeHead(200, { "Content-Type": TYPES[extname(path)] || "application/octet-stream", "Cache-Control": "no-store" });
  createReadStream(path).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`Model Trimmer: http://127.0.0.1:${port}/   (this computer only; Ctrl-C to stop)`));
