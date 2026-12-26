// People who come with a website template, not with the business.
//
// Themes ship an "Our team" block with made-up staff, and shops go live without editing it. The local
// model reads "Troy Gray CEO / Founder" and correctly reports a founder; he is just nobody. He was the
// saved contact on 42 unrelated African stores (2026-12-26).
//
// A name alone is NOT enough to reject: there are real Kevin Smiths, and one real owner can run twelve
// sites. So each entry is a name plus the template's own words right after it, taken from the saved text
// of unrelated stores. The same name followed by anything else is kept.
const TEMPLATE_PEOPLE = [
  ["troy gray", /^ceo \/ founder/],
  ["lucy anderson", /^ceo \/ founder/],
  ["mark jance", /^ceo \/ founder/],
  ["tony fred", /founder and (?:ceo|chief \w+), tony\b|توني، المؤسس وصاحب الرؤية|fondateur et visionnaire en chef, tony|officer emily is the heart and soul/],
  ["karen lynn", /^ceo & co-founder @ company/],
  ["cynthia knight", /^fashion designer (?:facebook|eu turpis)/],
  ["mila christine", /^founder social media/],
  ["natalia duke", /^\(chairman and founder\) want to know more/],
  ["elizabeth harris", /^(?:lorem ipsum|click here to change this text|our founder is a passionate creator)/],
  ["thomas snow", /^ceo\/founder/],
  ["christine eve", /^founder & ceo/],
  ["anthony moore", /^founder & ceo douglas morgan/],
  ["jane smith", /^, a fashion lover with a passion for timeless style/],
  ["john smith", /^(?:became the owner of macchina|, ceo as the founder and creative director|chief commercial officer emily thrives)/],
  ["albert flores", /^ceo arlene mccoy/],
  ["rachel leonard", /^- bacola ceo/],
  ["calista wise", /^7292 dictum av/],
  ["theodore lowe", /^, ap #867-859 sit rd/],
  ["kristin watson", /^ceo how we work/],
  ["kevin smith", /^customer there are many variations/],
  ["john hossain", /^ceo & founder jane cooper/],
  ["adham jones", /^president & ceo duan evua/],
  ["james johnson", /^(?:lifestyle curation specialist|founder and principal samantha jones)/],
  ["nicole williams", /^company director "profit in business/],
  ["mark odinson", /^founder let numbers talk/],
  ["justin novak", /^ceo\/founder norton berry/],
  ["tony nguyen", /^(?:themesflat@|, co-founder who we are)/],
  ["romi jensen", /^ceo, techify/],
  ["bella green", /^ceo facebook instagram twitter fred goldman/],
  ["adrian stone", /^ceo ferguson designer/],
  ["sara grant", /^chief executive (?:lorem ipsum|luke jacobs)/],
  ["alma seven", /^(?:\(founder\) alma seven|founder, art director)/],
  ["esther howard", /^(?:chef cook - founder kristin watson|– co-founder quis)/],
  ["james white", /^, earthly elegance/],
  ["shirley smith", /^founder & ceo (?:if we truly know|quis autem)/],
  ["roger moore", /^ceo director q nsectetur/],
  ["mark nicholes", /^ceo & founder/],
  ["john portman", /^manager kelley miles/],
  ["christy wagner", /^owner 100% organic lorem/],
  ["andrew parker", /^general manager diam placerat/],
  ["allen bryant", /^\[avada vegan store\]/],
  ["amanda lee", /^founder i am text block/],
  ["bobby harris", /^founder our vision who we are/],
  ["brooklyn simmons", /^barone llc/],
  ["emily evergreen", /^founder, owner/],
  ["harvey spector", /^founder [-–] ceo jessica pearson/],
  ["julie morris", /^zero waste & plastic free/],
  ["mary ann stewart", /^ceo, director libero/],
  ["peter stanton", /^, ceo meet our team petra matinson/],
  ["rogelio comer", /^ceo jennifer miller/],
  ["tyler moore", /^(?:and with the help of many people )?,? ?(?:and )?i made this template/],
  ["elon gated", /^ceo & founder feugiat/],
  ["kevin martin", /^- co founder call anytime/],
  ["michel taimur", /^founder (?:michel taimur founder )?it is a long established/],
  ["valentina karla", /^general manager valentina@hotel\.com/],
];
// Never anyone's contact, whatever surrounds them.
const NEVER_REAL = new Set(["john doe", "jane doe", "robert downey jr"]);

const flat = (s) => String(s || "").replace(/&#8211;|&ndash;/g, "–").replace(/&#0?38;|&amp;/g, "&")
  .replace(/&#822[01];|&#8243;|&quot;|[“”″]/g, '"')
  .replace(/&nbsp;|&#160;/g, " ").replace(/\s+/g, " ").toLowerCase();
// The name's bio was never written: an optional job title, then filler.
const FILLER_BIO = /^[^.!?]{0,45}?\blorem ipsum\b/;

/** True when `name` is a template's sample person in this `text` rather than someone at the business.
 *  Filler text alone is weaker evidence than a known template, so there EVERY mention must be followed
 *  by it: an owner whose bio is unwritten but who also appears in real copy is kept. */
export function isTemplatePerson(name, text) {
  const n = flat(name).trim();
  if (!n) return false;
  if (NEVER_REAL.has(n)) return true;
  const signatures = TEMPLATE_PEOPLE.filter(([who]) => who === n).map(([, re]) => re);
  const t = flat(text);
  let seen = 0;
  for (let i = t.indexOf(n); i >= 0; i = t.indexOf(n, i + n.length)) {
    seen++;
    const after = t.slice(i + n.length, i + n.length + 120).trim().replace(/^" title="/, "");   // page-builder markup
    if (signatures.some((re) => re.test(after))) return true;
    if (!FILLER_BIO.test(after)) return false;
  }
  return seen > 0;
}
