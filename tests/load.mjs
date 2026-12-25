// Loads the site's scripts in the order index.html lists them, without the page itself.
import { readFileSync } from "node:fs";
const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
for (const [, src] of html.matchAll(/<script defer src="([^"]+)"/g)) {
  if (src !== "app.js") await import(new URL(`../site/${src}`, import.meta.url));
}
