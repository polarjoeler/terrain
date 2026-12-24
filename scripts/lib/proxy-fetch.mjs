/**
 * Zero-dependency HTTPS GET with optional rotation across the Webshare proxy fleet.
 *
 * Why this exists: every store HTTP probe we make shares ONE residential IP's Shopify-edge rate
 * budget, so a multi-page crawl over Shopify stores from this machine gets 429'd into uselessness.
 * The Python probes already spread egress across the fleet via STORE_PROBE_PROXY_FILE; this gives
 * the Node scripts the same lane. Node's global fetch() can't take a per-request proxy without
 * pulling in undici, so we drive node:https directly and tunnel through the proxy with CONNECT.
 *
 *   import { loadProxies, pickProxy, fetchText } from "./lib/proxy-fetch.mjs";
 *   const pool = loadProxies();                       // [] when unset → direct, unchanged behaviour
 *   const r = await fetchText(url, { proxy: pickProxy(pool) });
 *
 * Proxy list format is Webshare's export (`host:port:user:pass` per line, # comments allowed);
 * full http(s):// URLs on a line are taken as-is, matching shopify-radar/checkout_probe.py.
 */
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import zlib from "node:zlib";
import { lane } from "./proxy-lane.mjs";

export const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

export function loadProxies(path = process.env.STORE_PROBE_PROXY_FILE) {
  if (!path || !fs.existsSync(path)) return [];
  const out = [];
  for (const raw of fs.readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("http")) { out.push(line); continue; }
    const [host, port, user, pw] = line.split(":");
    if (host && port && user && pw) out.push(`http://${user}:${pw}@${host}:${port}`);
  }
  return out;
}

// gzip + brotli are what Shopify and Cloudflare serve; deflate is rare and decoded too.
const ACCEPT_ENCODING = "gzip, deflate, br";

export const pickProxy = (pool) => (pool.length ? pool[Math.floor(Math.random() * pool.length)] : null);

/* ---- CONNECT tunnelling agent -------------------------------------------- */
// One agent per proxy, reused: building a fresh Agent per request leaks sockets at fleet scale.
const agents = new Map();

class TunnelAgent extends https.Agent {
  constructor(proxyUrl) {
    super({ keepAlive: true, maxSockets: 4 });
    this.p = new URL(proxyUrl);
  }
  createConnection(options, cb) {
    const auth = this.p.username
      ? { "Proxy-Authorization": "Basic " + Buffer.from(
          `${decodeURIComponent(this.p.username)}:${decodeURIComponent(this.p.password)}`).toString("base64") }
      : {};
    const req = http.request({
      host: this.p.hostname,
      port: Number(this.p.port) || 80,
      method: "CONNECT",
      path: `${options.host}:${options.port || 443}`,
      headers: { Host: `${options.host}:${options.port || 443}`, ...auth },
      timeout: 10_000,
    });
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        cb(new Error(`proxy CONNECT ${res.statusCode}`));
        return;
      }
      cb(null, tls.connect({ socket, servername: options.host, ALPNProtocols: ["http/1.1"] }));
    });
    req.once("timeout", () => { req.destroy(new Error("proxy CONNECT timeout")); });
    req.once("error", cb);
    req.end();
  }
}

const agentFor = (proxy) => {
  if (!proxy) return undefined;
  if (!agents.has(proxy)) agents.set(proxy, new TunnelAgent(proxy));
  return agents.get(proxy);
};

/** Close every pooled socket. Call before exit — keep-alive agents hold the process open. */
export function closeAgents() {
  for (const a of agents.values()) a.destroy();
  agents.clear();
}

/* ---- the GET ------------------------------------------------------------- */
/**
 * Asks for gzip/brotli and decodes it here, so callers still get plain text. Until 2026-11-30 this
 * sent no Accept-Encoding and every lane paid for uncompressed bodies over the Webshare fleet:
 * homepages ~359KB raw vs ~64KB gzipped (us-enrichment-pilot), and products.json compresses further.
 * maxBytes caps the DECODED body, as before. A caller can still pin an encoding via opts.headers.
 *
 * @returns {Promise<{status:number, url:string, contentType:string, poweredBy:string, text:string, wireBytes:number}|null>}
 *          null on a network-level failure (DNS, TLS, timeout, dead proxy).
 *          A non-2xx response is RETURNED, not nulled — callers distinguish 404 from unreachable.
 */
export async function fetchText(url, opts = {}) {
  // Every job shares the fleet, so a proxied request waits for this job's turn (lib/proxy-lane.mjs). The
  // timeout starts once it has one. Direct requests are not queued.
  const l = opts.proxy ? lane() : null;
  if (!l) return fetchOnce(url, opts);
  const release = await l.take();
  let r = null;
  try { r = await fetchOnce(url, opts); return r; } finally { release(r?.status); }
}

function fetchOnce(url, opts) {
  const { proxy = null, timeoutMs = 10_000, maxBytes = 700_000, ua = DEFAULT_UA, redirects = 3 } = opts;
  // Optional POST (e.g. Ecwid's public storefront API): method + body + extra headers. GET by default.
  const method = opts.method || "GET";
  const body = opts.body == null ? null : Buffer.from(typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body));
  const extra = { ...(opts.headers || {}), ...(body ? { "Content-Length": String(body.length) } : {}) };
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve(null); return; }
    const mod = u.protocol === "http:" ? http : https;
    // Plain http through a forward proxy uses an absolute-URI request; https uses the CONNECT agent.
    const viaPlainProxy = proxy && u.protocol === "http:";
    const pp = viaPlainProxy ? new URL(proxy) : null;
    const req = mod.request(
      viaPlainProxy
        ? {
            host: pp.hostname, port: Number(pp.port) || 80, method, path: u.href,
            headers: {
              Host: u.host, "User-Agent": ua, "Accept-Language": "en", "Accept-Encoding": ACCEPT_ENCODING, ...extra,
              ...(pp.username ? { "Proxy-Authorization": "Basic " + Buffer.from(
                `${decodeURIComponent(pp.username)}:${decodeURIComponent(pp.password)}`).toString("base64") } : {}),
            },
          }
        : {
            host: u.hostname, port: u.port || (u.protocol === "http:" ? 80 : 443),
            method, path: u.pathname + u.search,
            headers: { "User-Agent": ua, "Accept-Language": "en", Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Encoding": ACCEPT_ENCODING, ...extra },
            agent: u.protocol === "http:" ? undefined : agentFor(proxy),
            servername: u.hostname,
            // Optional resolver (crux-sweep passes one that asks 8.8.8.8/1.1.1.1 directly: Lucy's system
            // resolver takes 4-5s per fresh name under parallel load, which failed ~35% of fetches, 2026-12-01).
            ...(opts.lookup ? { lookup: opts.lookup } : {}),
          },
      (res) => {
        const loc = res.headers.location;
        if (loc && res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          if (redirects <= 0) { resolve({ status: res.statusCode, url, location: loc, contentType: "", text: "" }); return; }
          let next;
          try { next = new URL(loc, url).href; } catch { resolve(null); return; }
          resolve(fetchOnce(next, { ...opts, redirects: redirects - 1 }));
          return;
        }
        // Decode a compressed body. Flush-on-finish so a body cut short (maxBytes, a dropped
        // connection) still yields what decoded so far instead of throwing it all away.
        const enc = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
        const decoder = enc === "gzip" || enc === "x-gzip" ? zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH })
          : enc === "br" ? zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
          : enc === "deflate" ? zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH })
          : null;
        const chunks = [];
        let n = 0, wire = 0, settled = false;
        res.on("data", (c) => { wire += c.length; });
        const src = decoder ? res.pipe(decoder) : res;
        src.on("data", (c) => {
          if (n >= maxBytes) return;
          const keep = Math.min(c.length, maxBytes - n);
          chunks.push(keep === c.length ? c : c.subarray(0, keep));
          n += keep;
          if (n >= maxBytes) { res.destroy(); if (decoder) decoder.destroy(); }   // pathological page — keep what we have
        });
        const done = () => {
          if (settled) return;
          settled = true;
          const body = Buffer.concat(chunks).toString("utf8");
          return resolve({
            status: res.statusCode ?? 0,
            url,
            contentType: String(res.headers["content-type"] ?? ""),
            // Shopify's own stamp ("Shopify", or "Shopify, Oxygen, Hydrogen" for a headless store).
            poweredBy: String(res.headers["powered-by"] ?? ""),
            // The file's own timestamp, for asset dating (other-cms-date.mjs HEADs images for it).
            lastModified: String(res.headers["last-modified"] ?? ""),
            // A NUL is never meaningful in a text body — it means binary or UTF-16 served as
            // text/html, or a truncated template. Postgres rejects \u0000 in BOTH text and jsonb,
            // and the error aborts the whole statement, so one stray byte in banked page text costs
            // every other column the lane just earned: 362 such write failures across the contact
            // lane's logs by 2026-11-18, ~20/day, each one a store that stayed un-enriched. Stripped
            // here, at the single place every lane decodes a body, rather than in each writer.
            // Conditional because .replaceAll always allocates, and this runs on every fetch.
            text: body.includes("\u0000") ? body.replaceAll("\u0000", "") : body,
            wireBytes: wire,   // bytes on the wire (compressed), for bandwidth accounting
          });
        };
        if (decoder) {
          // The decoder, not the socket, says when the text is complete: resolving on res "close"
          // would hand back a body the decoder hasn't flushed yet. A socket that dies mid-body never
          // ends the pipe, so end the decoder by hand and keep what it can still decode.
          res.on("close", () => { if (!res.readableEnded && !decoder.destroyed) decoder.end(); });
          res.on("error", () => { if (!decoder.destroyed) decoder.end(); });
          decoder.on("end", done);
          decoder.on("close", done);
          decoder.on("error", done);   // corrupt stream: keep whatever decoded cleanly
        } else {
          res.on("end", done);
          res.on("close", done);
          res.on("error", done);
        }
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
    req.once("error", () => resolve(null));
    req.end(body ?? undefined);
  });
}
