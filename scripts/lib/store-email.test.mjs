// node --test scripts/lib/store-email.test.mjs
// Which address each non-crawl lane saves. The bad values were all found in the data.
import test from "node:test";
import assert from "node:assert/strict";
import { firstListedEmail, homepageEmail, renderedEmail } from "./store-email.mjs";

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
