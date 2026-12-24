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
