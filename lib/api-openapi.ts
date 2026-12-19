/** OpenAPI 3.1 description of /api/v1, served at /api/v1/openapi.json. Parameter lists are built from
 *  the same constants the parser uses (lib/api-v1), so the spec can't advertise a filter the API
 *  rejects or miss one it accepts. */

import { FILTER_KINDS, MAX_LIMIT, SORT_KEYS } from "./api-v1";
import { RATE_PER_MINUTE } from "./api-usage";

const list = (name: string, description: string) => ({
  name, in: "query", required: false, description: `${description} Comma-separated or repeated.`,
  schema: { type: "array", items: { type: "string" } }, style: "form", explode: false,
});
const bool = (name: string, description: string) => ({ name, in: "query", required: false, description, schema: { type: "boolean" } });
const days = (name: string, description: string) => ({ name, in: "query", required: false, description, schema: { type: "integer", minimum: 1, maximum: 3650 } });

/** Every search filter, as documented. Exported for the docs page (app/docs/api), which renders it as a table. */
export const FILTERS = [
  { name: "q", in: "query", required: false, description: "Text match on domain or store name.", schema: { type: "string", maxLength: 100 } },
  list("country", "ISO 3166 alpha-2 codes, e.g. ZA,KE,NG."),
  list("platform", "e.g. Shopify, WooCommerce, Wix. See /filters/platform."),
  list("category", "Store category. See /filters/category."),
  list("city", "City name."),
  list("theme", "Storefront theme name."),
  list("band", "Revenue band. See /filters/band."),
  list("payment", "Payment provider seen at checkout, e.g. Paystack, PayFast. Matches by substring."),
  list("shipping", "Shipping / courier provider. Substring match."),
  list("app", "Shopify app slug, e.g. klaviyo-email-marketing. See /filters/app."),
  list("plugin", "WordPress / other CMS plugin. Substring match."),
  list("tech", "Third-party technology on any platform, e.g. Klaviyo, Gorgias. Substring match."),
  list("activity", "Activity tier. See /filters/activity."),
  list("hosting", "Hosting provider (open-source platforms)."),
  list("email_provider", "Mailbox provider behind the domain's MX, e.g. Google Workspace."),
  list("dns_tool", "Tools verified in DNS (SPF/DKIM/verification records)."),
  list("contact_type", "Quality of the best contact: named, role_targeted, role_generic, form_only, none."),
  list("not_trading", "Only stores the checkout check found not trading, for these reasons."),
  bool("plus", "Shopify Plus only."),
  bool("has_email", "Has a contact email."),
  bool("reachable_contact", "Has an email that reaches a person and can receive mail."),
  bool("deliverable", "Drop addresses whose domain has no MX."),
  bool("has_whatsapp", "Has a WhatsApp number."),
  bool("no_payment", "Checked, and no payment provider found."),
  bool("grouped", "Run by an operator with other stores."),
  bool("hide_not_trading", "Hide stores that are definitely not trading."),
  days("launched_days", "Launched within N days."),
  days("discovered_days", "First tracked by Terrain within N days."),
  days("migrated_days", "Moved platform within N days."),
  { name: "status", in: "query", required: false, description: "Show stores in a terminal state instead of live ones.", schema: { type: "string", enum: ["migrated", "dead"] } },
  { name: "tier", in: "query", required: false, description: "Terrain's top-100 / top-500 lists.", schema: { type: "string", enum: ["top100", "top500"] } },
];

const INCLUDE = {
  name: "include", in: "query", required: false,
  description: "`contacts` adds email, contact name/role, WhatsApp and phone. Each returned row that carries a contact counts against your monthly row allowance.",
  schema: { type: "string", enum: ["contacts"] },
};

const err = (description: string) => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } });
const ERRORS = {
  "400": err("Bad parameter. The message names it."),
  "401": err("Missing, unknown or revoked API key."),
  "403": err("Plan doesn't include the API, subscription inactive, or allowance used up."),
  "429": err(`Rate limited (${RATE_PER_MINUTE}/min per key) or a search already running on this key. See Retry-After.`),
  "503": err("Query timed out or data not cached yet. See Retry-After."),
};

const STORE = {
  type: "object",
  description: "Empty fields are omitted rather than returned as null.",
  properties: {
    domain: { type: "string" }, name: { type: "string" }, country: { type: "string" }, city: { type: "string" },
    platform: { type: "string" }, category: { type: "string" }, plus: { type: "boolean" }, activity: { type: "string" },
    revenue_band: { type: "string" }, est_monthly_sales_usd: { type: "integer" },
    product_count: { type: "integer" }, aov_usd: { type: "integer" },
    traffic_rank: { type: "integer", description: "Chrome UX Report rank bucket; 1000 = top 1k sites. Smaller is bigger." },
    payments: { type: "array", items: { type: "string" } }, apps: { type: "array", items: { type: "string" } },
    technologies: { type: "array", items: { type: "string" } }, plugins: { type: "array", items: { type: "string" } },
    launched_at: { type: "string", format: "date" }, discovered_at: { type: "string", format: "date" },
    instagram: { type: "string" }, facebook: { type: "string" }, tiktok: { type: "string" },
    contacts: { $ref: "#/components/schemas/Contacts" },
  },
};

export function openApiSpec() {
  return {
    openapi: "3.1.0",
    info: {
      title: "Terrain API",
      version: "1.0.0",
      description: "Search Terrain's ecommerce store data for Africa. Partner plan. Create a key under Account → API keys on heyterrain.com and send it as `Authorization: Bearer trn_live_…`. Use /stores/count before /stores to size a search.",
    },
    servers: [{ url: "https://heyterrain.com/api/v1" }],
    security: [{ bearer: [] }],
    paths: {
      "/stores": {
        get: {
          operationId: "searchStores", summary: "Search stores",
          parameters: [
            ...FILTERS,
            { name: "sort", in: "query", required: false, schema: { type: "string", enum: SORT_KEYS, default: "sales" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: 25 } },
            { name: "cursor", in: "query", required: false, description: "next_cursor from the previous page.", schema: { type: "string" } },
            INCLUDE,
          ],
          responses: {
            "200": { description: "A page of stores.", content: { "application/json": { schema: {
              type: "object", properties: {
                data: { type: "array", items: { $ref: "#/components/schemas/Store" } },
                next_cursor: { type: ["string", "null"] },
                total: { type: ["integer", "null"], description: "Matching stores when already known; otherwise null (use /stores/count)." },
                rows_charged: { type: "integer" },
              } } } } },
            ...ERRORS,
          },
        },
      },
      "/stores/count": {
        get: {
          operationId: "countStores", summary: "Count stores matching a filter (free)",
          parameters: FILTERS,
          responses: { "200": { description: "Count.", content: { "application/json": { schema: { type: "object", properties: { count: { type: "integer" } } } } } }, ...ERRORS },
        },
      },
      "/stores/{domain}": {
        get: {
          operationId: "getStore", summary: "One store, everything visible",
          parameters: [{ name: "domain", in: "path", required: true, schema: { type: "string" }, example: "example.co.za" }, INCLUDE],
          responses: {
            "200": { description: "The store.", content: { "application/json": { schema: { type: "object", properties: { data: { $ref: "#/components/schemas/Store" } } } } } },
            "404": err("Not in your plan's data."),
            ...ERRORS,
          },
        },
      },
      "/filters/{kind}": {
        get: {
          operationId: "listFilterValues", summary: "Most common values of a filter (top 40)",
          parameters: [
            { name: "kind", in: "path", required: true, schema: { type: "string", enum: FILTER_KINDS } },
            list("country", "Narrow to these countries."),
            list("platform", "Narrow to these platforms."),
          ],
          responses: { "200": { description: "Values with store counts.", content: { "application/json": { schema: {
            type: "object", properties: { kind: { type: "string" }, data: { type: "array", items: { type: "object", properties: { value: { type: "string" }, count: { type: "integer" } } } } } } } } }, ...ERRORS },
        },
      },
      "/me": {
        get: {
          operationId: "me", summary: "Key, plan, monthly usage and rate limit",
          responses: { "200": { description: "Account info." }, ...ERRORS },
        },
      },
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "trn_live_… API key" } },
      schemas: {
        Store: STORE,
        Contacts: {
          type: "object", description: "Only with include=contacts.",
          properties: {
            email: { type: "string" }, type: { type: "string" }, name: { type: "string" }, role: { type: "string" },
            deliverable: { type: "boolean" }, whatsapp: { type: "string" }, phone: { type: "string" }, linkedin: { type: "string" },
          },
        },
        Error: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } } },
      },
    },
  };
}
