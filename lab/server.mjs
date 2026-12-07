import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const page = await readFile(new URL("./index.html", import.meta.url));
const script = await readFile(new URL("./fixture.js", import.meta.url));
for (const port of [4173, 4174]) {
  createServer((req, res) => {
    const routes = {
      "/": ["text/html; charset=utf-8", page],
      "/fixture.js": ["text/javascript; charset=utf-8", script],
    };
    const route = Object.hasOwn(routes, req.url) ? routes[req.url] : null;
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": route[0],
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; object-src 'none'",
      "X-Content-Type-Options": "nosniff",
    }).end(route[1]);
  }).listen(port, "127.0.0.1", () => {
    console.log(`Lab: http://localhost:${port}`);
  });
}
