import { Code, C, H2, P, Table, Toc, DocLink } from "../ui";
import { MCP_MAX_LIMIT } from "@/lib/api-v1";
import { RATE_PER_MINUTE } from "@/lib/api-usage";

export const metadata = {
  title: "Terrain MCP server — docs",
  description: "Connect Claude, Cursor or VS Code to Terrain's African ecommerce data with the Model Context Protocol.",
};
export const dynamic = "force-static";

const URL = "https://heyterrain.com/api/mcp";

export default function McpDocs() {
  return (
    <article className="pb-8">
      <header className="mt-10">
        <span className="text-xs font-semibold uppercase tracking-[0.16em] text-cyan">Developer docs</span>
        <h1 className="mt-3 font-display text-4xl leading-[1.05] tracking-tight md:text-5xl">Terrain MCP server</h1>
        <P>
          Ask your AI assistant about African ecommerce, and it answers from Terrain&apos;s data. The{" "}
          <a href="https://modelcontextprotocol.io" className="text-cyan underline decoration-cyan/30 underline-offset-2">Model Context Protocol</a>{" "}
          lets Claude, Cursor, VS Code and other assistants call Terrain directly, with the same data, plan and limits as
          the <DocLink href="/docs/api">REST API</DocLink>.
        </P>
      </header>

      <Toc items={[["setup", "Set up"], ["connector", "claude.ai & ChatGPT"], ["claude-code", "Claude Code"], ["claude-desktop", "Claude Desktop (key)"], ["cursor", "Cursor"],
        ["vscode", "VS Code"], ["tools", "Tools"], ["examples", "Things to ask"], ["usage", "Contacts & limits"]]} />

      <H2 id="setup">Set up</H2>
      <P>
        MCP access is on the <strong className="text-cream">Partner plan</strong>. There are two ways to connect, and both reach the same data:
      </P>
      <Table head={["", "How", "Best for"]} rows={[
        ["Sign in", "Add the server URL; your app opens Terrain's sign-in and asks you to approve it.", "claude.ai, Claude Desktop, ChatGPT, Claude Code"],
        ["API key", <span key="k">Create a key under <DocLink href="/account">Account → API keys</DocLink> and send it as a bearer token.</span>, "Cursor, VS Code, scripts, anything without sign-in"],
      ]} />
      <Table head={["", ""]} rows={[
        ["Server URL", <C key="u">{URL}</C>],
        ["Transport", "Streamable HTTP"],
        ["Auth", <span key="a">OAuth 2.1 sign-in, or <C>Authorization: Bearer trn_live_…</C></span>],
      ]} />
      <P>
        Apps you connect by signing in are listed under Account → Connected apps, where you can disconnect them. Treat an API key like a password:
        anyone holding it can use your allowance, so revoke it under Account if it leaks.
      </P>

      <H2 id="connector">claude.ai, Claude Desktop &amp; ChatGPT</H2>
      <P>
        In Claude, open Settings → Connectors → <strong className="text-cream">Add custom connector</strong>, name it Terrain and paste the server URL.
        Claude opens Terrain in your browser: sign in with your email link, approve the connection, and you&apos;re back in Claude with the tools ready.
        On a Team or Enterprise workspace an owner may need to add the connector first.
      </P>
      <P>
        In ChatGPT, add a custom connector (developer mode) with the same URL and choose OAuth. The sign-in and approval are the same.
      </P>
      <Code>{URL}</Code>

      <H2 id="claude-code">Claude Code</H2>
      <Code label="Terminal — sign in">{`claude mcp add --transport http terrain ${URL}`}</Code>
      <P>Then run <C>/mcp</C> inside Claude Code, pick <C>terrain</C> and choose Authenticate to sign in. Or skip the sign-in and use a key:</P>
      <Code label="Terminal — API key">{`claude mcp add --transport http terrain ${URL} \\
  --header "Authorization: Bearer trn_live_…"`}</Code>

      <H2 id="claude-desktop">Claude Desktop with an API key</H2>
      <P>
        The connector above is simplest. To use a key instead, add this to <C>claude_desktop_config.json</C> (Settings → Developer → Edit Config) and restart Claude Desktop. It uses{" "}
        <C>mcp-remote</C> to connect to a remote server with a header, which needs Node.js installed.
      </P>
      <Code label="claude_desktop_config.json">{`{
  "mcpServers": {
    "terrain": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${URL}",
               "--header", "Authorization: Bearer \${TERRAIN_KEY}"],
      "env": { "TERRAIN_KEY": "trn_live_…" }
    }
  }
}`}</Code>

      <H2 id="cursor">Cursor</H2>
      <P>Add to <C>~/.cursor/mcp.json</C> (all projects) or <C>.cursor/mcp.json</C> (one project):</P>
      <Code label="mcp.json">{`{
  "mcpServers": {
    "terrain": {
      "url": "${URL}",
      "headers": { "Authorization": "Bearer trn_live_…" }
    }
  }
}`}</Code>

      <H2 id="vscode">VS Code</H2>
      <P>Add to <C>.vscode/mcp.json</C>. VS Code asks for the key once and stores it securely, so it never sits in the file:</P>
      <Code label=".vscode/mcp.json">{`{
  "servers": {
    "terrain": {
      "type": "http",
      "url": "${URL}",
      "headers": { "Authorization": "Bearer \${input:terrain-key}" }
    }
  },
  "inputs": [
    { "type": "promptString", "id": "terrain-key", "description": "Terrain API key", "password": true }
  ]
}`}</Code>

      <H2 id="tools">Tools</H2>
      <P>All five tools only read data. The assistant is told to count before it searches, and to look up real filter values instead of guessing names.</P>
      <Table head={["Tool", "What it does", "Charged?"]} rows={[
        [<C key="t">count_stores</C>, "How many stores match some filters.", "Free"],
        [<C key="t">search_stores</C>, `Up to ${MCP_MAX_LIMIT} compact rows per call (domain, name, country, platform, revenue band, traffic rank, apps, payments, technologies, launch date) and a cursor for more.`, "Only rows returned with contacts"],
        [<C key="t">get_store</C>, "Everything about one domain: apps, plugins, payments, shipping, brands sold, who built it, socials, dates.", "One row, only with contacts"],
        [<C key="t">list_filter_values</C>, "The most common apps, payment providers, categories, platforms and more, with store counts. Can be narrowed to a country or platform.", "Free"],
        [<C key="t">my_usage</C>, "Your plan, contact rows used and left this month, and the rate limit.", "Free"],
      ]} />
      <P>The filters are the same as the REST API&apos;s (<DocLink href="/docs/api#filters">full list</DocLink>). An argument the server doesn&apos;t recognise is rejected rather than ignored.</P>

      <H2 id="examples">Things to ask</H2>
      <ul className="mt-3 max-w-3xl list-disc space-y-2 pl-5 text-cream/70">
        <li>How many Shopify stores in Kenya take M-Pesa?</li>
        <li>Which payment providers do Nigerian stores use most?</li>
        <li>List the biggest South African Shopify Plus stores that use Klaviyo.</li>
        <li>Which WooCommerce stores in Ghana launched in the last 90 days?</li>
        <li>What apps does example.co.za run, and who built it?</li>
        <li>Find 20 beauty stores in South Africa with a named contact, and give me their emails.</li>
      </ul>

      <H2 id="usage">Contacts &amp; limits</H2>
      <P>
        Store data is free to read. Contact details (email, contact name and role, WhatsApp, phone) come back only when the assistant asks for them, which it
        does when you ask to reach the stores. Each row returned with a contact counts against your monthly allowance, the same allowance as exports.
        Ask the assistant to run <C>my_usage</C> to see what&apos;s left.
      </P>
      <P>
        Each key gets {RATE_PER_MINUTE} requests a minute and one search at a time. A query that runs past 8 seconds is stopped, and the assistant is told to narrow it.
        These are the same limits as the REST API (<DocLink href="/docs/api#limits">details</DocLink>).
      </P>
    </article>
  );
}
