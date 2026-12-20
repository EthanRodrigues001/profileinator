// What agents read, so you can see which facts answers lean on. Never fails the read it is recording.
import type { Db } from "./db.ts";

type Entry = { n: number; last: string; label: string };
const read = async (q: Db["query"]): Promise<Record<string, Entry>> => (await q("select value from doc where key = 'usage'"))[0]?.value ?? {};

export async function bump(db: Db, items: { id: string; label?: string }[]) {
  if (!items.length) return;
  try {
    await db.tx(async (q) => {
      const all = await read(q);
      for (const i of items) all[i.id] = { n: (all[i.id]?.n ?? 0) + 1, last: new Date().toISOString().slice(0, 10), label: i.label ?? i.id };
      // keep it small: the least read go first
      const kept = Object.entries(all).sort((a, b) => b[1].n - a[1].n || b[1].last.localeCompare(a[1].last)).slice(0, 500);
      await q("insert into doc (key, value) values ('usage', $1::jsonb) on conflict (key) do update set value = excluded.value", [JSON.stringify(Object.fromEntries(kept))]);
    });
  } catch (e) {
    console.error("usage not recorded:", (e as Error).message);
  }
}

export async function usageOf(db: Db, id: string) {
  const e = (await read(db.query))[id];
  return e && `${e.n} (last ${e.last})`;
}

export async function usage(db: Db, limit = 30) {
  const rows = Object.entries(await read(db.query)).sort((a, b) => b[1].n - a[1].n).slice(0, limit);
  return rows.map(([id, e]) => `- ${e.n}x ${e.label} [${id}] last ${e.last}`).join("\n") || "nothing has been read yet";
}
