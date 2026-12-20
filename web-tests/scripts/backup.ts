// Saves the whole cloud brain to a private folder outside the repo. Usage: npm run backup
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { db } from "../lib/db.ts";

const dir = join(homedir(), "Documents", "profileinator-backups");
mkdirSync(dir, { recursive: true });
const out: Record<string, unknown[]> = {};
for (const table of ["doc", "memory", "history"]) out[table] = await db().query(`select * from ${table}`);
const file = join(dir, `brain-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`saved ${file} (${out.memory.length} memories)`);
process.exit(0);
