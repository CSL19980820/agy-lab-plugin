import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const ENTRY_JS = path.join(__dirname, "src", "main.js");
const ENTRY_CSS = path.join(__dirname, "src", "styles.css");
const OUT_FILE = path.join(REPO_ROOT, "plugin", "dist", "workbench.html");

const result = await build({
  entryPoints: [ENTRY_JS],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
  legalComments: "none",
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const cssCode = fs.readFileSync(ENTRY_CSS, "utf8").replace(/<\/style>/gi, "<\\/style>");

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AGY Lab</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="root"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, html, "utf8");
const kb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
console.log(`[agy-lab] Built MCP App bundle: ${OUT_FILE} (${kb} KiB)`);
