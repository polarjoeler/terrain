// Has the local model read a store's saved contact text yet?
//
// contact_name IS NULL cannot answer that: it looks the same whether the model read the text and
// nobody was named in it, or no model was running when the store was crawled. Lucy has no model of
// her own, so ~35,000 African stores she crawled looked finished (2026-12-24) when their text had never
// been read. A nameless store the model HAS read now carries contact_name_source = 'llm-none'.
export const READ_NO_NAME = "llm-none";

/** contact_name_source for a freshly crawled store. `read` = the model answered for this text.
 *  null on a nameless store means "still unread", which is what --remine-names picks up. */
export function nameSourceFor({ name, source, read }) {
  if (name) return source ?? null;
  return read ? READ_NO_NAME : null;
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

/** How much of a store's saved text the model is shown. Up to 8,000 characters are saved. */
export const MODEL_READS = 3500;

/** May the simple text rules name someone the model did not? Not on text it has read: its "nobody" there
 *  is usually right, and what the rules find is mostly web designers ("Created by Selah Digital"). Further
 *  down the page it never looked, and there the rules mostly find real founders (200-store sample, 2026-12-26). */
export function rulesMayName({ name, text, read }) {
  if (!name) return false;
  return !read || !String(text || "").slice(0, MODEL_READS).toLowerCase().includes(name.toLowerCase());
}
