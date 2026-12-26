-- Terrain subscriber schema. Idempotent: safe to run on every boot.

CREATE TABLE IF NOT EXISTS subscribers (
  email              TEXT PRIMARY KEY,
  plan               TEXT NOT NULL DEFAULT 'starter',
  status             TEXT NOT NULL DEFAULT 'trialing',
  trial_ends_at      TIMESTAMPTZ,
  customer_code      TEXT,
  subscription_code  TEXT,
  email_token        TEXT,
  next_payment_date  TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Spent magic-link ids, so a forwarded link can't be replayed.
CREATE TABLE IF NOT EXISTS used_tokens (
  jti         TEXT PRIMARY KEY,
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_used_tokens_expiry ON used_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_subscribers_status ON subscribers(status);

-- Monthly CSV-export quota (Pro). export_month is 'YYYY-MM'; resets when it rolls.
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS export_month TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS export_used INTEGER NOT NULL DEFAULT 0;

-- Extra seats bought on top of the plan's included count. Mirrors the quantity of the
-- seat line item on the Stripe subscription; the webhook is what writes it.
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS extra_seats INTEGER NOT NULL DEFAULT 0;

-- A seat holder is resolved from their inviting org's subscription, which means looking a
-- subscriber up by email DOMAIN rather than by address.
CREATE INDEX IF NOT EXISTS idx_subscribers_domain ON subscribers (split_part(email, '@', 2));

-- Admin-imported "base" stores. Held in a separate pool until published, so a
-- messy import can't pollute the live feed.
CREATE TABLE IF NOT EXISTS imported_stores (
  domain           TEXT PRIMARY KEY,
  name             TEXT,
  country          TEXT,
  product_count    INTEGER,
  price_min        NUMERIC,
  price_max        NUMERIC,
  currency         TEXT,
  email            TEXT,
  theme            TEXT,
  plus             BOOLEAN DEFAULT false,
  payments         TEXT,
  first_product_at TEXT,
  first_seen       TEXT,
  published        BOOLEAN NOT NULL DEFAULT false,
  source           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Currency codes are stored CANONICALLY: ISO 4217, upper-case, or NULL (lib/fx.ts normalizeCcy).
  -- Without this the column drifted: measured 2026-11-13, 89 codes were held in BOTH cases, so
  -- `currency = 'ZAR'` silently returned 15,764 of the 23,525 South African stores and nothing
  -- looked wrong. The constraint is what lets a reader write the plain comparison. On an existing
  -- database it is added by scripts/normalise-currency-case.mjs (ADD ... NOT VALID, then VALIDATE,
  -- which takes no ACCESS EXCLUSIVE lock) — never as a bare ALTER here, which this file replays.
  CONSTRAINT imported_stores_currency_iso CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$')
);
CREATE INDEX IF NOT EXISTS idx_imported_published ON imported_stores(published);

-- Rich fields from premium data exports (StoreLeads-style). Typed columns for
-- the high-value signals we rank/display on; `raw` keeps the full source row so
-- nothing is lost even though our own scraping is limited today.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS merchant_name TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS estimated_monthly_sales NUMERIC;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS products_sold INTEGER;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS avg_product_price NUMERIC;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS category TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS region TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS rank INTEGER;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS plan TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS apps TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS instagram_followers INTEGER;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS facebook_followers INTEGER;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS employee_count INTEGER;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS store_created TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS status TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS raw JSONB;
-- Promoted from raw for cheap display (never SELECT the full raw jsonb per-request).
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS instagram TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS facebook TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS tiktok TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS technologies TEXT;
-- AI enrichment stamp: set once we've synthesised category/description from the
-- live site (via scripts/ai-enrich.mjs), so we never re-spend on the same store.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS ai_enriched_at TIMESTAMPTZ;
-- Our own verified liveness (separate from the source's `status` snapshot).
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS live_status TEXT;      -- active | migrated | dead
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS live_platform TEXT;    -- detected platform when migrated
-- A platform MOVE, recorded on the store itself rather than inferred from a discrepancy.
-- `platform` is healed to the new platform when a move is confirmed, so the old
-- live_platform-vs-platform difference disappears — these two columns are what survives, and they
-- carry something the discrepancy never did: WHEN. migrated_at is the last time we confirmed the
-- store selling on the old platform (same estimate churn_log.died_at uses), so a cohort like
-- "replatformed in the last 90 days" is answerable; live_checked_at only ever said when WE looked.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS migrated_from TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS migrated_at TIMESTAMPTZ;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS live_checked_at TIMESTAMPTZ;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS live_miss INTEGER NOT NULL DEFAULT 0;
-- verify-liveness's OWN clock, and the reason it needs one. live_checked_at is written by EVERY
-- liveness lane, including the DNS-only ones (focus-liveness, dns-liveness, meta-identify), whose
-- check is far weaker: DNS resolution proves a domain answers, not that a storefront is selling.
-- With one shared clock a DNS pass marked ~18,700 focus stores "checked" and hid them from
-- verify-liveness's --min-age-days gate — the only lane that detects frozen (402) stores and
-- confirmed migrations. Written by verify-liveness alone, so its queue is gated on its own work.
-- Deliberately NOT indexed: the predicate (IS NULL OR < cutoff) matches most of the table, so the
-- planner would ignore the index while every liveness write still paid to maintain it.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS verified_checked_at TIMESTAMPTZ;
-- First time a liveness check CONFIRMED this store live. A death only counts as
-- real (forward) churn if this is set before it — otherwise the store was dead at
-- first contact (e.g. a bulk-imported old site) and its death is HISTORIC, not churn.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS first_verified_live_at TIMESTAMPTZ;
-- Last time a liveness check CONFIRMED this store live. Bounds when it died: a churn's real death
-- lies in (last_alive_at, detected]; we attribute the death to last_alive_at (the last time we
-- KNOW it was live) — the tightest honest death-date estimate, on the MARKET's clock not ours.
-- A store dead before we ever confirmed it live has no last_alive_at → its death is UNDATED.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS last_alive_at TIMESTAMPTZ;
-- Rank stores by value for prioritised payment scanning / enrichment.
CREATE INDEX IF NOT EXISTS idx_imported_sales ON imported_stores(estimated_monthly_sales DESC NULLS LAST);
-- Analytics indexes — Insights/Ops filter the LIVE universe (country+platform+live_status) and
-- recency on the checked_at/launched/created timestamps. Without these the pages full-scan 100k+
-- rows per query and time out under worker write-load. (Added live 2026-09; kept here to persist.)
CREATE INDEX IF NOT EXISTS idx_is_live_universe    ON imported_stores (country, platform, live_status) WHERE published;
-- Partial: only moved stores have the column set, which is a small fraction of the table.
CREATE INDEX IF NOT EXISTS idx_is_migrated_at      ON imported_stores (migrated_at DESC) WHERE migrated_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_is_live_checked     ON imported_stores (live_checked_at DESC NULLS LAST);
-- The customer-facing visibility gate (published AND real store), by country. The Explorer filters
-- a PLAIN country=ANY(...) while insights/getHomeStats go through upper(country); both need an index
-- or they fall to a 2.8M-row parallel seq scan (6.5-8s) that freezes the browse-cache warm job and
-- takes the dashboard down (see the 2026-10-30 outage). Two partial indexes, one per casing path.
CREATE INDEX IF NOT EXISTS idx_is_browse_country   ON imported_stores (country)        WHERE published AND activity_tier IS DISTINCT FROM 'not_a_store';
CREATE INDEX IF NOT EXISTS idx_is_browse_upper     ON imported_stores (upper(country)) WHERE published AND activity_tier IS DISTINCT FROM 'not_a_store';
-- The market-leaders traffic lens (lib/leaders-report) cannot use either index above: it
-- deliberately does NOT gate on published, because the custom/headless traffic head is parked
-- unpublished — and a partial index is only usable when the query implies its predicate. So it fell
-- to a parallel seq scan (cost 406k, ~13s). Only 12.6% of rows carry a crux_rank, so a partial index
-- on that subset is 2.8 MB and turns the cohort query into a 4.5ms index scan.
-- ALREADY BUILT IN PRODUCTION with CREATE INDEX CONCURRENTLY; declared here so a fresh database
-- gets it too. applySchema skips it when present, so this never runs a blocking build in prod.
CREATE INDEX IF NOT EXISTS idx_is_leaders_crux     ON imported_stores (upper(country), crux_rank) WHERE crux_rank IS NOT NULL;
-- Recent-activity reads for the /fleet live monitor (partial: only rows that have been touched),
-- so "newest N enriched / hosting-resolved" is an index scan, not a 2.8M-row full scan.
CREATE INDEX IF NOT EXISTS idx_is_ai_enriched      ON imported_stores (ai_enriched_at DESC) WHERE ai_enriched_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_is_hosting_checked  ON imported_stores (hosting_checked_at DESC) WHERE hosting_checked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_is_text_mined       ON imported_stores (text_mined_at DESC) WHERE text_mined_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_is_catalog_checked  ON imported_stores (catalog_checked_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_is_payments_checked ON imported_stores (payments_checked_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_is_launched         ON imported_stores (launched_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_is_created          ON imported_stores (created_at DESC NULLS LAST);

-- Shared pre-aggregation cache for the Insights pages — one JSONB row per (country,tag,platform)
-- view, refreshed on a short cadence, so pages read a single indexed row instead of ~12 scans.
CREATE TABLE IF NOT EXISTS insights_cache (
  key         TEXT PRIMARY KEY,
  country     TEXT NOT NULL,
  tag         TEXT NOT NULL DEFAULT '',
  platform    TEXT NOT NULL,
  data        JSONB NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Generic pre-aggregation cache (lib/agg-cache.ts) — /ops, /insights/africa, provider pages.
CREATE TABLE IF NOT EXISTS agg_cache (
  key           TEXT PRIMARY KEY,
  data          JSONB NOT NULL,
  computed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Single-flight lease: set while one instance refreshes this key, so other instances serve stale
  -- instead of launching duplicate full-corpus scans. NULL = free. See lib/agg-cache.ts.
  refreshing_at TIMESTAMPTZ
);
ALTER TABLE agg_cache ADD COLUMN IF NOT EXISTS refreshing_at TIMESTAMPTZ;
-- Genuine "found first" date from the cert-transparency discovery engine (Sheet
-- first_seen), synced by scripts/sync-sheet. Distinct from first_seen, which on
-- the bulk StoreLeads import holds the store's historical launch date.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS discovered_at DATE;
-- Checkout-verified shipping (from the browser probe): carrier/app providers
-- (semicolon list) + whether any free-shipping option is offered.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS shipping_providers TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS free_shipping BOOLEAN;
-- Ecommerce platform (Shopify today; WooCommerce/others as we expand). Defaults
-- to Shopify on backfill; new non-Shopify imports/discovery set it explicitly.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS platform TEXT;
-- Own-sourced (never set by imports) — the fields safe to show customers, so the
-- sellable surfaces stay clean across future vendor imports.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS launched_at DATE;            -- our launch date (earliest product / CT / WHOIS)
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS launched_source TEXT;        -- 'earliest_product' | 'cert' | …
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS cert_checked_at TIMESTAMPTZ; -- last crt.sh cert-date attempt (scripts/cert-launch.mjs)
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS est_revenue_usd NUMERIC;     -- our revenue estimate
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_email TEXT;          -- scraped from the store's own site
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_phone TEXT;
-- Contact QUALITY (scripts/contact-enrich.mjs). The complaint that drove this: competitor lead
-- data is full of generic mailboxes, and a buyer can't tell which rows are worth a send until
-- they've burnt one. So we crawl the contact surface (contact/about/policy pages, not just the
-- homepage footer), keep EVERY address found, and store a verdict on each store's best one:
--   contact_type: 'named'         — the address reaches an identifiable person (lerato@)
--                 'role_targeted' — a decision-maker's role mailbox (owner@, accounts@, press@)
--                 'role_generic'  — the info@/hello@/support@ queue
--                 'form_only'     — no address, but a reachable contact form
--                 'none'          — nothing to send to
-- contact_email holds the best-ranked address and contact_source the page it came from.
-- `contacts` keeps the whole ranked set so the UI can offer alternatives and nothing is lost.
-- contact_name may be present even when the email is generic — that's the input a later
-- permutation+verification pass needs, and on its own it personalises an outreach message.
-- contact_name_source records HOW we know (jsonld | copy | atom | llm) — a name lifted from the
-- site's own words is worth more than one a local model inferred, and the UI says which.
-- 'llm-none-all' with no contact_name = the model read all of contact_text and nobody was named; 'llm-none' =
-- it read only the first 3,500 characters; NULL with no
-- contact_name = not read yet (scripts/lib/name-read.mjs).
-- contact_text banks the cleaned contact/about copy so a better extractor (or a better local
-- model) can be re-run over it for free, without re-touching the store.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contacts JSONB;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_type TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_name TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_name_source TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_role TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_form_url TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_source TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_text TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_checked_at TIMESTAMPTZ;
-- Deliverability + de-duplication of the chosen address (scripts/contact-mx.mjs). contact_mx_ok
-- is FALSE only when the address's domain publishes no MX at all (a guaranteed bounce); NULL means
-- unchecked/DNS-unanswered and must NOT be treated as undeliverable. contact_shared_count > 1 flags
-- an address reused across tracked stores (agency / head office). lib/browse.ts filters on these.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_mx_ok BOOLEAN;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_mx_host TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_mx_provider TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_shared_count INTEGER;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS contact_mx_checked_at TIMESTAMPTZ;
-- Channels that actually get answered in our markets. WhatsApp outranks email for SA SMB
-- outreach, and it is free to collect off the same pages.
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS whatsapp TEXT;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS linkedin TEXT;
-- Built CONCURRENTLY by scripts/contact-enrich.mjs --migrate (a plain build write-locks the table).
CREATE INDEX IF NOT EXISTS idx_is_contact_type ON imported_stores(contact_type) WHERE published;
CREATE INDEX IF NOT EXISTS idx_is_contact_checked ON imported_stores(contact_checked_at DESC NULLS LAST);
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS logistics_apps TEXT;         -- our homepage fingerprint scan
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS catalog_checked_at TIMESTAMPTZ;
ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS logistics_checked_at TIMESTAMPTZ;

-- Churn log — a snapshot of each store the moment it's confirmed dead/migrated,
-- preserving what it was using (payments/shipping/theme/…) so we can report on
-- who churned and what the churned cohort looked like.
CREATE TABLE IF NOT EXISTS churn_log (
  domain                  TEXT PRIMARY KEY,
  name                    TEXT,
  country                 TEXT,
  status                  TEXT NOT NULL,       -- 'dead' | 'migrated'
  migrated_to             TEXT,                -- detected platform when migrated
  churned_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  first_seen              TEXT,
  discovered_at           DATE,
  category                TEXT,
  theme                   TEXT,
  city                    TEXT,
  estimated_monthly_sales NUMERIC,
  payments                TEXT,
  shipping_providers      TEXT,
  free_shipping           BOOLEAN,
  plus                    BOOLEAN,
  -- true = store was dead at first contact (never verified live under our tracking),
  -- e.g. a bulk-imported old site. These are HISTORIC die-off, excluded from
  -- period-churn metrics. false = real forward churn (we saw it live, then it died).
  historic                BOOLEAN NOT NULL DEFAULT false
);
ALTER TABLE churn_log ADD COLUMN IF NOT EXISTS historic BOOLEAN NOT NULL DEFAULT false;
-- Estimated REAL death date (= the store's last_alive_at at churn time): when the market lost it,
-- not when we detected it (churned_at). NULL = undatable die-off (never confirmed live with a
-- timestamp) → excluded from period-churn metrics so a backlog sweep can't dump old deaths into
-- "this week". Period churn is counted by died_at; churned_at stays as the raw detection audit.
ALTER TABLE churn_log ADD COLUMN IF NOT EXISTS died_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_churn_log_died ON churn_log(died_at DESC);
CREATE INDEX IF NOT EXISTS idx_churn_log_churned ON churn_log(churned_at DESC);
CREATE INDEX IF NOT EXISTS idx_churn_log_status  ON churn_log(status);
CREATE INDEX IF NOT EXISTS idx_churn_log_historic ON churn_log(historic);

-- Per-provider weekly snapshots — powers the "performance over time" trend lines on
-- the shareable provider dashboards (adoption, top-spot, exclusivity). Forward-
-- accruing: one row per (provider, country, date), the metrics frozen at that date.
CREATE TABLE IF NOT EXISTS provider_snapshots (
  provider   TEXT NOT NULL,
  country    TEXT NOT NULL DEFAULT 'ALL',
  date       DATE NOT NULL DEFAULT CURRENT_DATE,
  data       JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, country, date)
);
CREATE INDEX IF NOT EXISTS idx_provider_snapshots ON provider_snapshots(provider, country, date DESC);
CREATE INDEX IF NOT EXISTS idx_imported_discovered ON imported_stores(discovered_at DESC NULLS LAST);

-- Manual store tags / cohorts (Top 100, Top 1000, Partner Managed, …) curated by
-- an admin. Many-to-many; a store can carry several tags. Powers the admin lead
-- manager and tagged-cohort insights.
CREATE TABLE IF NOT EXISTS store_tags (
  domain     TEXT NOT NULL,
  tag        TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (domain, tag)
);
CREATE INDEX IF NOT EXISTS idx_store_tags_tag ON store_tags(tag);

-- Outreach-tool connections (Instantly, Smartlead, Apollo, …). The API key is
-- stored ENCRYPTED (AES-256-GCM, key derived from AUTH_SECRET); config holds
-- non-secret settings like the target campaign id.
CREATE TABLE IF NOT EXISTS integrations (
  owner      TEXT NOT NULL,
  provider   TEXT NOT NULL,
  secret     TEXT NOT NULL,
  config     JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner, provider)
);

-- API keys (lib/api-keys.ts). Only a SHA-256 of the key is stored — we never need to read a key
-- back, so there is nothing to decrypt and nothing to leak. `prefix` is the first characters of the
-- key, kept so the settings page can tell keys apart. A key belongs to one seat (owner_email): when
-- that seat loses access, getSubscriber() says so and every request on the key is refused.
CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  owner_email  TEXT NOT NULL,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_api_keys_owner ON api_keys(owner_email);

-- Manual lead corrections. Applied LAST by fetchLeads (after Sheet + imported),
-- so a fix always wins regardless of source and survives re-enrichment. Any
-- NULL column means "no override for this field". `hidden` removes a bad lead.
CREATE TABLE IF NOT EXISTS lead_overrides (
  domain        TEXT PRIMARY KEY,
  name          TEXT,
  email         TEXT,
  country       TEXT,
  currency      TEXT,
  plus          BOOLEAN,
  theme         TEXT,
  product_count INTEGER,
  price_min     NUMERIC,
  price_max     NUMERIC,
  payments      TEXT,
  hidden        BOOLEAN NOT NULL DEFAULT false,
  note          TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by    TEXT,
  -- Same canonical form as imported_stores.currency — an override feeds the same readers.
  CONSTRAINT lead_overrides_currency_iso CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$')
);
-- Full overridable field set — every Lead attribute an admin can correct.
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS category                TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS estimated_monthly_sales NUMERIC;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS products_sold           INTEGER;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS city                    TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS plan                    TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS description             TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS technologies            TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS instagram               TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS facebook                TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS tiktok                  TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS instagram_followers     INTEGER;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS facebook_followers      INTEGER;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS first_product_at        TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS first_seen              TEXT;
ALTER TABLE lead_overrides ADD COLUMN IF NOT EXISTS discovered_at           TEXT;

-- Radar Brand Audits — the on-demand initial scan of a brand against our known
-- store universe. One row per scan; results_json holds the full report so the
-- shareable /radar/scan/<id> page is a pure read.
CREATE TABLE IF NOT EXISTS radar_audits (
  id            TEXT PRIMARY KEY,
  brand_domain  TEXT NOT NULL,
  brand_name    TEXT,
  market        TEXT,
  email         TEXT,
  inputs_json   TEXT NOT NULL DEFAULT '{}',
  results_json  TEXT NOT NULL DEFAULT '{}',
  copies        INTEGER NOT NULL DEFAULT 0,
  candidates    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'done',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_radar_audits_created ON radar_audits(created_at);

-- Cached catalogue fingerprints for the store universe. Computed at import /
-- enrichment time so a Brand Audit compares against them instantly — and can
-- scan the WHOLE universe (catching random-domain clones), not just name matches.
CREATE TABLE IF NOT EXISTS store_fingerprints (
  domain          TEXT PRIMARY KEY,
  name            TEXT,
  market          TEXT,
  n_products      INTEGER NOT NULL DEFAULT 0,
  image_stems     JSONB NOT NULL DEFAULT '[]',
  skus            JSONB NOT NULL DEFAULT '[]',
  handles         JSONB NOT NULL DEFAULT '[]',
  titles          JSONB NOT NULL DEFAULT '[]',
  price_by_handle JSONB NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'ok',   -- ok | empty | error
  enriched_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_store_fp_market ON store_fingerprints(market);
CREATE INDEX IF NOT EXISTS idx_store_fp_enriched ON store_fingerprints(enriched_at);

-- Enrolled brands — the fingerprint-on-file that turns a one-off audit into
-- ongoing monitoring. Captured when a brand runs an audit: their catalogue
-- fingerprint becomes a persistent reference, and official_domains is the
-- allowlist that keeps their own stores from ever being flagged. The monitoring
-- side matches every newly-discovered store against these rows.
CREATE TABLE IF NOT EXISTS radar_brands (
  brand_domain     TEXT PRIMARY KEY,
  brand_name       TEXT,
  market           TEXT,
  email            TEXT,
  official_domains JSONB NOT NULL DEFAULT '[]',  -- allowlist (never flagged)
  trademark        TEXT,
  -- Reference fingerprint (same shape as store_fingerprints).
  n_products       INTEGER NOT NULL DEFAULT 0,
  image_stems      JSONB NOT NULL DEFAULT '[]',
  skus             JSONB NOT NULL DEFAULT '[]',
  handles          JSONB NOT NULL DEFAULT '[]',
  titles           JSONB NOT NULL DEFAULT '[]',
  price_by_handle  JSONB NOT NULL DEFAULT '{}',
  monitoring       BOOLEAN NOT NULL DEFAULT true,
  fingerprinted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_radar_brands_monitoring ON radar_brands(monitoring);
-- Radar monitoring subscription (Stripe) — a brand pays to see live detections
-- and get alerts. Detection still runs for all enrolled brands (cheap); the
-- paywall gates the customer-facing dashboard + alerts.
ALTER TABLE radar_brands ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT;
ALTER TABLE radar_brands ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
ALTER TABLE radar_brands ADD COLUMN IF NOT EXISTS subscription_status    TEXT; -- trialing|active|past_due|cancelled|expired
ALTER TABLE radar_brands ADD COLUMN IF NOT EXISTS current_period_end     TIMESTAMPTZ;
-- Email-spoofing posture of the brand's OWN domain (from scripts/radar-domain-watch.mjs).
ALTER TABLE radar_brands ADD COLUMN IF NOT EXISTS spf_present      BOOLEAN;
ALTER TABLE radar_brands ADD COLUMN IF NOT EXISTS dmarc_policy     TEXT;   -- none|quarantine|reject|null(missing)
ALTER TABLE radar_brands ADD COLUMN IF NOT EXISTS email_checked_at TIMESTAMPTZ;

-- Lookalike / typosquat domains found for an enrolled brand (registered
-- permutations that resolve or are mail-configured). Populated by the domain
-- watch sweep; surfaced on the customer dashboard.
CREATE TABLE IF NOT EXISTS radar_domain_watches (
  brand_domain  TEXT NOT NULL,
  lookalike     TEXT NOT NULL,
  kind          TEXT,                              -- homoglyph|typo|tld|wordadd|hyphen
  has_site      BOOLEAN NOT NULL DEFAULT false,    -- resolves to an A record
  has_mail      BOOLEAN NOT NULL DEFAULT false,    -- has MX (mail-configured → phishing risk)
  ips           JSONB NOT NULL DEFAULT '[]',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  dismissed     BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (brand_domain, lookalike)
);
CREATE INDEX IF NOT EXISTS idx_domain_watches_brand ON radar_domain_watches(brand_domain);

-- Monitoring detections — clones found by the ongoing sweep (scripts/radar-
-- monitor.mjs) matching newly-fingerprinted stores against enrolled brands.
-- Distinct from audit matches (which live inside radar_audits.results_json):
-- these are the always-on alerts. One row per (brand, suspect); re-runs refresh
-- score/last_seen, so the table is a deduped live detection log.
CREATE TABLE IF NOT EXISTS radar_detections (
  brand_domain  TEXT NOT NULL,
  suspect       TEXT NOT NULL,
  brand_name    TEXT,
  suspect_name  TEXT,
  verdict       TEXT NOT NULL,
  score         INTEGER NOT NULL,
  reasons       JSONB NOT NULL DEFAULT '[]',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  alerted_at    TIMESTAMPTZ,  -- when the brand was emailed about this detection
  PRIMARY KEY (brand_domain, suspect)
);
-- How the detection was found (audit | monitor | fraud) + admin dismissal (e.g.
-- a same-owner false positive from the market fraud sweep, remembered so the
-- sweep never resurfaces it).
ALTER TABLE radar_detections ADD COLUMN IF NOT EXISTS source    TEXT;
ALTER TABLE radar_detections ADD COLUMN IF NOT EXISTS dismissed BOOLEAN NOT NULL DEFAULT false;

-- Record of each Radar sweep run (fraud | monitor) so the admin can see when it
-- last ran and what changed (new detections since the prior run).
CREATE TABLE IF NOT EXISTS radar_runs (
  id       BIGSERIAL PRIMARY KEY,
  kind     TEXT NOT NULL,          -- 'fraud' | 'monitor'
  ran_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  summary  JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_radar_runs_kind ON radar_runs(kind, ran_at DESC);
CREATE INDEX IF NOT EXISTS idx_radar_detections_score ON radar_detections(score DESC);

-- Daily market-insights snapshots — one JSON blob per day, computed from
-- imported_stores by scripts/insights-snapshot.mjs. Powers the over-time trends
-- on /insights (Week/Month/Quarter/Year), which build up as days accrue.
CREATE TABLE IF NOT EXISTS insights_snapshots (
  date       DATE PRIMARY KEY,
  data       JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Small key/value settings store. Holds `insights_baseline_date` — the point
-- from which Insights trends & forward-churn are measured, so a bulk import can
-- be reset out (import lands as a level-shift, not fake growth/churn).
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Durable cross-instance cache for the leads-browse AGGREGATE (counts + facets per filter). The live
-- aggregate is a 3–30s scan on the busy pooler; an in-process Map only warms one serverless instance.
-- browseQuery (lib/browse.ts) reads this before scanning and write-throughs after, and
-- /api/cron/refresh-browse keeps the hot keys (unfiltered + per-country) fresh. `key` = the filter
-- JSON (sans paging/sort); `data` = the parsed aggregate.
CREATE TABLE IF NOT EXISTS browse_cache (
  key        TEXT PRIMARY KEY,
  data       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- API rate limit (one row per key per minute) and request log. lib/api-usage.ts carries the same DDL.
CREATE TABLE IF NOT EXISTS api_usage (
  key_id TEXT NOT NULL, minute TIMESTAMPTZ NOT NULL, n INT NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, minute)
);
CREATE TABLE IF NOT EXISTS api_requests (
  id BIGSERIAL PRIMARY KEY, key_id TEXT NOT NULL, owner_email TEXT NOT NULL,
  endpoint TEXT NOT NULL, status INT NOT NULL, rows INT NOT NULL DEFAULT 0,
  charged INT NOT NULL DEFAULT 0, ms INT NOT NULL DEFAULT 0,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_api_requests_owner_at ON api_requests(owner_email, at DESC);
CREATE INDEX IF NOT EXISTS idx_api_requests_at ON api_requests(at DESC);

-- OAuth for MCP connectors (claude.ai, ChatGPT…). lib/oauth.ts carries the same DDL. Codes and
-- tokens are stored as SHA-256 only.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY, secret_hash TEXT, client_name TEXT NOT NULL,
  redirect_uris TEXT[] NOT NULL, auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, owner_email TEXT NOT NULL,
  redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, resource TEXT,
  expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS oauth_grants (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, owner_email TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_owner ON oauth_grants(owner_email);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, kind TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id);
