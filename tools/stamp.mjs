// Marks a copy of the site with its version, so browsers and caches never mix files from two versions.
// The deploy workflow runs it on its own checkout: node tools/stamp.mjs site <commit>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// read(path) gives the bytes of a file of the site, for the fingerprints that sw.js checks downloads with.
export function stamp({ sw, html, read }, version) {
  if (!/^[\w.-]+$/.test(version ?? "")) throw new Error("Give a version, such as the commit.");
  const assets = [...sw.matchAll(/"(\.\/[\w/-]+\.(?:js|css))",/g)].map((match) => match[1]);
  const hashes = Object.fromEntries(assets.map((path) => [path, `sha256-${createHash("sha256").update(read(path)).digest("base64")}`]));
  const swOut = sw
    .replace('const VERSION = "dev";', `const VERSION = "${version}";`)
    .replace("const HASHES = {};", `const HASHES = ${JSON.stringify(hashes)};`);
  const htmlOut = html.replace(/(src|href)="([\w/-]+\.(?:js|css))"/g, `$1="$2?v=${version}"`);
  if (!assets.length || !swOut.includes(`"${version}"`) || !swOut.includes("sha256-") || htmlOut === html) throw new Error("Nothing to stamp. Has sw.js or index.html changed shape?");
  return { sw: swOut, html: htmlOut };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, version] = process.argv.slice(2);
  const out = stamp({
    sw: readFileSync(`${dir}/sw.js`, "utf8"),
    html: readFileSync(`${dir}/index.html`, "utf8"),
    read: (path) => readFileSync(`${dir}/${path}`),
  }, version);
  writeFileSync(`${dir}/sw.js`, out.sw);
  writeFileSync(`${dir}/index.html`, out.html);
}
