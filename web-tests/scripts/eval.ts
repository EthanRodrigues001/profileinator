// Asks the brain your own test questions. Usage: npm run eval -- <questions.json>
// File: [{ "q": "expected salary?", "expect": "7 LPA" }]
import { readFileSync } from "node:fs";
import { ask } from "../lib/brain.ts";
import { db } from "../lib/db.ts";

const cases: { q: string; expect: string }[] = JSON.parse(readFileSync(process.argv[2], "utf8"));
let passed = 0;
for (const c of cases) {
  const ok = (await ask(db(), c.q, 3)).toLowerCase().includes(c.expect.toLowerCase());
  if (ok) passed++;
  console.log(`${ok ? "pass" : "FAIL"}  ${c.q}`);
}
console.log(`${passed}/${cases.length} found in the top 3 results`);
process.exit(passed === cases.length ? 0 : 1);
