import { test } from "node:test";
import assert from "node:assert/strict";
import { stackOf } from "./crux-sweep.mjs";

test("a store page gives its stack and email", () => {
  const html = `<link href="/wp-content/themes/flatsome/style.css"><script src="/wp-content/plugins/woocommerce/a.js"></script>
    <script src="https://static.klaviyo.com/x.js"></script><a href="mailto:hello@glow.co.ke">mail</a>`;
  const s = stackOf(html, "woocommerce", "glow.co.ke");
  assert.equal(s.theme, "flatsome");
  assert.match(s.plugins, /woocommerce/);
  assert.match(s.tech, /Klaviyo/);
  assert.equal(s.email, "hello@glow.co.ke");
});
test("a store named by DNS alone has none, and nothing is undefined", () => {
  const s = stackOf("", "shopify", "a.com");
  assert.ok(Object.values(s).every((v) => v === null));
  assert.ok(Object.values(stackOf("<html></html>", "custom", "a.com")).every((v) => v !== undefined));
});
