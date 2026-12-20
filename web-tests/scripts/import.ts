// One-time import of the desktop app's profile.json.
// Usage: node --env-file=.env.local scripts/import.ts <profile.json> [corrections.json] [--force]
import { readFileSync } from "node:fs";
import { set } from "../lib/brain.ts";
import { db, SCHEMA } from "../lib/db.ts";

const [file, fixes] = process.argv.slice(2).filter((a) => a !== "--force");
if (!file) throw new Error("usage: import.ts <profile.json> [corrections.json] [--force]");
const data = JSON.parse(readFileSync(file, "utf8"));
const d = db();

for (const sql of SCHEMA) await d.query(sql);
if ((await d.query("select 1 from doc limit 1")).length && !process.argv.includes("--force"))
  throw new Error("The database already has data. Importing would overwrite it; pass --force if that is what you want.");

await d.tx(async (q) => {
  for (const key of ["me", "projects"])
    await q("insert into doc (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value", [key, JSON.stringify(data[key] ?? {})]);
  // notes from the old activity log become confirmed memories
  for (const n of (data.log ?? []).filter((n: any) => n.kind !== "change" && n.text))
    if (!(await q("select 1 from memory where text = $1", [n.text])).length)
      await q("insert into memory (text, topic, source, status) values ($1, $2, 'import', 'confirmed')", [n.text, n.kind ?? "note"]);
});

// corrections: {"set": {"me/path": value}, "memories": ["..."]}
if (fixes) {
  const c = JSON.parse(readFileSync(fixes, "utf8"));
  for (const [path, value] of Object.entries(c.set ?? {})) await set(d, path, value);
  for (const text of c.memories ?? [])
    if (!(await d.query("select 1 from memory where text = $1", [text])).length)
      await d.query("insert into memory (text, topic, source, status) values ($1, 'preferences', 'user', 'confirmed')", [text]);
}

console.log("imported");
process.exit(0);
