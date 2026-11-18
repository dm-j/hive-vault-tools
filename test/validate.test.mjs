import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vault } from "../src/vault.mjs";
import { validateBriefing, sentences, renderBriefing, addressesSomeone, EMPTY_LINE } from "../src/briefing/validate.mjs";

function vault() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vault-"));
  const w = (rel, t) => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), t); };
  w("Knowledge/Chen.md", "---\nstatus: active\n---\nScan booked. ^a1\n\nReferral letter needed. ^a2\n");
  w("Knowledge/Other.md", "---\nstatus: active\n---\nOther fact. ^o1\n");
  w("Knowledge/Old.md", "---\nstatus: archived\n---\nold\n");
  w("Journal/Transcripts/2026/11/10/w.md", "- raw ^evt-1\n");
  return new Vault(d);
}
const ok = (t, tag = "CERTAIN") => `${t} (${tag})`;

test("sentence splitting keeps trailing tags and citations with their sentence", () => {
  assert.equal(sentences("One thing. (CERTAIN) [[A]] Another thing happened. (UNCERTAIN) [[B#^x]]").length, 2);
});

test("accepts a well-formed briefing; renders with no heading", () => {
  const v = vault();
  const d = {
    primary: { paragraph: "A follow-up scan is booked for December. (CERTAIN) [[Chen#^a1]] A referral letter is required. (CERTAIN) [[Chen#^a2]]" },
    secondary: { bullets: ["Bring the letter. (CERTAIN) [[Chen#^a2]]"] },
    tertiary: { bullet: "Other fact exists. (CERTAIN) [[Other#^o1]]" },
    see_also: ["[[Other]]"].filter(() => false),
  };
  assert.deepEqual(validateBriefing(d, { vault: v }).errors, []);
  const r = renderBriefing(d);
  assert.match(r, /^A follow-up scan/);
  assert.doesNotMatch(r, /\*\*|^#/m);
  assert.match(r, /\n\n- Bring the letter/);
});

test("empty briefing is valid and renders the plain no-history line", () => {
  assert.deepEqual(validateBriefing({}, { vault: vault() }).errors, []);
  assert.equal(renderBriefing({}), EMPTY_LINE);
});

test("rejects untagged and multiply-tagged sentences, uncited sentences, unresolved and archived citations, bullet overflow", () => {
  const v = vault();
  const r = validateBriefing({
    primary: { paragraph: "Cited fact here. (CERTAIN) [[Chen#^a1]] An uncited claim follows. (CERTAIN)" },
    secondary: { bullets: ["a (CERTAIN) [[Old]]", "b (CERTAIN) [[Nope]]", "c [[Chen]]", "d (CERTAIN) (DOUBTFUL) [[Chen]]", "e (CERTAIN) [[Chen]]", "f (CERTAIN) [[Chen]]"] },
  }, { vault: v });
  const t = r.errors.join("\n");
  assert.match(t, /uncited sentence/);
  assert.match(t, /\[\[Nope\]\] does not resolve/);
  assert.match(t, /\[\[Old\]\] is archived/);
  assert.match(t, /6 bullets, limit 5/);
  assert.match(t, /exactly one confidence tag.*found 0/);
  assert.match(t, /exactly one confidence tag.*found 2/);
});

test("tags can be switched off by the request's format", () => {
  const v = vault();
  assert.deepEqual(validateBriefing({ primary: { paragraph: "Scan booked. [[Chen#^a1]]" } }, { vault: v, format: { tags: false } }).errors, []);
});

test("fetch, don't comment; no closers; no participant voice", () => {
  const v = vault();
  const bad = (p) => validateBriefing({ primary: { paragraph: p } }, { vault: v }).errors.join("\n");
  assert.match(bad(ok("This suggests the scan matters. [[Chen#^a1]]")), /commentary/);
  assert.match(bad(ok("Scan booked. [[Chen#^a1]] Let me know if you need more.")), /closing remark|speaks as/);
  assert.match(bad(ok("You should bring the letter. [[Chen#^a2]]")), /speaks as a participant/);
  assert.equal(addressesSomeone("The user said \"you should go\" earlier."), null);
  assert.equal(addressesSomeone("Remember to bring it."), "Remember to");
});

test("transcripts cannot be cited; see_also must resolve and not repeat a citation", () => {
  const v = vault();
  const t = validateBriefing({
    primary: { paragraph: ok("Raw. [[Journal/Transcripts/2026/11/10/w#^evt-1]]") },
    see_also: ["[[Nope]]"],
  }, { vault: v }).errors.join("\n");
  assert.match(t, /raw transcript/);
  assert.match(t, /see_also.*not a resolving wikilink/);
  const t2 = validateBriefing({ primary: { paragraph: ok("Scan booked. [[Chen#^a1]]") }, see_also: ["[[Chen#^a1]]"] }, { vault: v }).errors.join("\n");
  assert.match(t2, /already cited/);
  const t3 = validateBriefing({ primary: { paragraph: ok("Scan booked. [[Chen#^a1]]") }, see_also: ["[[Chen]]"] }, { vault: v }).errors.join("\n");
  assert.match(t3, /already cited/); // same note, different anchor
  assert.deepEqual(validateBriefing({ primary: { paragraph: ok("Scan booked. [[Chen#^a1]]") }, see_also: ["[[Other]]"] }, { vault: v }).errors, []);
});

test("rejects restating the context; requires primary for secondary; word limits; single paragraph", () => {
  const v = vault();
  const ctx = "the follow-up scan is booked for three december at the clinic";
  assert.match(validateBriefing({ primary: { paragraph: ok("The follow-up scan is booked for three December at the clinic. [[Chen#^a1]]") } }, { vault: v, context: ctx }).errors.join(), /restates/);
  assert.match(validateBriefing({ secondary: { bullets: [ok("x [[Chen]]")] } }, { vault: v }).errors.join(), /without a primary/);
  const long = Array(130).fill("word").join(" ") + ". (CERTAIN) [[Chen]]";
  assert.match(validateBriefing({ primary: { paragraph: long } }, { vault: v }).errors.join(), /words, limit 120/);
  assert.match(validateBriefing({ primary: { paragraph: "A. (CERTAIN) [[Chen]]\n\nB. (CERTAIN) [[Chen]]" } }, { vault: v }).errors.join(), /single paragraph/);
});

test("bullets are single sentences; narrating the lookup is rejected", () => {
  const v = vault();
  const two = validateBriefing({ primary: { paragraph: ok("Scan booked. [[Chen#^a1]]") }, tertiary: { bullet: "One. (CERTAIN) [[Chen#^a1]] Two. (CERTAIN) [[Chen#^a2]]" } }, { vault: v }).errors.join("\n");
  assert.match(two, /one curt sentence/);
  const nar = validateBriefing({ primary: { paragraph: ok("The vault's page on Chen holds the details. [[Chen#^a1]]") } }, { vault: v }).errors.join("\n");
  assert.match(nar, /narrates the lookup/);
});
