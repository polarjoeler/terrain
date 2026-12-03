// node --test scripts/lib/confirm-woo-names.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { storeName, serviceTrade } from "../confirm-woo-catalogue.mjs";

const page = (title, og) => `<title>${title}</title>${og ? `<meta property="og:site_name" content="${og}" />` : ""}`;

test("an og:site_name that is only the domain still names the store (radicalrefurbs.co.za, 380 products)", () => {
  assert.equal(storeName(null, page("Top A-Grade Refurbished Laptops &amp; PCs in South Africa", "RadicalRefurbs.co.za"), "radicalrefurbs.co.za"), "RadicalRefurbs");
});
test("a title segment that matches the domain beats a tagline", () => {
  assert.equal(storeName(null, page("CLC Kenya - Impacting lives with Christian Literature", "Impacting lives with Christian Literature - Christian books and publishing in Africa"), "kenyaclc.org"), "CLC Kenya");
});
test("a held page label is stripped, a held tagline gives way to the real name", () => {
  assert.equal(storeName("Home - BIJOU SA", page("Home - BIJOU SA"), "bijousa.co.za"), "BIJOU SA");
  assert.equal(storeName("Best Skincare Products &amp; Brands in Kenya", page("Dream Skin Haven | Best Skincare"), "dreamskinhaven.co.ke"), "Dream Skin Haven");
});
test("a good held name is kept", () => {
  assert.equal(storeName("Chef's Depot", page("Buy knives | Chefs Depot"), "chefsdepot.co.za"), "Chef's Depot");
});
test("bookable and payable services are not shops; school uniforms are", () => {
  assert.ok(serviceTrade("Panorama Park Hotel", page("Panorama Park Hotel - Naivasha")));
  assert.ok(serviceTrade("REGENT BUSINESS SCHOOL", page("Regent")));
  assert.ok(serviceTrade("Amaco", page("Africa Merchant Assurance Co. Ltd")));
  assert.equal(serviceTrade("Uniform Hub", page("School uniforms and school shoes online")), null);
  assert.equal(serviceTrade("Dignity Furniture Kenya", page("Dignity Furniture Kenya")), null);
});
