import { test } from "node:test";
import assert from "node:assert/strict";
import { magentoGateways, correctPayments } from "./magento-gateways.mjs";

// Cut from iStore's homepage, 2026-12-23.
const CONFIG = `<script type="text/x-magento-init">{"*":{"Magento_Customer/js/section-config":{"sections":{"paypal\\/express\\/placeorder":["cart"],"braintree\\/paypal\\/placeorder":["ammessages"],"authorizenet\\/directpost_payment\\/place":["ammessages"],"ozow\\/ozow\\/placeorder":["cart"],"braintree\\/googlepay\\/placeorder":["cart"]}}}}</script>`;
const LOGOS = `<img src="/media/wysiwyg/payment_logo/apple_pay.png" alt="apple pay"><img src="/x/payflex.png">`;

test("methods Magento merely ships with are not offered; an installed module's route is", () => {
  assert.deepEqual(magentoGateways(CONFIG), ["Ozow"]);
  assert.deepEqual(magentoGateways(CONFIG + LOGOS), ["Apple Pay", "Ozow"]);
});
test("a shipped module's own files are not evidence, a payment SDK or logo is", () => {
  assert.deepEqual(magentoGateways(`<script src="/static/version17/frontend/V/b/en_US/PayPal_Braintree/js/b.js"></script>`), []);
  assert.deepEqual(magentoGateways(`<script>require(["Magento_Paypal/js/order-review"])</script>`), []);
  assert.deepEqual(magentoGateways(`<script src="https://js.braintreegateway.com/web/3.97/js/client.min.js"></script>`), ["Braintree"]);
  assert.deepEqual(magentoGateways(`<img src="/media/logos/paypal.svg">`), ["PayPal"]);
});
test("correcting a saved list removes only the false names", () => {
  const page = CONFIG + LOGOS;
  assert.equal(correctPayments("Braintree; PayPal; Apple Pay; Google Pay; Authorize.Net; Ozow", page), "Apple Pay; Ozow");
  assert.equal(correctPayments("Braintree; PayPal; Authorize.Net; Peach Payments", page), "Peach Payments; Apple Pay; Ozow");
  assert.equal(correctPayments("Braintree; PayPal", CONFIG.replace(/,"ozow[^\]]*\]/, "")), null);
  assert.equal(correctPayments(null, "<p>hi</p>"), null);
});
