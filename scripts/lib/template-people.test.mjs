// node --test scripts/lib/template-people.test.mjs
// Every snippet below is saved text from a real store (2026-12-26).
import test from "node:test";
import assert from "node:assert/strict";
import { isTemplatePerson } from "./template-people.mjs";

test("a template's sample staff are not contacts", () => {
  for (const [name, text] of [
    ["Troy Gray", "Phasellus aliquet egestas mauris in venenatis. Troy Gray CEO / Founder Lorem ipsum dolor sit amet"],
    ["Troy Gray", "name=&#8221;Troy Gray&#8221; title=&#8221;CEO / Founder&#8221; facebook=&#8221;#&#8221;"],
    ["Lucy Anderson", "[team_member img=&#8221;18&#8243; name=&#8221;Lucy Anderson&#8221; title=&#8221;CEO / FOUNDER&#8221; facebook="],
    ["Karen Lynn", "for long-term success.” Karen Lynn CEO &#038; Co-founder @ Company Our Core Values"],
    ["Tony Fred", "Passionate experts fueling our growth Tony Fred Editor-in-chief Founder and CEO, Tony is the driving force"],
    ["Allen Bryant", "aton ornare.&#8221; Allen Bryant [Avada Vegan Store] vegan products store"],
    ["Robert Downey Jr", "Meet Our Leaders Robert Downey Jr CEO Founder"],
    ["Kathleen Grant", "vitae auctor diam magna cursus arcu. Kathleen Grant Founder Lorem ipsum dolor sit amet"],
  ]) assert.equal(isTemplatePerson(name, text), true, name);
});

test("a real person is kept, even with a template person's name or many sites", () => {
  for (const [name, text] of [
    ["Kevin Smith", "Sales Enquiries - Nationwide 0861 999 001 - Kevin Smith sales@phonetalk.co.za Technical Support"],
    ["Stuart Mackinnon", "Managing Director Stuart Mackinnon : stuart@scotsmansa.co.za Cape Town Branch"],
    ["Justin Hess", "Contact Contact Justin Hess 2023-02-16T16:56:07+02:00 Get in Touch. Lorem ipsum dolor sit amet"],
    ["Ann Lee", "Ann Lee Founder Lorem ipsum dolor sit amet. Call Ann Lee on 082 000 0000"],
  ]) assert.equal(isTemplatePerson(name, text), false, name);
  assert.equal(isTemplatePerson("Troy Gray", null), false);
  assert.equal(isTemplatePerson(null, "Lorem ipsum"), false);
});
