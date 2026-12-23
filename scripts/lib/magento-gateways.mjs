// Which payment methods a Magento homepage shows the shop really offers.
//
// Magento prints the routes of every module it SHIPS with in a config block on every page ("which cart data
// to reload after which request"): braintree/paypal/placeorder, authorizenet/directpost_payment/place,
// paypal/express/placeorder. They are there whether or not the shop uses them, and reading them as evidence
// put Braintree and Authorize.Net on iStore, Polo and Converse (found 2026-12-23), which take neither.
// So: built-in methods count only from the rest of the page (a logo, a button, a payment SDK). A route from a
// module the shop had to INSTALL (ozow/ozow/placeorder) still counts; nobody adds one by accident.

export const GATEWAYS = [
  [/braintree/i, "Braintree"], [/paypal/i, "PayPal"], [/amazon.?pay|amazonpayments/i, "Amazon Pay"],
  [/apple.?pay/i, "Apple Pay"], [/google.?pay/i, "Google Pay"], [/stripe/i, "Stripe"],
  [/adyen/i, "Adyen"], [/klarna/i, "Klarna"], [/afterpay|clearpay/i, "Afterpay"],
  [/authorize\.?net|authorizenet/i, "Authorize.Net"], [/payfast/i, "PayFast"],
  [/\bpayu\b|payumoney/i, "PayU"], [/peach.?payment/i, "Peach Payments"], [/paystack/i, "Paystack"],
  [/\byoco\b/i, "Yoco"], [/\bozow\b/i, "Ozow"], [/flutterwave/i, "Flutterwave"], [/paygate/i, "PayGate"],
  [/mollie/i, "Mollie"], [/razorpay/i, "Razorpay"], [/checkout\.com/i, "Checkout.com"],
];
const BUILT_IN = new Set(["Braintree", "PayPal", "Amazon Pay", "Apple Pay", "Google Pay", "Klarna", "Authorize.Net"]);

/** Everything on the page that names a method, shipped code included: what the probe used to save. */
export const namedOnPage = (html) => GATEWAYS.filter(([re]) => re.test(html)).map(([, n]) => n);

// Inline config (JSON in <script type="text/x-magento-init">, requirejs settings) and the files of the
// modules Magento ships. An inline script that is not Magento config is kept: that is where SDKs load.
const CONFIG = /<script\b[^>]*text\/x-magento-init[^>]*>[\s\S]*?<\/script>|data-mage-init=(?:'[^']*'|"[^"]*")/gi;
const SHIPPED_FILE = /["'(][^"'()\s<>]*\b(?:PayPal_Braintree|Magento_[A-Za-z]+|Amazon_[A-Za-z]+|Klarna_[A-Za-z]+)\/[^"'()\s<>]*/g;

export function magentoGateways(html) {
  const page = String(html || "");
  const shown = new Set(namedOnPage(page.replace(CONFIG, " ").replace(SHIPPED_FILE, " ")));
  const installed = namedOnPage(page).filter((n) => !BUILT_IN.has(n));
  return GATEWAYS.map(([, n]) => n).filter((n) => shown.has(n) || installed.includes(n));
}

/** The saved list corrected from one page: drop what only Magento's own code named, add what the page shows.
 *  A method saved from elsewhere (a checkout read, an import) that this page never mentions is kept. */
export function correctPayments(saved, html) {
  const now = magentoGateways(html), wrong = new Set(namedOnPage(html).filter((n) => !now.includes(n)));
  const kept = String(saved || "").split(/\s*[;,]\s*/).filter((n) => n && !wrong.has(n));
  return [...new Set([...kept, ...now])].join("; ") || null;
}
