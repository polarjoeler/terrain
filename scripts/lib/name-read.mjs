// Has the local model read a store's saved contact text yet?
//
// contact_name IS NULL cannot answer that: it looks the same whether the model read the text and
// nobody was named in it, or no model was running when the store was crawled. Lucy has no model of
// her own, so ~35,000 African stores she crawled looked finished (2026-12-24) when their text had never
// been read. A nameless store the model HAS read now carries contact_name_source = 'llm-none'.
// 'llm-none' = it read the first MODEL_READS characters only (every read before 2026-12-27, or one cut short).
// 'llm-none-all' = it read everything saved.
export const READ_NO_NAME = "llm-none";
export const READ_ALL_NO_NAME = "llm-none-all";

/** contact_name_source for a freshly crawled store. `readTo` = how many characters of `text` the model
 *  has read. null on a nameless store means "still unread", which is what --remine-names picks up. */
export function nameSourceFor({ name, source, text, readTo }) {
  if (name) return source ?? null;
  if (!readTo) return null;
  return readTo >= String(text || "").length ? READ_ALL_NO_NAME : READ_NO_NAME;
}

/** Stops asking a model that is not answering. Without it a crawl whose model sits on another machine
 *  would wait out a timeout on every store. A single success resets the count. */
export function modelGate(maxFailures = 3) {
  let streak = 0, failed = 0;
  return {
    get open() { return streak < maxFailures; },
    get failed() { return failed; },
    ok() { streak = 0; },
    fail() { streak++; failed++; return streak === maxFailures; },   // true once, when it closes
  };
}

/** How much text the model is shown at once. Up to 8,000 characters are saved per store. */
export const MODEL_READS = 3500;
const OVERLAP = 100;     // so a name on the join is whole in one of the two parts
const MIN_PART = 150;    // a shorter leftover is a footer
/** Where a second pass starts on text whose first part has been read. */
export const SECOND_PASS_FROM = MODEL_READS - OVERLAP;

/** Has the model read `text` part by part until `accept` takes a name. ask(part) → {name, role};
 *  accept(name) → the usable name, or null. Never throws: a failed call comes back as `error`, with
 *  `readTo` still true for the parts before it. */
export async function readForName({ text, ask, accept, from = 0 }) {
  const t = String(text || "");
  let readTo = from, calls = 0;
  for (let at = from; at === 0 || at < t.length - MIN_PART; at += MODEL_READS - OVERLAP) {
    let g;
    try { g = await ask(t.slice(at, at + MODEL_READS)); calls++; }
    catch (error) { return { name: null, role: null, readTo: Math.min(readTo, t.length), calls, error }; }
    readTo = at + MODEL_READS;
    const name = accept(g.name);
    if (name) return { name, role: g.role ?? null, readTo: Math.min(readTo, t.length), calls };
  }
  return { name: null, role: null, readTo: t.length, calls };
}

/** May the simple text rules name someone the model did not? Not on text it has read: what the rules find
 *  there is mostly web designers ("Created by Selah Digital"). Of 39 real founders the rules had found past
 *  the first part, the model found 32 itself once it was shown the rest (2026-12-26). */
export function rulesMayName({ name, text, readTo }) {
  if (!name) return false;
  return !String(text || "").slice(0, readTo || 0).toLowerCase().includes(name.toLowerCase());
}
