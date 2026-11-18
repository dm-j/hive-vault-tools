import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vault } from "../src/vault.mjs";
import { validateBriefing, sentences, renderBriefing } from "../src/briefing/validate.mjs";

function vault() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vault-"));
  const w = (rel, t) => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), t); };
  w("Knowledge/Chen.md", "---\nstatus: active\n---\nScan booked. ^a1\n\nReferral letter needed. ^a2\n");
  w("Knowledge/Old.md", "---\nstatus: archived\n---\nold\n");
  return new Vault(d);
}

test("sentence splitting keeps trailing citations with their sentence", () => {
  assert.equal(sentences("One thing. [[A]] Another thing happened. [[B#^x]]").length, 2);
});

test("accepts a well-formed briefing", () => {
  const v = vault();
  const d = { primary: { topic: "Scan", paragraph: "A follow-up scan is booked for December. [[Chen#^a1]] A referral letter is required. [[Chen#^a2]]" },
              secondary: { topic: "Other", bullets: ["Bring the letter. [[Chen#^a2]]"] } };
  assert.deepEqual(validateBriefing(d, { vault: v }).errors, []);
  assert.match(renderBriefing(d), /^\*\*Scan\*\*\nA follow-up/);
});

test("rejects uncited sentence, unresolved link, archived citation, too many bullets", () => {
  const v = vault();
  const r = validateBriefing({
    primary: { topic: "T", paragraph: "Cited fact here. [[Chen#^a1]] An uncited claim follows." },
    secondary: { topic: "S", bullets: ["a [[Old]]", "b [[Nope]]", "c [[Chen]]", "d [[Chen]]", "e [[Chen]]", "f [[Chen]]"] },
  }, { vault: v });
  const t = r.errors.join("\n");
  assert.match(t, /uncited sentence/);
  assert.match(t, /\[\[Nope\]\] does not resolve/);
  assert.match(t, /\[\[Old\]\] is archived/);
  assert.match(t, /6 bullets, limit 5/);
});

test("rejects restating the context; requires primary for secondary", () => {
  const v = vault();
  const ctx = "the follow-up scan is booked for three december at the clinic";
  const r = validateBriefing({ primary: { topic: "T", paragraph: "The follow-up scan is booked for three December at the clinic. [[Chen#^a1]]" } }, { vault: v, context: ctx });
  assert.match(r.errors.join("\n"), /restates/);
  assert.match(validateBriefing({ secondary: { topic: "S", bullets: ["x [[Chen]]"] } }, { vault: v }).errors.join(), /without a primary/);
});

test("word limits and single paragraph", () => {
  const v = vault();
  const long = Array(130).fill("word").join(" ") + ". [[Chen]]";
  assert.match(validateBriefing({ primary: { topic: "T", paragraph: long } }, { vault: v }).errors.join(), /words, limit 120/);
  assert.match(validateBriefing({ primary: { topic: "T", paragraph: "A. [[Chen]]\n\nB. [[Chen]]" } }, { vault: v }).errors.join(), /single paragraph/);
});

test("rejects speaking as a participant: second person, advice, question-style topics", async () => {
  const { addressesSomeone } = await import("../src/briefing/validate.mjs");
  const v = vault();
  assert.equal(addressesSomeone("You must not eat beforehand."), "You");
  assert.equal(addressesSomeone("Remember to bring the letter."), "Remember to");
  assert.equal(addressesSomeone("The user said \"you should go\" earlier."), null);
  assert.equal(addressesSomeone("Scan at 09:40; no food for 4 hours before."), null);
  const r = validateBriefing({ primary: { topic: "What to do before the scan?", paragraph: "You should bring the letter. [[Chen#^a2]]" } }, { vault: v });
  const t = r.errors.join("\n");
  assert.match(t, /speaks as a participant/);
  assert.match(t, /noun phrase/);
});
