import { Code, C, H2, P, Table, Toc, DocLink } from "../ui";
import { FILTERS } from "@/lib/api-openapi";
import { FILTER_KINDS, MAX_DEPTH, MAX_LIMIT, SORT_KEYS } from "@/lib/api-v1";
import { RATE_PER_MINUTE } from "@/lib/api-usage";

export const metadata = {
  title: "Terrain API — docs",
  description: "Search Terrain's ecommerce store data for Africa over a REST API: filters, pagination, contacts, rate limits and errors.",
};
export const dynamic = "force-static";

const BASE = "https://heyterrain.com/api/v1";

type Param = { name: string; description?: string; schema: { type: string; enum?: readonly string[]; items?: unknown; minimum?: number; maximum?: number } };
const typeOf = (p: Param) =>
  p.schema.type === "array" ? "list" : p.schema.enum ? p.schema.enum.join(" | ") : p.schema.type === "integer" ? `integer ${p.schema.minimum}–${p.schema.maximum}` : p.schema.type;

const EXAMPLE_STORE = `{
  "data": [
    {
      "domain": "example.co.za",
      "name": "Example Store",
      "country": "ZA",
      "city": "Cape Town",
      "platform": "Shopify",
      "category": "Apparel",
      "plus": true,
      "revenue_band": "R1m–R5m",
      "est_monthly_sales_usd": 120000,
      "product_count": 640,
      "aov_usd": 38,
      "traffic_rank": 10000,
      "traffic_rank_month": "202610",
      "payments": ["PayFast", "Shopify Payments"],
      "apps": ["Klaviyo: Email Marketing & SMS", "Judge.me Product Reviews"],
      "technologies": ["Klaviyo", "Google Analytics", "Shopify"],
      "launched_at": "2021-03-14",
      "discovered_at": "2026-09-21",
      "instagram": "https://instagram.com/example"
    }
  ],
  "next_cursor": "eyJvIjoyNX0",
  "total": 1881,
  "rows_charged": 0
}`;

const CONTACTS = `"contacts": {
  "email": "hello@example.co.za",
  "type": "named",
  "name": "Thandi",
  "role": "Founder",
  "deliverable": true,
  "whatsapp": "+27…",
  "phone": "+27…"
}`;

export default function ApiDocs() {
  const filterRows = (FILTERS as unknown as Param[]).map((p) => [<C key="n">{p.name}</C>, <span key="t" className="whitespace-nowrap text-cream/50">{typeOf(p)}</span>, p.description ?? ""]);

  return (
    <article className="pb-8">
      <header className="mt-10">
        <span className="text-xs font-semibold uppercase tracking-[0.16em] text-cyan">Developer docs</span>
        <h1 className="mt-3 font-display text-4xl leading-[1.05] tracking-tight md:text-5xl">Terrain REST API</h1>
        <P>
          Search the stores Terrain tracks across 27 African markets: platform, apps, payment providers, revenue band,
          traffic rank, launch date and, when you ask for them, contacts. The data and the plan limits are the same as in the app.
          Prefer to ask in plain English? The <DocLink href="/docs/mcp">MCP server</DocLink> puts the same data inside Claude, Cursor or VS Code.
        </P>
      </header>

      <Toc items={[["auth", "Authentication"], ["quickstart", "Quick start"], ["endpoints", "Endpoints"], ["search", "Searching"],
        ["filters", "Filters"], ["contacts", "Contacts & usage"], ["limits", "Rate limits"], ["errors", "Errors"], ["openapi", "OpenAPI"]]} />

      <H2 id="auth">Authentication</H2>
      <P>
        The API is on the <strong className="text-cream">Partner plan</strong>. Create a key under{" "}
        <DocLink href="/account">Account → API keys</DocLink>. It is shown once, so store it somewhere safe. Each seat can hold up to 5 live keys.
        A key acts as you: same plan, same data, same monthly allowance, and it stops working if the subscription lapses or the key is revoked.
      </P>
      <P>Send it on every request as a bearer token:</P>
      <Code>{`Authorization: Bearer trn_live_…`}</Code>

      <H2 id="quickstart">Quick start</H2>
      <P>Check your key works. <C>/me</C> returns your plan, this month&apos;s usage and the rate limit:</P>
      <Code label="curl">{`curl ${BASE}/me \\
  -H "Authorization: Bearer $TERRAIN_KEY"`}</Code>
      <P>Then count before you search. This asks how many Shopify stores in Kenya take M-Pesa:</P>
      <Code label="curl">{`curl "${BASE}/stores/count?country=KE&platform=Shopify&payment=M-Pesa" \\
  -H "Authorization: Bearer $TERRAIN_KEY"

{"count": 252}`}</Code>

      <H2 id="endpoints">Endpoints</H2>
      <P>Base URL <C>{BASE}</C>. Every endpoint is <C>GET</C> and returns JSON.</P>
      <Table head={["Endpoint", "Returns", "Charged?"]} rows={[
        [<C key="a">/stores</C>, `A page of stores matching the filters (up to ${MAX_LIMIT}).`, "Only rows returned with contacts"],
        [<C key="a">/stores/count</C>, "How many stores match the filters.", "Free"],
        [<C key="a">/stores/{"{domain}"}</C>, "Everything visible about one store: apps, plugins, payments, shipping, brands, who built it, socials, dates.", "One row, only with contacts"],
        [<C key="a">/filters/{"{kind}"}</C>, "The 40 most common values of a filter, with store counts. Narrow with country / platform.", "Free"],
        [<C key="a">/me</C>, "Your plan, monthly usage and rate limit.", "Free"],
      ]} />

      <H2 id="search">Searching</H2>
      <P>
        <C>/stores</C> takes any of the <a href="#filters" className="text-cyan">filters</a>, plus <C>sort</C>, <C>limit</C> (1–{MAX_LIMIT}, default 25) and <C>cursor</C>.
        Lists can be comma-separated (<C>country=ZA,KE</C>) or repeated (<C>country=ZA&amp;country=KE</C>). Fields with no value are left out of each row rather than sent as null.
      </P>
      <P>Sort options: {SORT_KEYS.map((s, i) => <span key={s}>{i ? ", " : ""}<C>{s}</C></span>)}. The default is <C>sales</C> (biggest estimated revenue first).</P>
      <Code label="curl">{`curl "${BASE}/stores?country=ZA&tech=Klaviyo&plus=true&sort=traffic&limit=25" \\
  -H "Authorization: Bearer $TERRAIN_KEY"`}</Code>
      <Code label="Response">{EXAMPLE_STORE}</Code>
      <P>
        <C>total</C> is filled in when the count is already known, and is otherwise <C>null</C> (call <C>/stores/count</C>).
        To get the next page, pass <C>next_cursor</C> back as <C>cursor</C>. It is <C>null</C> on the last page. Paging stops at {MAX_DEPTH.toLocaleString()} rows deep; past that, narrow the filters.
      </P>
      <Code label="JavaScript">{`const KEY = process.env.TERRAIN_KEY;
const url = new URL("${BASE}/stores");
url.search = new URLSearchParams({ country: "NG", payment: "Paystack", limit: "100" }).toString();

const stores = [];
let cursor = null;
do {
  if (cursor) url.searchParams.set("cursor", cursor);
  const res = await fetch(url, { headers: { Authorization: \`Bearer \${KEY}\` } });
  if (res.status === 429) { await new Promise((r) => setTimeout(r, Number(res.headers.get("Retry-After") ?? 5) * 1000)); continue; }
  if (!res.ok) throw new Error((await res.json()).error.message);
  const page = await res.json();
  stores.push(...page.data);
  cursor = page.next_cursor;
} while (cursor);`}</Code>
      <Code label="Python">{`import os, time, requests

KEY = os.environ["TERRAIN_KEY"]
params = {"country": "NG", "payment": "Paystack", "limit": 100}
stores = []
while True:
    r = requests.get("${BASE}/stores", params=params,
                     headers={"Authorization": f"Bearer {KEY}"})
    if r.status_code == 429:
        time.sleep(int(r.headers.get("Retry-After", 5)))
        continue
    r.raise_for_status()
    page = r.json()
    stores += page["data"]
    if not page["next_cursor"]:
        break
    params["cursor"] = page["next_cursor"]`}</Code>
      <P>
        Not sure of an app, payment or category name? Ask the API rather than guessing. <C>/filters/payment?country=NG</C> lists the payment providers
        Nigerian stores use. <C>/filters/app</C> lists Shopify app slugs. Kinds: {FILTER_KINDS.map((k, i) => <span key={k}>{i ? ", " : ""}<C>{k}</C></span>)}.
      </P>

      <H2 id="filters">Filters</H2>
      <P>
        These work on <C>/stores</C> and <C>/stores/count</C>. Filters combine with AND, and values within one list combine with OR.
        An <strong className="text-cream">unknown parameter is an error</strong> (400), never silently ignored, because a dropped filter would return the whole market.
        By default, results are live stores that are actually selling; use <C>status</C> to see closed or migrated ones.
      </P>
      <Table head={["Parameter", "Type", "Meaning"]} rows={filterRows} />

      <H2 id="contacts">Contacts &amp; usage</H2>
      <P>
        Store data (platform, apps, payments, revenue, traffic, dates, socials) is not charged. Contact details are added only when you ask for
        them with <C>include=contacts</C>, on <C>/stores</C> or <C>/stores/{"{domain}"}</C>:
      </P>
      <Code>{CONTACTS}</Code>
      <P>
        Each returned row that actually carries an email, WhatsApp number or phone counts as one row against your monthly allowance, the same
        allowance as CSV and Sheets exports. Rows without a contact aren&apos;t charged. The response says how many were charged (<C>rows_charged</C>, and the{" "}
        <C>X-Rows-Charged</C> / <C>X-Rows-Remaining</C> headers), and <C>/me</C> shows the running total. <C>type</C> says how good the
        address is (<C>named</C> person, <C>role_targeted</C> such as sales@, <C>role_generic</C> such as info@), and <C>deliverable: false</C> means its domain can&apos;t receive mail.
        Guessed addresses are never returned.
      </P>

      <H2 id="limits">Rate limits</H2>
      <Table head={["Limit", "Value", "When exceeded"]} rows={[
        ["Requests per key", `${RATE_PER_MINUTE} a minute`, <span key="r"><C>429 rate_limited</C> with <C>Retry-After</C></span>],
        ["Searches in flight per key", "1", <span key="r"><C>429 concurrent_search</C>: wait for the first to finish</span>],
        ["Query time", "8 seconds", <span key="r"><C>503 timeout</C>: narrow the filters (a country or platform helps most)</span>],
      ]} />
      <P>Every response carries <C>X-RateLimit-Limit</C>, <C>X-RateLimit-Remaining</C> and <C>X-RateLimit-Reset</C> (seconds until the minute resets).</P>

      <H2 id="errors">Errors</H2>
      <P>Errors share one shape, and the message is written to be shown to a person:</P>
      <Code>{`{ "error": { "code": "bad_request", "message": "Unknown parameter 'contry'. Valid filters: country, platform, …" } }`}</Code>
      <Table head={["Status", "Code", "Meaning"]} rows={[
        ["400", <C key="c">bad_request</C>, "A parameter is unknown or invalid. The message names it."],
        ["401", <C key="c">unauthorized</C>, "No key, or the key is unknown or revoked."],
        ["403", <C key="c">plan_required</C>, "This seat's plan doesn't include the API (Partner only), or it's still on a trial."],
        ["403", <C key="c">forbidden</C>, "The subscription isn't active."],
        ["403", <C key="c">quota_exceeded</C>, "This month's contact-row allowance is used up. Requests without include=contacts still work."],
        ["404", <C key="c">not_found</C>, "No such store in your plan's data, or no such filter kind."],
        ["429", <span key="c"><C>rate_limited</C>, <C>concurrent_search</C></span>, "Slow down; see Retry-After."],
        ["503", <span key="c"><C>timeout</C>, <C>not_cached</C></span>, "The query took too long, or filter values for that combination aren't ready yet. See Retry-After."],
      ]} />

      <H2 id="openapi">OpenAPI</H2>
      <P>
        A machine-readable description of everything above is at <DocLink href="/api/v1/openapi.json">/api/v1/openapi.json</DocLink> (OpenAPI 3.1, no key needed).
        Load it into Postman or Insomnia, generate a client from it, or give it to a GPT as an Action.
      </P>
    </article>
  );
}
