import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { serve } from "@hono/node-server";
import { Hono } from "hono";

const here = path.dirname(fileURLToPath(import.meta.url));
const watcherUrl = process.env.WATCHER_URL ?? "http://127.0.0.1:3004";
const indexHtml = await readFile(path.join(here, "index.html"), "utf8");

const app = new Hono();

// Proxy the watcher's JSON so the browser stays same-origin (no CORS dance).
async function proxy(c, route) {
  try {
    const upstream = await fetch(`${watcherUrl}${route}`);
    const body = await upstream.text();
    return c.body(body, upstream.status, {
      "content-type": "application/json",
    });
  } catch (error) {
    return c.json({ error: "watcher_unreachable", message: error.message }, 502);
  }
}

app.get("/api/payments", (c) => proxy(c, "/payments"));
app.get("/api/agents", (c) => proxy(c, "/agents"));
app.get("/", (c) => c.html(indexHtml));

const port = Number.parseInt(process.env.EXPLORER_PORT ?? "3000", 10);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Explorer listening on http://127.0.0.1:${info.port}`);
  console.log(`Proxying watcher at ${watcherUrl}`);
});
