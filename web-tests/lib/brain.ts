// Every operation on the brain. The MCP route (and later the dashboard) only calls these.
import type { Db, Query } from "./db.ts";
import { embedder, similarity, type Embedder } from "./embed.ts";
import { rank, render, type Item } from "./search.ts";
import { bump } from "./usage.ts";

type Json = any;
type Memory = { id: number; text: string; topic: string; source: string; status: string; replaces: number | null; created: string };

export const read = async (q: Query, key: string): Promise<Json> => (await q("select value from doc where key = $1", [key]))[0]?.value ?? {};
export const write = (q: Query, key: string, value: Json) =>
  q("insert into doc (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value", [key, JSON.stringify(value)]);
export const record = (q: Query, op: string, target: string, before: Json, what: string | null = null) =>
  q("insert into history (op, target, before, what) values ($1, $2, $3::jsonb, $4)", [op, target, JSON.stringify(before), what]);

const short = (v: Json) => (v === undefined || v === null ? "nothing" : typeof v === "string" ? v : render(v)).slice(0, 100);

/** A change in words: what a list gained or lost, or the old and new value. */
function change_in_words(path: string, was: Json, now: Json) {
  if (Array.isArray(now) && (was === undefined || Array.isArray(was))) {
    const text = (l: Json[]) => new Set(l.map((x) => JSON.stringify(x)));
    const old = text(was ?? []), next = text(now);
    const added = now.filter((x) => !old.has(JSON.stringify(x))), gone = (was ?? []).filter((x: Json) => !next.has(JSON.stringify(x)));
    return `${path}: ${[added.length && `added ${added.map(short).join(", ")}`, gone.length && `removed ${gone.map(short).join(", ")}`].filter(Boolean).join("; ") || "reordered"}`;
  }
  return now === undefined ? `${path}: removed ${short(was)}` : `${path}: ${short(was)} -> ${short(now)}`;
}

const active = (q: Query) => q("select * from memory where status in ('unconfirmed', 'confirmed') order by id desc") as Promise<Memory[]>;
const line = (m: Memory) => `[memory ${m.id}${m.status === "unconfirmed" ? ", unconfirmed" : ""}${m.topic ? `, ${m.topic}` : ""}] ${m.text}`;

// Every agent sees everything, so credentials and identity numbers are never stored.
const SECRET = /\b\d{4}[ -]\d{4}[ -]\d{4}\b|\b[A-Z]{5}\d{4}[A-Z]\b|password\s*[:=]\s*\S+|\b(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_\w{30,}|AKIA[0-9A-Z]{16}|npg_[A-Za-z0-9]{10,})/i;
export function refuseSecrets(value: unknown) {
  if (SECRET.test(JSON.stringify(value) ?? "")) throw new Error("this looks like a password, key or identity number, which the brain does not store");
}

// ---------- paths ----------
function parts(path: string): string[] {
  const p = path.split("/").filter(Boolean);
  if (p[0] !== "me" && p[0] !== "projects") throw new Error("path must start with me/ or projects/");
  if (p.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) throw new Error("that path segment is not allowed");
  return p;
}
const at = (v: Json, keys: string[]): Json => keys.reduce((c, k) => (c == null || !Object.hasOwn(c, k) ? undefined : c[k]), v);

/** Change `path` inside its document, keeping the old value of the parent so undo can put it back. */
export async function mutate(db: Db, op: string, path: string, change: (parent: Json, key: string) => void) {
  const [root, ...rest] = parts(path);
  if (!rest.length) throw new Error("give a path below me/ or projects/, such as me/identity/location");
  return db.tx(async (q) => {
    const doc = await read(q, root);
    let parent = doc;
    for (const k of rest.slice(0, -1)) {
      if (parent[k] == null || typeof parent[k] !== "object") parent[k] = {};
      parent = parent[k];
    }
    const above = [root, ...rest.slice(0, -1)];
    const parentBefore = structuredClone(at(doc, above.slice(1)) ?? null);
    const key = rest.at(-1)!;
    if (Array.isArray(parent) && !(Number.isInteger(+key) && +key >= 0 && +key <= parent.length))
      throw new Error(`${above.join("/")} is a list: use an index from 0 to ${parent.length}`);
    const was = structuredClone(parent[key]);
    // name the thing that changed: the old value, the project, or the job or school the field belongs to
    const names = path.startsWith("me/identity") ? [was] : [was, root === "projects" ? rest[0] : "", parent.org, parent.school, parent.title];
    change(parent, key);
    // a removed list item shifts the others, so the list itself is compared
    const what = Array.isArray(parent) && op === "del" ? `${path}: removed ${short(was)}` : change_in_words(path, was, parent[key]);
    await record(q, op, above.join("/"), parentBefore, what);
    await write(q, root, doc);
    return `ok: ${op} ${path}${await outdated(q, names)}`;
  });
}

/** Notes that name what just changed, so the agent can bring them up to date instead of leaving two versions. */
export async function outdated(q: Query, terms: unknown[]) {
  const words = [...new Set(terms.filter((t): t is string => typeof t === "string" && t.length >= 4 && t.length <= 80 && !/^[\d\s-]+$/.test(t)).map((t) => t.toLowerCase()))];
  const hits = words.length ? (await active(q)).filter((m) => words.some((w) => m.text.toLowerCase().includes(w))).slice(0, 5) : [];
  return hits.length
    ? `\nThese notes mention it and may now be out of date. If one disagrees, tell the user and save the new version with remember(replaces=id):\n${hits.map((m) => `- ${line(m).slice(0, 220)}`).join("\n")}`
    : "";
}

// ---------- reading ----------
export async function get(db: Db, path: string) {
  const [root, ...rest] = parts(path);
  const v = at(await read(db.query, root), rest);
  if (v === undefined) throw new Error(`nothing at ${path}`);
  return v;
}

function projectText(p: Json): string {
  return render({
    tagline: p.tagline, description: p.desc, summary: p.summary, category: p.category, status: p.status, when: p.when,
    stack: p.stack, language: p.primary, bullets: p.bullets, note: p.note, visibility: p.visibility, site: p.live_url || p.homepage, repo: p.url,
  });
}

export async function ask(db: Db, question: string, limit = 8, embed: Embedder | undefined = embedder()) {
  const [me, projects, memories] = [await read(db.query, "me"), await read(db.query, "projects"), await active(db.query)];
  const items: Item[] = memories.map((m) => ({ id: `memory/${m.id}`, title: m.topic, text: line(m), boost: 1.3 }));
  for (const [key, value] of Object.entries<Json>(me)) {
    const path = `me/${key}`;
    if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value))
        items.push({ id: `${path}/${k}`, title: `${key} ${Array.isArray(value) ? "" : k}`, text: render(v) });
    else items.push({ id: path, title: key, text: render(value) });
  }
  for (const [name, p] of Object.entries<Json>(projects))
    if (!p.fork) items.push({ id: `projects/${name}`, title: `project ${name}`, text: projectText(p), boost: p.pinned ? 1.3 : 0.7 });

  const all = items.filter((i) => i.text);
  const want = Math.min(Math.max(limit, 1), 30);
  let hits = rank(all, question, want * 3);
  if (embed) {
    try {
      // contact details are never sent out; keyword search finds them anyway
      const usable = all.filter((i) => !/^me\/(identity|links)/.test(i.id));
      const scores = await similarity(db, embed, question, usable.map((i) => `${i.title}: ${i.text}`.slice(0, 2000)));
      const close = usable.map((item, i) => ({ item, score: scores[i] })).sort((a, b) => b.score - a.score).slice(0, want * 3);
      // reciprocal rank fusion; a meaning-only match must be close enough, so unrelated questions still find nothing
      const fused = new Map<Item, number>(hits.map((h, i) => [h, 1 / (20 + i)]));
      close.forEach((c, i) => (fused.has(c.item) || c.score >= 0.62) && fused.set(c.item, (fused.get(c.item) ?? 0) + 1 / (20 + i)));
      hits = [...fused].sort((a, b) => b[1] - a[1]).map(([item]) => item);
    } catch (e) {
      console.error("semantic search skipped:", (e as Error).message);
    }
  }
  hits = hits.slice(0, want);
  await bump(db, hits.map((h) => ({ id: h.id, label: h.title })));
  if (!hits.length) return `Nothing stored matches "${question}". Do not guess: ask the user, then save the answer with remember.`;
  return hits.map((h) => `### ${h.id}\n${h.text.slice(0, 2000)}`).join("\n\n");
}

/** The overview an agent loads first. It never states how many repos exist: only pinned projects are worth showing. */
export async function brief(db: Db, full = false) {
  const [me, projects, memories] = [await read(db.query, "me"), await read(db.query, "projects"), await active(db.query)];
  const section = (title: string, body: string) => (body ? `## ${title}\n${body}\n\n` : "");
  const list = (v: Json) => Object.values<Json>(v ?? {}).map((x) => `- ${render(x)}`).join("\n");
  const fields = (v: Json) => Object.entries<Json>(v ?? {}).map(([k, x]) => `- ${k}: ${x === null ? "UNANSWERED, ask the user" : render(x)}`).join("\n");
  const known = ["identity", "answers", "links", "experience", "education", "achievements", "skills", "positioning", "claim_gaps", "stack", "target"];
  const tier = (t: string) => (me.stack ?? []).filter((x: Json) => x.tier === t).map((x: Json) => x.name).join(", ");
  return (
    section("Identity", fields(me.identity)) +
    section("Application answers", fields(me.answers)) +
    section("Positioning", fields(me.positioning)) +
    section("Experience (an end date in the past means the role is over)", list(me.experience)) +
    section("Education", list(me.education)) +
    section("Achievements", list(me.achievements)) +
    section("Skills", fields(me.skills)) +
    section("Stack by evidence", (full ? ["Core", "Regular", "Working", "Tried", "Past"] : ["Core", "Regular", "Working"]).map((t) => (tier(t) ? `- ${t}: ${tier(t)}` : "")).filter(Boolean).join("\n")) +
    section("Never claim", (me.claim_gaps ?? []).map((c: Json) => c.name).join(", ")) +
    section("Links", list(me.links)) +
    section("Pinned projects", Object.entries<Json>(projects).filter(([, p]) => p.pinned).map(([n, p]) => `- ${n}: ${projectText(p)}`).join("\n")) +
    section("Other projects", full ? Object.entries<Json>(projects).filter(([, p]) => !p.pinned && !p.fork).map(([n, p]) => `- ${n}: ${p.tagline || p.summary || p.desc || ""}`).join("\n") : "") +
    section("Memories, newest first", memories.slice(0, 60).map((m) => `- ${line(m)}`).join("\n")) +
    section("Also stored (read with get)", Object.keys(me).filter((k) => !known.includes(k)).map((k) => `me/${k}`).join(", "))
  ).trim() || "The brain is empty. Ask the user about themselves and save what they say with remember.";
}

export async function autofill(db: Db) {
  const me = await read(db.query, "me");
  const answers = Object.entries<Json>(me.answers ?? {});
  return {
    values: {
      ...me.identity,
      ...Object.fromEntries((me.links ?? []).map((l: Json) => [l.id, l.url])),
      ...Object.fromEntries(answers.filter(([, v]) => v !== null)),
    },
    missing: answers.filter(([, v]) => v === null).map(([k]) => k),
  };
}

// ---------- facts ----------
export const set = async (db: Db, path: string, value: Json) => (refuseSecrets(value), mutate(db, "set", path, (p, k) => void (p[k] = value)));

export const append = async (db: Db, path: string, value: Json) =>
  mutate(db, "append", path, (p, k) => {
    refuseSecrets(value);
    if (p[k] != null && !Array.isArray(p[k])) throw new Error(`${path} is not a list: use set`);
    (p[k] ??= []).push(value);
  });

export const del = (db: Db, path: string) =>
  mutate(db, "del", path, (p, k) => {
    if (!Object.hasOwn(p, k)) throw new Error(`nothing at ${path}`);
    if (Array.isArray(p)) p.splice(+k, 1);
    else delete p[k];
  });

// ---------- memories ----------
export async function remember(db: Db, text: string, topic = "", replaces?: number) {
  if (!text.trim()) throw new Error("text is required");
  refuseSecrets(text);
  return db.tx(async (q) => {
    const same = await q("select id from memory where lower(text) = lower($1) and status in ('unconfirmed', 'confirmed')", [text.trim()]);
    if (same.length) return `already stored as memory ${same[0].id}`;
    if (replaces && !(await q("select 1 from memory where id = $1", [replaces])).length) throw new Error(`no memory ${replaces}`);
    const [m] = await q("insert into memory (text, topic, replaces) values ($1, $2, $3) returning id", [text.trim(), topic.trim(), replaces ?? null]);
    await record(q, "remember", `memory/${m.id}`, { status: "forgotten" });
    const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]{5,}/gu) ?? []);
    const close = replaces ? [] : (await active(q)).filter((o) => o.id !== m.id && [...words].filter((w) => o.text.toLowerCase().includes(w)).length >= 3).slice(0, 3);
    return `saved as memory ${m.id} (unconfirmed until the user approves it)` +
      (close.length ? `\nSimilar notes already stored. If the new one updates one of them, call remember again with replaces=id:\n${close.map((o) => `- ${line(o).slice(0, 220)}`).join("\n")}` : "");
  });
}

async function status(q: Query, op: string, id: number, to: string) {
  const [m] = await q("select status, replaces from memory where id = $1", [id]);
  if (!m) throw new Error(`no memory ${id}`);
  await record(q, op, `memory/${id}`, { status: m.status });
  await q("update memory set status = $2 where id = $1", [id, to]);
  return m as Memory;
}

/** Approving a memory that replaces an older one retires the older one. It stays in history. */
export const confirm = (db: Db, id: number) =>
  db.tx(async (q) => {
    const m = await status(q, "confirm", id, "confirmed");
    if (m.replaces) await status(q, "supersede", m.replaces, "superseded");
    return `memory ${id} confirmed${m.replaces ? `, memory ${m.replaces} is now history` : ""}`;
  });

export const forget = (db: Db, id: number) => db.tx(async (q) => (await status(q, "forget", id, "forgotten"), `memory ${id} forgotten (undo restores it)`));

export async function memories(db: Db, filter: { status?: string; topic?: string }) {
  const rows = await db.query(
    "select * from memory where ($1::text is null or status = $1) and ($2::text is null or topic ilike $2) order by id desc limit 200",
    [filter.status ?? null, filter.topic ?? null],
  );
  return rows.length ? rows.map((m: Memory) => `${line(m)} (${m.status})`).join("\n") : "no memories match";
}

// ---------- undo ----------
export const history = (db: Db, limit = 20) => db.query("select id, at, op, target from history order by id desc limit $1", [Math.min(limit, 100)]);

export const undo = (db: Db, n = 1) =>
  db.tx(async (q) => {
    const done: string[] = [];
    for (const h of await q("select * from history order by id desc limit $1", [Math.min(Math.max(n, 1), 50)])) {
      const [root, ...rest] = h.target.split("/");
      if (root === "memory") await q("update memory set status = $2 where id = $1", [+rest[0], h.before.status]);
      else if (!rest.length) await write(q, root, h.before);
      else {
        const doc = await read(q, root);
        const parent = at(doc, rest.slice(0, -1));
        if (h.before === null) delete parent[rest.at(-1)!];
        else parent[rest.at(-1)!] = h.before;
        await write(q, root, doc);
      }
      await q("delete from history where id = $1", [h.id]);
      done.push(`undid ${h.op} ${h.target}`);
    }
    return done.join("\n") || "nothing to undo";
  });
