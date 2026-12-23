import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanName, pageName, metaJsonName, policyEmail, storeBasics, isStandInName } from "./store-basics.mjs";

test("placeholders, the domain itself and markup are not names", () => {
  for (const n of ["My Store", "my store 3", "Mi tienda", "Home", "Welcome", "Just a moment...", "kavero.co.za", "www.kavero.co.za", "", " ", "|", "x", "a".repeat(90), "https://x.co"])
    assert.equal(cleanName(n, "kavero.co.za"), null, n);
  for (const n of ["Kavero", "AZORIA™", "Home & Hearth", "My Store Room", "Dankie.co", "24", "Malondié"]) assert.equal(cleanName(n, "kavero.co.za"), n);
});
test("names are decoded, WordPress double-encoding included", () => {
  assert.equal(cleanName("Mom&amp;#8217;s  Kitchen ", "a.co"), "Mom’s Kitchen");
  assert.equal(cleanName("Bits &amp; Bobs", "a.co"), "Bits & Bobs");
  assert.equal(cleanName("A&#0;B&#55296;C", "a.co"), "A B C");
});
test("og:site_name in either attribute order and quote style; a marketplace page names nobody", () => {
  assert.equal(pageName(`<meta property="og:site_name" content="Studio H">`, "a.co"), "Studio H");
  assert.equal(pageName(`<meta content='Mom's' name='x'><meta content="Mom's" property='og:site_name'/>`, "a.co"), "Mom's");
  assert.equal(pageName(`<title>Buy shoes</title>`, "a.co"), null);
  assert.equal(pageName(`<meta property="og:site_name" content="Selar">`, "selar.com/m/jane"), null);
  const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
  assert.equal(pageName(ld({ "@graph": [{ "@type": "WebPage", name: "Home - Buy" }, { "@type": "WebSite", name: "Harsom" }] }), "a.co"), "Harsom");
  assert.equal(pageName(ld({ "@type": ["Organization", "Brand"], name: "Gaps &amp; Co" }), "a.co"), "Gaps & Co");
  assert.equal(pageName(ld({ "@type": "Product", name: "Red shoe" }) + `<script type="application/ld+json">{bad</script>`, "a.co"), null);
  assert.equal(metaJsonName(`{"name":"Vivo Vita Optics"}`, "a.co"), "Vivo Vita Optics");
  assert.equal(metaJsonName(`<html>`, "a.co"), null);
});
test("policy page: own domain wins, the regulator and glued text never do", () => {
  const p = (b, d = "pmctechlife.co.za") => policyEmail(`<main>${b}</main>`, d);
  assert.equal(p(`dev@gmail.com or sales@pmctechlife.co.za`), "sales@pmctechlife.co.za");
  assert.equal(p(`popiacomplaints@inforegulator.org.za, enquiries@inforegulator.org.za`), null);
  assert.equal(p(`<a>info@pmctechlife.co.za</a><br>Phone`), "info@pmctechlife.co.za");
  assert.equal(p(`jane99@gmail.com and pmctechlife@gmail.com`), "pmctechlife@gmail.com");
  assert.equal(p(`nadine17@gmail.com`), "nadine17@gmail.com");
  assert.equal(p(`x@y.z`, "selar.com/m/jane"), null);
});
test("asks only for what is missing, and only Shopify gets extra requests", async () => {
  const asked = []; const pages = { "meta.json": `{"name":"Kavero"}`, "policies/privacy-policy": "write to hi@kavero.co.za" };
  const get = async (u) => { const k = u.replace("https://kavero.co.za/", ""); asked.push(k); return pages[k] ? { status: 200, text: pages[k] } : { status: 404, text: "" }; };
  assert.deepEqual(await storeBasics({ domain: "kavero.co.za", platform: "Shopify", html: "", get }), { name: "Kavero", email: "hi@kavero.co.za" });
  assert.deepEqual(asked, ["meta.json", "policies/privacy-policy"]);
  asked.length = 0;
  assert.deepEqual(await storeBasics({ domain: "kavero.co.za", platform: "WooCommerce", html: "", get }), { name: null, email: null });
  assert.deepEqual(await storeBasics({ domain: "kavero.co.za", platform: "Shopify", html: "", get, needName: false, needEmail: false }), { name: null, email: null });
  assert.deepEqual(asked, []);
});
test("a rate-limited policy page is not followed by another request", async () => {
  let n = 0; await storeBasics({ domain: "a.co", platform: "Shopify", html: `<meta property="og:site_name" content="A Shop">`, get: async () => (n++, { status: 429, text: "" }) });
  assert.equal(n, 1);
});
test("only a blank or the domain may be replaced", () => {
  assert.ok(isStandInName(null, "a.co") && isStandInName("A.co", "a.co") && isStandInName("www.a.co", "a.co"));
  assert.ok(!isStandInName("Acme", "a.co"));
});
