/** Terrain's MCP server: five tools over the SAME functions as the REST API (lib/api-v1), behind the
 *  same API key, plan gate, rate limit, metering and request log. There is no second data path.
 *
 *  Stateless: app/api/mcp/route.ts builds one server per request (closing over the caller), which is
 *  what lets it run on Vercel functions with no session store.
 *
 *  The work here is the tool descriptions and small outputs: an assistant reads every word of them,
 *  and every row it gets back costs it context. So: compact rows (lib/api-v1 drops empty fields),
 *  limit ≤ 25, a next_cursor instead of pages, and descriptions that steer it to count before it
 *  searches and to look up real filter values instead of guessing. */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ApiCaller } from "./api-auth";
import { chargeExport } from "./export-gate";
import { logApiRequest } from "./api-usage";
import {
  ApiFail, FILTER_KINDS, SORT_KEYS, accountInfo, countStores, filterValues, getStore, parseFilters, searchStores,
  type FilterInput,
} from "./api-v1";

export const MCP_MAX_LIMIT = 25;

const list = (what: string) => z.array(z.string()).optional().describe(what);

/** Filters, named exactly as the REST query parameters so parseFilters reads both. */
const FILTERS = {
  country: list("ISO country codes, e.g. [\"ZA\",\"KE\",\"NG\"]. Terrain covers 27 African markets."),
  platform: list("Ecommerce platform, e.g. [\"Shopify\"], [\"WooCommerce\"], [\"Wix\"]. Exact names via list_filter_values(kind: \"platform\")."),
  payment: list("Payment providers seen at checkout, e.g. [\"Paystack\"], [\"PayFast\"], [\"M-Pesa\"]. Substring match."),
  app: list("Shopify app slugs, e.g. [\"klaviyo-email-marketing\"]. Get real slugs from list_filter_values(kind: \"app\")."),
  tech: list("Third-party technology on any platform, e.g. [\"Klaviyo\"], [\"Gorgias\"]. Substring match."),
  plugin: list("WordPress / other CMS plugins. Substring match."),
  shipping: list("Shipping / courier providers. Substring match."),
  category: list("Store category. Values via list_filter_values(kind: \"category\")."),
  band: list("Revenue band. Values via list_filter_values(kind: \"band\")."),
  city: list("City names."),
  contact_type: list("Best contact's quality: named, role_targeted, role_generic, form_only, none."),
  q: z.string().max(100).optional().describe("Text match on store domain or name."),
  plus: z.boolean().optional().describe("Shopify Plus stores only."),
  has_email: z.boolean().optional().describe("Only stores with a contact email."),
  reachable_contact: z.boolean().optional().describe("Only stores whose email reaches a person and can receive mail."),
  has_whatsapp: z.boolean().optional().describe("Only stores with a WhatsApp number."),
  no_payment: z.boolean().optional().describe("Checked, and no payment provider found."),
  grouped: z.boolean().optional().describe("Only stores whose operator runs other stores too."),
  launched_days: z.number().int().min(1).max(3650).optional().describe("Launched within this many days."),
  discovered_days: z.number().int().min(1).max(3650).optional().describe("First tracked by Terrain within this many days."),
  migrated_days: z.number().int().min(1).max(3650).optional().describe("Moved platform within this many days."),
  status: z.enum(["migrated", "dead"]).optional().describe("Show closed or migrated stores instead of live ones."),
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const json = (v: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(v) }] });
const fail = (message: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: message }] });

function filterInput(args: Record<string, unknown>): FilterInput {
  const out: FilterInput = {};
  for (const k of Object.keys(FILTERS)) {
    const v = args[k];
    if (v !== undefined) out[k] = v as FilterInput[string];
  }
  return out;
}

export function buildMcpServer(caller: ApiCaller): McpServer {
  const server = new McpServer(
    { name: "terrain", title: "Terrain", version: "1.0.0" },
    {
      instructions:
        "Terrain tracks ecommerce stores across 27 African markets: platform, apps, payment providers, revenue band, traffic rank, launch date and contacts. " +
        "Call count_stores before search_stores to size a question. Use list_filter_values to get real app, payment and category names rather than guessing. " +
        "Contact details cost the user's monthly allowance, so ask for them (include_contacts) only when the user wants to reach the stores.",
    },
  );

  /** Run one tool: errors become readable tool errors, contact rows are charged, every call is logged. */
  const run = (tool: string, work: () => Promise<{ body: unknown; rows?: number; charge?: number }>) => async (): Promise<CallToolResult> => {
    const t0 = Date.now();
    let status = 200, rows = 0, charged = 0;
    try {
      const out = await work();
      rows = out.rows ?? 0;
      if (out.charge) {
        const c = await chargeExport(caller.email, caller.admin, out.charge);
        if (!c.ok) {
          status = 403;
          return fail("This month's contact-row allowance is used up. Search again without include_contacts, or wait for the new month.");
        }
        charged = out.charge;
      }
      return json(out.body);
    } catch (e) {
      if (e instanceof ApiFail) { status = e.status; return fail(e.message); }
      status = 500;
      console.error(`mcp ${tool}:`, e);
      return fail("Something went wrong on Terrain's side. Try again shortly.");
    } finally {
      await logApiRequest({ keyId: caller.keyId, email: caller.email, endpoint: `mcp:${tool}`, status, rows, charged, ms: Date.now() - t0 });
    }
  };

  server.registerTool("count_stores", {
    title: "Count stores",
    description: "Count the stores matching some filters. Free and fast: use it first to size a question (\"how many Shopify stores in Kenya take M-Pesa?\") before searching.",
    // strict(): an unknown argument ("countries") is an error, never silently dropped — a dropped
    // filter returns the whole market, the worst possible answer.
    inputSchema: z.object(FILTERS).strict(),
    annotations: READ_ONLY,
  }, (args) => run("count_stores", async () => {
    const r = await countStores(caller, parseFilters(filterInput(args)));
    return { body: { count: r.count } };
  })());

  server.registerTool("search_stores", {
    title: "Search stores",
    description:
      `Find stores matching filters. Returns up to ${MCP_MAX_LIMIT} compact rows (domain, name, country, platform, revenue band, traffic rank, apps, payments, technologies, launch date) ` +
      "and a next_cursor for more. Empty fields are left out. Set include_contacts only when the user wants to contact the stores: each row returned with a contact counts against their monthly allowance.",
    inputSchema: z.object({
      ...FILTERS,
      sort: z.enum(SORT_KEYS as [string, ...string[]]).optional().describe("Order: sales (biggest revenue first, default), traffic, new, launched, discovered, catalog, score, name."),
      limit: z.number().int().min(1).max(MCP_MAX_LIMIT).optional().describe(`Rows to return, 1–${MCP_MAX_LIMIT}. Default 10.`),
      cursor: z.string().optional().describe("next_cursor from a previous search_stores call, to get the next page."),
      include_contacts: z.boolean().optional().describe("Add email, contact name/role, WhatsApp and phone. Charged per row that has one."),
    }).strict(),
    annotations: READ_ONLY,
  }, (args) => run("search_stores", async () => {
    const r = await searchStores(caller, parseFilters(filterInput(args)), {
      limit: args.limit ?? 10, cursor: args.cursor, sort: args.sort, contacts: args.include_contacts === true,
    });
    return {
      body: { stores: r.data, next_cursor: r.next_cursor, total: r.total, contact_rows_charged: r.contactRows },
      rows: r.data.length, charge: r.contactRows,
    };
  })());

  server.registerTool("get_store", {
    title: "Get one store",
    description: "Everything Terrain knows about one store by its domain: platform and version, apps, plugins, payments, shipping, revenue band, traffic, brands it sells, who built it, socials, dates. include_contacts adds contact details (charged as one row).",
    inputSchema: {
      domain: z.string().min(3).max(253).describe("The store's domain, e.g. example.co.za."),
      include_contacts: z.boolean().optional().describe("Add email, contact name/role, WhatsApp, phone and contact form. Charged as one row if it has any."),
    },
    annotations: READ_ONLY,
  }, (args) => run("get_store", async () => {
    const r = await getStore(caller, args.domain, { contacts: args.include_contacts === true });
    if (!r) throw new ApiFail(404, "not_found", `Terrain has no store '${args.domain}' in this plan's data.`);
    return { body: r.store, rows: 1, charge: r.contactRows };
  })());

  server.registerTool("list_filter_values", {
    title: "List filter values",
    description: "The most common values of one filter (top 40, with store counts), so filters use real names. For example kind \"payment\" with country [\"NG\"] lists the payment providers Nigerian stores use. kind \"app\" is Shopify apps.",
    inputSchema: {
      kind: z.enum(FILTER_KINDS as [string, ...string[]]).describe("Which filter to list values for."),
      country: list("Narrow to these countries."),
      platform: list("Narrow to these platforms."),
    },
    annotations: READ_ONLY,
  }, (args) => run("list_filter_values", async () => {
    const values = await filterValues(caller, args.kind, parseFilters({ country: args.country, platform: args.platform }));
    return { body: { kind: args.kind, values } };
  })());

  server.registerTool("my_usage", {
    title: "My usage",
    description: "The user's Terrain plan, contact rows used and left this month, and the API rate limit. Use it to explain why a request was refused.",
    annotations: READ_ONLY,
  }, () => run("my_usage", async () => ({ body: await accountInfo(caller) }))());

  return server;
}
