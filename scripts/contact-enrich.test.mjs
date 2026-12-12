// node --test scripts/contact-enrich.test.mjs
// Which address may be stored as a store's contact. Every address below was found in the data.
import test from "node:test";
import assert from "node:assert/strict";
import { emailsFrom, importedEmail, pathHosted, rankContacts } from "./contact-enrich.mjs";

test("imports: theme and app vendors are not the merchant", () => {
  assert.equal(importedEmail("info@stagheaddesigns.com", "edgars.co.za"), null);
  assert.equal(importedEmail("back-in-stock@notifyboost.net", "moveon.co.za"), null);
  assert.equal(importedEmail("support@starapps.studio", "n3yh.co.za"), null);
  // ...except on the vendor's own shop.
  assert.equal(importedEmail("info@stagheaddesigns.com", "stagheaddesigns.com"), "info@stagheaddesigns.com");
});

test("imports: placeholders and asset names are not addresses", () => {
  for (const e of ["ecom-swiper@11.css", "image_250x250@2x.heic", "logo@2x.gif", "hero@2x.png", "xxx@xxx.xxx", "contact@mysite.com",
    "contact@company.com", "name@xyz.co.za", "someone@yoursite.com", "john@email.com", "yours@email.com", "ihre@email.de", "example@mysite.com"]) {
    assert.equal(importedEmail(e, "flexlab.co.za"), null, e);
  }
  assert.equal(importedEmail(null, "flexlab.co.za"), null);
  assert.equal(importedEmail("", "flexlab.co.za"), null);
});

test("imports: a merchant's sister domain, distributor, ISP mailbox or freemail is kept", () => {
  for (const [e, d] of [["info@artofaqua.co.za", "artofaqua.com"], ["hello@fieldbar.com", "fieldbar.co.za"],
    ["sales@rushsports.co.za", "apexbicycles.co.za"], ["terrapod@palm.co.za", "terrapod.co.za"],
    ["dluca@icon.co.za", "dluca.co.za"], ["info@caldeaz.co.za", "caldeaz-store.myshopify.com"],
    ["shopowner@gmail.com", "someshop.co.za"], ["autodunerentals@email.com", "apogee.hmk.co.ke"],
    ["order.giftco@gmail.com", "giftco.co.za"]]) {
    assert.equal(importedEmail(e, d), e);
  }
  assert.equal(importedEmail("  Info@ArtOfAqua.co.za ", "artofaqua.com"), "info@artofaqua.co.za");
});

test("path-hosted stores never get the marketplace's mailbox", () => {
  assert.equal(pathHosted("selar.com/m/wendymemalamangwa"), true);
  assert.equal(pathHosted("https://selar.com/m/x"), true);
  assert.equal(pathHosted("edgars.co.za"), false);
  assert.equal(pathHosted("https://edgars.co.za/"), false);
  assert.equal(importedEmail("hello@selar.com", "selar.com/m/wendymemalamangwa"), null);
  assert.equal(importedEmail("wendy@gmail.com", "selar.com/m/wendymemalamangwa"), "wendy@gmail.com");
});

test("crawled pages still yield only own-domain, plus freemail off curated pages", () => {
  const html = `<a href="mailto:info@shop.co.za">x</a> owner@gmail.com <footer>site by hi@agency.co.za</footer>`;
  assert.deepEqual(emailsFrom(html, "shop.co.za", false), ["info@shop.co.za"]);
  assert.deepEqual(emailsFrom(html, "shop.co.za", true), ["info@shop.co.za", "owner@gmail.com"]);
});

test("an import on another company's domain never outranks the store's own address", () => {
  const rank = (rows, d) => rankContacts(new Map(rows.map(([e, kind, source]) => [e, { kind, source }])), d).map((c) => c.email);
  const agency = ["quentin@andcocreative.co.za", "named", "import"];
  assert.deepEqual(rank([agency, ["orders@bakgat4x4.co.za", "role_generic", "/"]], "bakgat4x4.co.za"),
    ["orders@bakgat4x4.co.za", "quentin@andcocreative.co.za"]);
  // Nothing of their own: the import is still the best we hold.
  assert.deepEqual(rank([agency], "bakgat4x4.co.za"), ["quentin@andcocreative.co.za"]);
  // The owner's freemail and an own-domain person keep their place above info@.
  assert.deepEqual(rank([["info@a.co.za", "role_generic", "/"], ["thandi@gmail.com", "named", "import"]], "a.co.za"),
    ["thandi@gmail.com", "info@a.co.za"]);
  assert.deepEqual(rank([["info@a.co.za", "role_generic", "/"], ["thandi@a.co.za", "named", "import"]], "a.co.za"),
    ["thandi@a.co.za", "info@a.co.za"]);
});

test("crawl reads Cloudflare-hidden and entity-encoded addresses", () => {
  const cf = "5a35283e3f28291a363f283523373f2836333474393574203b";   // orders@leroymerlin.co.za
  assert.deepEqual(emailsFrom(`<a data-cfemail="${cf}">[email&#160;protected]</a>`, "leroymerlin.co.za", true), ["orders@leroymerlin.co.za"]);
  assert.deepEqual(emailsFrom("info&#64;shop.co.za", "shop.co.za", false), ["info@shop.co.za"]);
});

test("crawl: a mailto href is read for the address in it, never saved whole", () => {
  // Every href below was found saved as a store's contact email.
  const page = (href) => `<a href="mailto:${href}">Email us</a>`;
  for (const href of ["mailto:info@pourd.co.za", "http://info@pourd.co.za", "https://info@pourd.co.za",
    ":info@pourd.co.za", "malito:info@pourd.co.za", "%20info@pourd.co.za", "info@pourd.co.za%20%20", "%info@pourd.co.za"]) {
    assert.deepEqual(emailsFrom(page(href), "pourd.co.za", true), ["info@pourd.co.za"], href);
  }
  assert.deepEqual(emailsFrom(page("Email%20Us:%20shopowner@gmail.com"), "shop.co.za", true), ["shopowner@gmail.com"]);
});

test("crawl: a broken %-sequence in a mailto no longer throws", () => {
  assert.deepEqual(emailsFrom('<a href="mailto:%E0%A4%A">x</a> sales@shop.co.za', "shop.co.za", false), ["sales@shop.co.za"]);
});

test("crawl: masked and junk-shaped values are not addresses", () => {
  assert.deepEqual(emailsFrom('<a href="mailto:sa***@****ia.com">x</a> js(@)shop.co.za', "shop.co.za", true), []);
});

test("a role word on a big freemail host is filler, not the merchant", () => {
  const html = '<a href="mailto:mailto:admin@gmail.com">x</a> hello@nicethings.co.za';
  assert.deepEqual(emailsFrom(html, "nicethings.co.za", true), ["hello@nicethings.co.za"]);
  assert.equal(importedEmail("info@gmail.com", "nerdtech.co.za"), null);
  assert.equal(importedEmail("spicesbio1@gmail.com", "spicesbio.com"), "spicesbio1@gmail.com");
});
