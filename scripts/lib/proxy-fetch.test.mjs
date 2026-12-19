// node --test scripts/lib/proxy-fetch.test.mjs
// fetchText against a local plain-http server: every encoding decodes to the same text, maxBytes
// still caps the decoded body, and a body cut off mid-stream keeps what decoded so far.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { fetchText } from "./proxy-fetch.mjs";

const BODY = JSON.stringify({ products: Array.from({ length: 400 }, (_, i) => ({ id: i, title: `Product ${i}`, created_at: "2026-11-0" + (i % 9 + 1) })) });

let server, base, lastAcceptEncoding = null;
test.before(async () => {
  server = http.createServer((req, res) => {
    lastAcceptEncoding = req.headers["accept-encoding"] ?? null;
    const path = new URL(req.url, "http://x").pathname;
    const send = (enc, buf) => { res.writeHead(200, { "content-type": "application/json", ...(enc ? { "content-encoding": enc } : {}) }); res.end(buf); };
    if (path === "/plain") return send(null, BODY);
    if (path === "/gzip") return send("gzip", zlib.gzipSync(BODY));
    if (path === "/br") return send("br", zlib.brotliCompressSync(BODY));
    if (path === "/deflate") return send("deflate", zlib.deflateSync(BODY));
    if (path === "/cut") {   // half a gzip stream, then the socket dies
      const gz = zlib.gzipSync(BODY);
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.write(gz.subarray(0, gz.length >> 1));
      setTimeout(() => res.socket.destroy(), 50);
      return;
    }
    if (path === "/corrupt") return send("gzip", Buffer.from("this is not gzip at all"));
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

test("asks for compressed bodies", async () => {
  await fetchText(`${base}/plain`);
  assert.equal(lastAcceptEncoding, "gzip, deflate, br");
});

test("gzip, brotli and deflate decode to the same text as an uncompressed body", async () => {
  for (const p of ["plain", "gzip", "br", "deflate"]) {
    const r = await fetchText(`${base}/${p}`, { maxBytes: 5_000_000 });
    assert.equal(r.status, 200, p);
    assert.equal(r.text, BODY, p);
    assert.ok(r.wireBytes > 0, p);
    if (p !== "plain") assert.ok(r.wireBytes < BODY.length / 3, `${p} wire ${r.wireBytes} vs ${BODY.length}`);
  }
});

test("maxBytes caps the decoded body", async () => {
  const r = await fetchText(`${base}/gzip`, { maxBytes: 1000 });
  assert.equal(r.text.length, 1000);
  assert.ok(BODY.startsWith(r.text));
});

test("a gzip body cut off mid-stream keeps the part that decoded", async () => {
  const r = await fetchText(`${base}/cut`, { maxBytes: 5_000_000 });
  assert.ok(r, "resolved");
  assert.ok(r.text.length > 0 && r.text.length < BODY.length, `got ${r.text.length}`);
  assert.ok(BODY.startsWith(r.text));
});

test("a corrupt gzip body resolves instead of hanging or throwing", async () => {
  const r = await fetchText(`${base}/corrupt`);
  assert.equal(r.status, 200);
  assert.equal(typeof r.text, "string");
});

test("a caller can still pin the encoding", async () => {
  const r = await fetchText(`${base}/plain`, { headers: { "Accept-Encoding": "identity" } });
  assert.equal(lastAcceptEncoding, "identity");
  assert.equal(r.text, BODY);
});
