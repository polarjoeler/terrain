/** Which brands a store STOCKS, read from the homepage text we already bank (no fetch).
 *
 *  WHY NOT store_vendors ALONE. That table reads products.json / Store API `vendor`, which merchants
 *  fill with their OWN shop name far more often than a brand they resell. ZA, 2026-11-25: Nike in 0
 *  vendor rows, 158 stockists by homepage text. Resellers list what they stock in menus and footers.
 *
 *  PRECISION COMES FROM CO-OCCURRENCE, NOT THE TOKEN. A real stockist names several brands together;
 *  noise names one, once, in prose. Sampled: stores naming >=3 brands were 6/6 genuine, stores naming
 *  exactly 1 were 6/6 junk (Apple Music, a casino game, a listicle). So a store-brand edge is kept
 *  only when the store names >=2 known brands — and, for a brand whose token is itself noisy (its
 *  share of mentions that survive the >=2 gate is under KEEP_FLOOR: Specialized, Diesel, Weber…),
 *  >=3. That share is measured per run, so no brand's fate is hand-tuned.
 *
 *  Five false-positive shapes seen in real ZA data, and what handles each:
 *    payment boilerplate ("Apple Pay")        → GLOBAL_NOT lookahead
 *    country dropdowns ("Marshall Islands")   → per-brand `not`
 *    the word is also a word / surname        → "ambiguous" tier matches case-sensitively + gate
 *    the brand's own site (za.puma.com)       → skipped by domain
 *    service businesses listing brands they CLEAN or REPAIR → NOT handled; the gate keeps them.
 *  Known bias: single-brand specialists (a nappy shop that only names Huggies) can never clear the
 *  gate, so this under-reports them. Recall is traded for precision on purpose.
 *
 *  Brand list: evidence-led tiering from scripts/brand-mine.mjs (2026-11-25), unchanged. */

/** Entries are [name, tier, not?, notBefore?]. "distinctive" matches case-insensitively; "ambiguous"
 *  (the token is also a word, surname or another product) matches case-sensitively. `not` = words that,
 *  FOLLOWING the token, mean it isn't the brand; `notBefore` = words that, PRECEDING it, mean the same. */
export const BRANDS = [
  // Tiering is EVIDENCE-LED, not guesswork. The gate's kept_at_gate2 score is a precision proxy,
  // and the first ZA run demoted six tokens I had wrongly called distinctive: Marshall 12%
  // (Marshall Islands in every shipping dropdown, plus the surname), Esse 11%, Biogen 0%,
  // Environ 17%, Citizen 19%, Weber 24% (surname). All are REAL brands with bad tokens — kept as
  // ambiguous rather than dropped, so the gate decides instead of me.

  // ---- sportswear / footwear -------------------------------------------------
  ["Nike", "distinctive"], ["Adidas", "distinctive"], ["Reebok", "distinctive"],
  ["Asics", "distinctive"], ["Hoka", "distinctive"], ["Skechers", "distinctive"],
  ["New Balance", "distinctive"], ["Under Armour", "distinctive"], ["Birkenstock", "distinctive"],
  ["Salomon", "distinctive"], ["Merrell", "distinctive"], ["Timberland", "distinctive"],
  ["Umbro", "distinctive"], ["Kappa", "distinctive"], ["Lacoste", "distinctive"],
  ["Crocs", "distinctive"], ["Havaianas", "distinctive"], ["Air Jordan", "distinctive"],
  ["Superga", "distinctive"], ["Saucony", "distinctive"], ["Brooks", "ambiguous"],
  ["On Running", "distinctive"], ["Yeezy", "distinctive"], ["Bathu", "distinctive"],
  ["Veldskoen", "ambiguous"],       // also a generic SA shoe type
  ["Puma", "ambiguous", ["Bundu"], ["Defender/", "Defender ", "Ford "]],  // a Land Rover engine, 4x4 mats
  ["Converse", "ambiguous"],        // ordinary verb
  ["Vans", "ambiguous", ["\\w"]],   // caravans, minivans
  ["Fila", "ambiguous"],
  // ---- fashion / apparel -----------------------------------------------------
  ["Levi", "distinctive"], ["Superdry", "distinctive"], ["Tommy Hilfiger", "distinctive"],
  ["Calvin Klein", "distinctive"], ["Jack & Jones", "distinctive"], ["Vero Moda", "distinctive"],
  ["Forever New", "distinctive"], ["Cotton On", "distinctive"], ["Country Road", "distinctive"],
  ["Pringle", "distinctive", ["Bay"]], ["Fabiani", "distinctive"], ["Sissy Boy", "distinctive"],
  ["G-Star", "distinctive"], ["Diesel", "ambiguous"], ["Guess", "ambiguous"],
  ["Sealand", "distinctive"], ["Butan", "distinctive"],
  ["Jonsson", "distinctive"], ["Lizzy", "ambiguous"],
  // ---- electronics / phones --------------------------------------------------
  ["Samsung", "distinctive"], ["Huawei", "distinctive"], ["Xiaomi", "distinctive"],
  ["Lenovo", "distinctive"], ["Logitech", "distinctive"], ["Garmin", "distinctive"],
  ["Fitbit", "distinctive"], ["GoPro", "distinctive"], ["Anker", "distinctive"],
  ["Nespresso", "distinctive"], ["Nintendo", "distinctive"], ["PlayStation", "distinctive"],
  ["Sennheiser", "distinctive"], ["JBL", "distinctive"], ["Bose", "distinctive"],
  ["Hisense", "distinctive"], ["TCL", "distinctive"], ["Sony", "distinctive"],
  ["Canon", "distinctive"], ["Nikon", "distinctive"], ["Dell", "distinctive"],
  ["Asus", "distinctive"], ["Acer", "distinctive"], ["Xbox", "distinctive"],
  ["DJI", "distinctive"], ["Oppo", "ambiguous"], ["Tecno", "distinctive"],
  ["Infinix", "distinctive"], ["OnePlus", "distinctive"], ["Realme", "distinctive"],
  ["Belkin", "distinctive"], ["Spigen", "distinctive"], ["Otterbox", "distinctive"],
  ["Razer", "ambiguous"], ["SteelSeries", "distinctive"], ["Corsair", "distinctive"],
  ["HyperX", "distinctive"], ["Redragon", "distinctive"], ["Sonos", "distinctive"],
  ["Harman Kardon", "distinctive"], ["Skullcandy", "distinctive"], ["Audio-Technica", "distinctive"],
  ["Nokia", "distinctive"], ["Honor", "ambiguous"], ["Vivo", "ambiguous", [], ["Polo "]],   // VW Polo Vivo
  ["Marshall", "ambiguous", ["Islands"]],   // Marshall Islands in every country dropdown
  ["Apple", "ambiguous", ["Music", "App Store", "Watch", "TV", "ID", "Of", "Jax", "Cider", "Crumble", "Pie", "Strudel", "Tart", "Juice", "Mint"]],
  // ---- appliances / home -----------------------------------------------------
  ["Le Creuset", "distinctive"], ["Tefal", "distinctive"], ["Kenwood", "distinctive"],
  ["Russell Hobbs", "distinctive"], ["Mellerware", "distinctive"], ["Smeg", "distinctive"],
  ["Breville", "distinctive"], ["Miele", "distinctive"], ["Dyson", "distinctive"],
  ["Defy", "distinctive"], ["Philips", "distinctive"], ["Bosch", "distinctive"],
  ["Kelvinator", "distinctive"], ["Whirlpool", "distinctive"], ["Siemens", "distinctive"],
  ["AEG", "distinctive"], ["Snappy Chef", "distinctive"], ["Sunbeam", "distinctive"],
  ["Salton", "distinctive"], ["Consol", "distinctive"], ["Addis", "distinctive"],
  ["Univa", "distinctive"], ["Elba", "ambiguous"], ["Weber", "ambiguous"],  // surname
  // ---- beauty / skincare / hair ----------------------------------------------
  ["Dermalogica", "distinctive"], ["Olaplex", "distinctive"], ["Redken", "distinctive"],
  ["Nioxin", "distinctive"], ["Schwarzkopf", "distinctive"], ["CeraVe", "distinctive"],
  ["Bioderma", "distinctive"], ["Lamelle", "distinctive"], ["SkinCeuticals", "distinctive"],
  ["Clarins", "distinctive"], ["Clinique", "distinctive"], ["Nuxe", "distinctive"],
  ["Vichy", "distinctive"], ["La Roche-Posay", "distinctive"], ["Moroccanoil", "distinctive"],
  ["Kerastase", "distinctive"], ["Babyliss", "distinctive"], ["Cloud Nine", "distinctive"],
  ["Revlon", "distinctive"], ["Wella", "distinctive"], ["Placecol", "distinctive"],
  ["Justine", "ambiguous"], ["Environ", "ambiguous"], ["Esse", "ambiguous"],
  ["The Ordinary", "ambiguous"],
  // Dropped after the 2026-11-30 audit — the token is a different thing nearly every time:
  // Polo (VW Polo parts and polo shirts), Matrix (dot-matrix printers, a Wits campus building).
  // ---- baby ------------------------------------------------------------------
  ["Chicco", "distinctive"], ["Medela", "distinctive"], ["Bugaboo", "distinctive"],
  ["Maxi-Cosi", "distinctive"], ["Britax", "distinctive"], ["Mustela", "distinctive"],
  ["Snuggletime", "distinctive"], ["Nuna", "distinctive"], ["Avent", "distinctive"],
  ["Tommee Tippee", "distinctive"], ["Ergobaby", "distinctive"], ["BabyBjorn", "distinctive"],
  ["Cybex", "distinctive"], ["Doona", "distinctive"], ["Graco", "distinctive"],
  ["Munchkin", "distinctive"], ["Pampers", "distinctive"], ["Huggies", "distinctive"],
  ["Joie", "ambiguous"],
  // ---- toys ------------------------------------------------------------------
  ["LEGO", "distinctive"], ["Playmobil", "distinctive"], ["Schleich", "distinctive"],
  ["Hot Wheels", "distinctive"], ["Fisher-Price", "distinctive"], ["Barbie", "distinctive"],
  ["Hasbro", "distinctive"], ["Funko", "distinctive"], ["Nerf", "distinctive"],
  // ---- outdoor / camping / 4x4 (large in ZA) ---------------------------------
  ["Cadac", "distinctive"], ["Camp Master", "distinctive"], ["Coleman", "ambiguous"],
  ["Oztrail", "distinctive"], ["Afritrail", "distinctive"], ["Front Runner", "distinctive"],
  ["Thule", "distinctive"], ["Osprey", "ambiguous"], ["Deuter", "distinctive"],
  ["Petzl", "distinctive"], ["Black Diamond", "ambiguous"], ["Victorinox", "distinctive"],
  ["Leatherman", "distinctive"], ["Suunto", "distinctive"], ["First Ascent", "distinctive"],
  ["K-Way", "distinctive"], ["Falke", "distinctive"], ["ARB", "ambiguous"],
  ["Ironman", "ambiguous"], ["National Luna", "distinctive"], ["Engel", "ambiguous"],
  // ---- cycling / fishing -----------------------------------------------------
  ["Shimano", "distinctive"], ["SRAM", "distinctive"], ["Specialized", "ambiguous"],
  ["Cannondale", "distinctive"], ["Silverback", "distinctive"], ["Momsen", "distinctive"],
  ["Maxxis", "distinctive"], ["Bontrager", "distinctive"], ["Daiwa", "distinctive"],
  ["Okuma", "distinctive"], ["Rapala", "distinctive"], ["Penn", "ambiguous"],
  ["Giant", "ambiguous"], ["Trek", "ambiguous"], ["Scott", "ambiguous"],
  // ---- tyres / auto ----------------------------------------------------------
  ["Bridgestone", "distinctive"], ["Michelin", "distinctive"], ["Goodyear", "distinctive"],
  ["BFGoodrich", "distinctive"], ["Dunlop", "distinctive"], ["Castrol", "distinctive"],
  ["Continental", "ambiguous"], ["Cooper", "ambiguous"],
  // ---- tools -----------------------------------------------------------------
  ["Makita", "distinctive"], ["DeWalt", "distinctive"], ["Ryobi", "distinctive"],
  ["Karcher", "distinctive"], ["Tork Craft", "distinctive"], ["Gedore", "distinctive"],
  ["Einhell", "distinctive"], ["Metabo", "distinctive"], ["Trojan", "ambiguous"],
  ["Milwaukee", "ambiguous"], ["Black & Decker", "distinctive"],
  ["Stanley", "ambiguous", ["Avenue", "Street", "Road", "Rd\\b", "St\\b", "Park", "Gie"], ["Paul "]],   // street names, surnames
  // ---- supplements / health --------------------------------------------------
  ["USN", "distinctive"], ["Nutritech", "distinctive"], ["Optimum Nutrition", "distinctive"],
  ["Herbalife", "distinctive"], ["32Gi", "distinctive"], ["Futurelife", "distinctive"],
  ["Herbex", "distinctive"], ["Solal", "distinctive"], ["Evox", "distinctive"],
  ["Lifematrix", "distinctive"], ["Biogen", "ambiguous"], ["Vital", "ambiguous"],
  // ---- eyewear / watches -----------------------------------------------------
  ["Ray-Ban", "distinctive"], ["Oakley", "distinctive"], ["Maui Jim", "distinctive"],
  ["Casio", "distinctive"], ["Seiko", "distinctive"], ["Daniel Wellington", "distinctive"],
  ["Citizen", "ambiguous"], ["Fossil", "ambiguous"],
  // ---- pet -------------------------------------------------------------------
  ["Royal Canin", "distinctive"], ["Montego", "distinctive"], ["Eukanuba", "distinctive"],
  ["Acana", "distinctive"], ["Orijen", "distinctive"], ["Vondis", "distinctive"],
  ["Bobtail", "distinctive"], ["Ultra Dog", "distinctive"], ["Whiskas", "distinctive"],
  ["Pedigree", "distinctive"], ["Pro Plan", "distinctive"], ["Hill's", "ambiguous"],
  // ---- stationery ------------------------------------------------------------
  ["Faber-Castell", "distinctive"], ["Staedtler", "distinctive"], ["Croxley", "distinctive"],
  ["Bantex", "distinctive"], ["Tipp-Ex", "distinctive"], ["Pritt", "distinctive"],
  ["Parker", "ambiguous"], ["Pilot", "ambiguous"],
];

/** Follows that invalidate a match for EVERY brand: the payment-method footer. */
const GLOBAL_NOT = ["Pay\\b", "Pay\\s*Later", "CarPlay"];
/** A brand whose >=2-gate survival rate is below this needs a store naming >=3 brands. */
export const KEEP_FLOOR = 0.4;
/** Below this many raw mentions the survival rate is too noisy to judge; the >=2 gate applies. */
export const MIN_FOR_RATE = 10;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function compileBrands(list = BRANDS) {
  return list.map(([name, tier, not, notBefore]) => {
    const tail = [...GLOBAL_NOT, ...(not ?? [])];
    const head = (notBefore ?? []).map((b) => `(?<!${esc(b)})`).join("");
    return {
      name, tier,
      re: new RegExp(`${head}\\b${esc(name)}\\b(?!\\s*(${tail.join("|")}))`, tier === "ambiguous" ? "" : "i"),
      own: name.toLowerCase().replace(/[^a-z0-9]/g, ""),
    };
  });
}

/** Brands a store's text names, minus the brand whose own site this is. Each hit carries a short
 *  snippet around the first match, so a person can see WHY the store is listed. */
/** Banked homepage text keeps WordPress's HTML entities ("Levi&#8217;s", "&#036;"). Decoded before
 *  matching and before the snippet is stored, so a person reads words, not codes. */
export function decodeText(s) {
  return String(s ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

export function matchBrands(text, domain, compiled) {
  const t = decodeText(text);
  const d = String(domain ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const hits = [];
  for (const c of compiled) {
    const m = c.re.exec(t);
    if (!m) continue;
    if (c.own.length >= 3 && d.includes(c.own)) continue;
    hits.push({ name: c.name, snippet: t.slice(Math.max(0, m.index - 50), m.index + 60).replace(/\s+/g, " ").trim() });
  }
  return hits;
}

/** Apply the co-occurrence gate across a whole run.
 *  stores: [{ domain, hits: [{name, snippet}] }]  →  kept edges [{ domain, name, snippet, nBrands }] */
/** The same long brand list on unrelated sites is injected SEO spam or a shared theme block, not a
 *  stockist list: 2026-11-30, one 19-brand baby list sat on a brewery, a recruitment forum and an
 *  apartment block. A list of TEMPLATE_MIN+ brands seen on TEMPLATE_SITES+ different registrable
 *  domains is dropped for all of them. Subdomains of one business count as one site. */
export const TEMPLATE_MIN = 6;
export const TEMPLATE_SITES = 3;
const siteOf = (d) => { const p = String(d).toLowerCase().replace(/^www\./, "").split(".");
  const two = /^(co|com|org|net|ac|gov)$/.test(p.at(-2) ?? "") && p.length >= 3; return p.slice(two ? -3 : -2).join("."); };
export function dropTemplates(stores) {
  const sites = new Map();   // brand-set signature → Set(site)
  const sig = (s) => s.hits.map((h) => h.name).sort().join("|");
  for (const s of stores) if (s.hits.length >= TEMPLATE_MIN) {
    const k = sig(s); if (!sites.has(k)) sites.set(k, new Set()); sites.get(k).add(siteOf(s.domain));
  }
  const bad = new Set([...sites.entries()].filter(([, v]) => v.size >= TEMPLATE_SITES).map(([k]) => k));
  return { stores: stores.filter((s) => !(s.hits.length >= TEMPLATE_MIN && bad.has(sig(s)))), templates: bad.size };
}

export function gateEdges(input) {
  const { stores, templates } = dropTemplates(input);
  const stat = new Map();   // name → { g1, g2 }
  for (const s of stores) {
    const n = s.hits.length;
    for (const h of s.hits) {
      const e = stat.get(h.name) ?? { g1: 0, g2: 0 };
      e.g1++; if (n >= 2) e.g2++;
      stat.set(h.name, e);
    }
  }
  const need = (name) => {
    const e = stat.get(name);
    if (!e || e.g1 < MIN_FOR_RATE) return 2;
    return e.g2 / e.g1 >= KEEP_FLOOR ? 2 : 3;
  };
  const kept = [];
  for (const s of stores) {
    const n = s.hits.length;
    for (const h of s.hits) if (n >= need(h.name)) kept.push({ domain: s.domain, name: h.name, snippet: h.snippet, nBrands: n });
  }
  return { kept, stat, templates };
}
