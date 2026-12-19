// node --test scripts/lib/store-email.test.mjs
// Which address each non-crawl lane saves. The bad values were all found in the data.
import test from "node:test";
import assert from "node:assert/strict";
import { brandMatches, firstListedEmail, homepageEmail, renderedEmail } from "./store-email.mjs";
import { decodeCfEmail, revealEmails } from "./email-reveal.mjs";

test("homepage: a malformed mailto is repaired or skipped, never stored", () => {
  assert.equal(homepageEmail('<a href="mailto:info@shop.co.za%20">', "shop.co.za"), "info@shop.co.za");
  assert.equal(homepageEmail('{"f":"<a href=mailto:info@shop.co.za\\&quot;&gt;mail us', "shop.co.za"), "info@shop.co.za");
  assert.equal(homepageEmail('<a href="mailto:%E0%A4%A">x</a> sales@shop.co.za', "shop.co.za"), "sales@shop.co.za");
  assert.equal(homepageEmail('<a href="mailto:#">', "shop.co.za"), null);
});

test("homepage: own domain only, mailto before body text", () => {
  const html = 'orders@shop.co.za <a href="mailto:hi@agency.co.za"> <a href="mailto:owner@gmail.com"> <a href="mailto:Info@Shop.co.za?subject=x">';
  assert.equal(homepageEmail(html, "www.shop.co.za"), "info@shop.co.za");
  assert.equal(homepageEmail('<a href="mailto:hi@agency.co.za">', "shop.co.za"), null);
  assert.equal(homepageEmail("info@notshop.co.za", "shop.co.za"), null);
});

test("marketplace sellers never get an address off the marketplace's homepage", () => {
  assert.equal(homepageEmail('<a href="mailto:hello@selar.com">', "selar.com/m/wendy"), null);
  assert.equal(renderedEmail(["hello@selar.com", "press@agency.co"], "selar.com/m/wendy"), null);
});

test("rendered: vendor, host and junk mailtos are skipped for the next candidate", () => {
  assert.equal(renderedEmail(["info@stagheaddesigns.com", "owner@gmail.com"], "edgars.co.za"), "owner@gmail.com");
  assert.equal(renderedEmail(["abuse@company.site"], "bookmarkit.co.za"), null);
  assert.equal(renderedEmail(["abuse@company.site"], "westendpetfarm.company.site"), null);
  assert.equal(renderedEmail(["#", "${email}", "sa***@********ia.com", "js(@)jozishoes.co.za"], "jozishoes.co.za"), null);
  assert.equal(renderedEmail([], "shop.co.za"), null);
});

test("rendered: own domain wins, and a lookalike suffix is not own domain", () => {
  assert.equal(renderedEmail(["a@agency.co.za", "info@shop.co.za"], "shop.co.za"), "info@shop.co.za");
  assert.equal(renderedEmail(["info@notshop.co.za", "info@shop.co.za"], "shop.co.za"), "info@shop.co.za");
  // A sister domain is usually the merchant, so it is still accepted.
  assert.equal(renderedEmail(["careline@dischem.co.za"], "dischemgold.co.za"), "careline@dischem.co.za");
});

test("rendered: encoded and multi-recipient hrefs are read", () => {
  assert.equal(renderedEmail(["%70%6f%69%6e%74%6d@%75%74%69%63.%63%6f%6d.%74%6e"], "pointm.tn"), "pointm@utic.com.tn");
  assert.equal(renderedEmail(["%20sales@shop.co.za, info@shop.co.za"], "shop.co.za"), "sales@shop.co.za");
  assert.equal(renderedEmail(["Email Us: Homeashna@gmail.com"], "ashnahome.co.ke"), "homeashna@gmail.com");
});

test("StoreLeads list: the first address that can be the merchant's", () => {
  assert.equal(firstListedEmail("info@stagheaddesigns.com:support@galxboy.co.za", "galxboy.co.za"), "support@galxboy.co.za");
  assert.equal(firstListedEmail("Info@Shop.co.za:b@shop.co.za", "shop.co.za"), "info@shop.co.za");
  assert.equal(firstListedEmail("info@stagheaddesigns.com", "edgars.co.za"), null);
  assert.equal(firstListedEmail("", "shop.co.za"), null);
  assert.equal(firstListedEmail(undefined, "shop.co.za"), null);
});

// Cloudflare-encoded with key 0x5a: orders@leroymerlin.co.za / owner@gmail.com
const CF_ORDERS = "5a35283e3f28291a363f283523373f2836333474393574203b";
const CF_GMAIL = "5a352d343f281a3d373b333674393537";

test("reveal: Cloudflare-hidden addresses are decoded, both markups", () => {
  assert.equal(decodeCfEmail(CF_ORDERS), "orders@leroymerlin.co.za");
  assert.equal(decodeCfEmail("zz"), null);
  assert.equal(decodeCfEmail("5a3536"), null);   // decodes, but not an address
  const html = `<a href="/cdn-cgi/l/email-protection" class="__cf_email__" data-cfemail="${CF_ORDERS}">[email&#160;protected]</a>`;
  assert.equal(homepageEmail(html, "leroymerlin.co.za"), "orders@leroymerlin.co.za");
  assert.equal(homepageEmail(`<a href="/cdn-cgi/l/email-protection#${CF_ORDERS}">mail</a>`, "leroymerlin.co.za"), "orders@leroymerlin.co.za");
});

test("reveal: entity-encoded and JSON-LD addresses are read", () => {
  assert.equal(homepageEmail("Write to info&#64;shop&#46;co&#46;za today", "shop.co.za"), "info@shop.co.za");
  assert.equal(homepageEmail('{"@type":"Organization","email":"mailto:sales@shop.co.za"}', "shop.co.za"), "sales@shop.co.za");
  assert.equal(revealEmails("no addresses here"), "no addresses here");
});

test("homepage freemail: only a mailbox that names the store", () => {
  assert.equal(homepageEmail('<a href="mailto:luxeglow16@gmail.com">', "luxeglow.co.za"), "luxeglow16@gmail.com");
  assert.equal(homepageEmail("eyaneafrica@gmail.com", "eyane.co.za"), "eyaneafrica@gmail.com");
  // Strangers: a developer credit, a generic word shared with the domain, a near-miss.
  assert.equal(homepageEmail('<a href="mailto:webdevjohn@gmail.com">', "luxeglow.co.za"), null);
  assert.equal(homepageEmail("shopgirl@gmail.com", "shopnow.co.za"), null);
  assert.equal(homepageEmail("beautyqueen@gmail.com", "glowbeauty.co.za"), null);
  // A Cloudflare-hidden freemail is held to the same rule.
  assert.equal(homepageEmail(`<span data-cfemail="${CF_GMAIL}"></span>`, "luxeglow.co.za"), null);
  assert.equal(homepageEmail(`<span data-cfemail="${CF_GMAIL}"></span>`, "owner.co.za"), "owner@gmail.com");
});

test("homepage: own domain still beats a brand-named freemail anywhere on the page", () => {
  const html = '<a href="mailto:luxeglow@gmail.com"> footer: hello@luxeglow.co.za';
  assert.equal(homepageEmail(html, "luxeglow.co.za"), "hello@luxeglow.co.za");
  assert.equal(brandMatches("luxeglowsa", "luxeglow.co.za"), true);
  assert.equal(brandMatches("luxe", "luxeglow.co.za"), false);   // too short to be the brand
  assert.equal(brandMatches("abc", "abc.co.za"), false);
});
