// The typed writers, search, export, links and job match from the desktop app.
import { get, mutate, outdated } from "./brain.ts";
import { recordLinks } from "./extra.ts";
import type { Db } from "./db.ts";
import { render } from "./search.ts";

type Json = any;
const doc = async (db: Db, key: string): Promise<Json> => (await db.query("select value from doc where key = $1", [key]))[0]?.value ?? {};
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}+#]/gu, "");
const clean = (o: Json) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Append to me/<list> unless an entry with the same identity fields is already there. */
export async function addEntry(db: Db, list: string, identity: string[], entry: Json) {
  let already = false;
  await mutate(db, `add to ${list}`, `me/${list}`, (parent, key) => {
    const items: Json[] = (parent[key] ??= []);
    already = items.some((x) => identity.every((f) => norm(x[f]) === norm(entry[f])));
    if (!already) items.push(clean(entry));
  });
  return already ? `already stored in me/${list}, nothing added` : `added to me/${list}${await outdated(db.query, [entry.org, entry.school, entry.title, entry.name])}`;
}

/** Merge the given fields into the object at `path`. */
export async function merge(db: Db, path: string, fields: Json) {
  const given = clean(fields);
  if (!Object.keys(given).length) throw new Error("pass at least one field to change");
  const done = await mutate(db, "update", path, (parent, key) => void (parent[key] = { ...parent[key], ...given }));
  // keep the stale-note warning that follows the first line
  return [`updated ${path}: ${Object.keys(given).join(", ")}`, ...done.split("\n").slice(1)].join("\n");
}

export async function addLink(db: Db, link: Json) {
  await mutate(db, "add link", "me/links", (parent, key) => {
    const links: Json[] = (parent[key] ??= []);
    const i = links.findIndex((l) => l.id === link.id);
    if (i < 0) links.push(clean(link));
    else links[i] = { ...links[i], ...clean(link) };
  });
  return `link ${link.id} saved`;
}

export async function addSkill(db: Db, group: string, name: string) {
  let already = false;
  await mutate(db, "add skill", `me/skills/${group}`, (parent, key) => {
    const list: string[] = (parent[key] ??= []);
    already = list.some((x) => norm(x) === norm(name));
    if (!already) list.push(name);
  });
  return already ? `${name} is already in ${group}` : `${name} added to ${group}`;
}

export async function project(db: Db, name: string, fields: Json, create: boolean) {
  if (name.includes("/")) throw new Error("a project name cannot contain /");
  if (!create && !Object.hasOwn(await doc(db, "projects"), name)) throw new Error(`no project called ${name}: use add_project`);
  return merge(db, `projects/${name}`, fields);
}

export async function repos(db: Db, a: { q?: string; lang?: string; pinned?: boolean; limit?: number }) {
  const rows = Object.entries<Json>(await doc(db, "projects"))
    .filter(([n, p]) => !p.fork && (!a.pinned || p.pinned) && (!a.lang || [p.primary, ...Object.keys(p.langs ?? {})].some((l) => norm(l) === norm(a.lang))) && (!a.q || `${n} ${render(p)}`.toLowerCase().includes(a.q.toLowerCase())))
    .sort(([, x], [, y]) => Number(!!y.pinned) - Number(!!x.pinned) || String(y.pushed ?? "").localeCompare(String(x.pushed ?? "")))
    .slice(0, a.limit ?? 20);
  return rows.map(([n, p]) => `- ${n}${p.pinned ? " (pinned)" : ""}: ${p.tagline || p.summary || p.desc || "no description"}`).join("\n") || "no projects match";
}

/** Exact text search over every stored value, returning paths that can be passed to get or set. */
export async function search(db: Db, q: string) {
  const hits: string[] = [];
  const walk = (v: Json, path: string) => {
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}/${k}`);
    else if (v != null && `${path} ${v}`.toLowerCase().includes(q.toLowerCase())) hits.push(`${path}: ${String(v).slice(0, 160)}`);
  };
  walk(await doc(db, "me"), "me");
  walk(await doc(db, "projects"), "projects");
  return hits.slice(0, 40).join("\n") || "no matches";
}

export async function exportResume(db: Db) {
  const me = await doc(db, "me");
  const id = me.identity ?? {};
  const bullets = (v: Json) => (v ?? []).map((b: string) => `- ${b}\n`).join("");
  const pinned = Object.entries<Json>(await doc(db, "projects")).filter(([, p]) => p.pinned);
  return [
    `# ${id.name}\n${[id.email, id.phone, id.location].filter(Boolean).join(" · ")}\n${id.headline ?? ""}`,
    (me.links ?? []).filter((l: Json) => l.resume).map((l: Json) => `${l.label}: ${l.url}`).join("\n"),
    `## Summary\n${id.summary ?? ""}`,
    `## Experience\n${(me.experience ?? []).filter((e: Json) => e.public !== false).map((e: Json) => `**${e.role}**, ${e.org} (${e.start} to ${e.end})\n${bullets(e.highlights)}`).join("\n")}`,
    `## Projects\n${pinned.map(([n, p]) => `**${n}** ${p.live_url || p.homepage || ""}\n${bullets(p.bullets)}`).join("\n")}`,
    `## Education\n${(me.education ?? []).map((e: Json) => `- ${e.degree} ${e.field ?? ""}, ${e.school} (${e.end})`).join("\n")}`,
    `## Skills\n${(me.skills?.strong ?? []).join(", ")}`,
  ].join("\n\n");
}

async function checkOne(url: string) {
  const started = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const status = r.ok ? "ok" : [401, 403, 429, 999].includes(r.status) ? "gated" : "dead";
    return { url, status, code: r.status, ms: Date.now() - started };
  } catch {
    return { url, status: "down", code: 0, ms: Date.now() - started };
  }
}

export async function checkLinks(db: Db, only?: string) {
  if (only && !/^https?:\/\//i.test(only)) throw new Error("only http and https links can be checked");
  const me = await doc(db, "me");
  const pinned = Object.values<Json>(await doc(db, "projects")).filter((p) => p.pinned).map((p) => p.live_url || p.homepage);
  const urls = only ? [only] : [...new Set([...(me.links ?? []).map((l: Json) => l.url), ...pinned])].filter((u): u is string => /^https?:\/\//i.test(u ?? ""));
  const results = await Promise.all(urls.map(checkOne));
  await recordLinks(db, results);
  return results.map((r) => `${r.status} ${r.code} ${r.ms}ms ${r.url}`).join("\n") || "no links stored";
}

const COMMON = "python java javascript typescript go rust c++ c# php kotlin swift sql graphql rest react next.js vue angular svelte node.js express django flask fastapi tailwind aws azure gcp docker kubernetes terraform linux postgresql mysql mongodb redis kafka pytorch tensorflow scikit-learn pandas llm langchain rag flutter figma prisma drizzle supabase firebase vercel".split(" ");

/** Which technologies a job description asks for that the profile can back. */
export async function matchJob(db: Db, text: string) {
  const me = (await get(db, "me")) as Json;
  const stack: string[] = (me.stack ?? []).map((s: Json) => s.name);
  const known = [...stack, ...(me.skills?.strong ?? []), ...(me.skills?.working ?? [])];
  const jd = text.toLowerCase();
  const has = (term: string) => new RegExp(`(^|[^a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9+#])`).test(jd);
  const asked = [...new Set([...COMMON, ...stack.map((s) => s.toLowerCase())])].filter(has);
  const avoid = (me.positioning?.avoid ?? []).join(" ").toLowerCase();
  const never = [...(me.skills?.no_evidence ?? []), ...(me.claim_gaps ?? []).map((c: Json) => c.name)].map(norm);
  const out = { backed: [] as string[], gaps: [] as string[], avoid: [] as string[] };
  for (const term of asked) {
    const t = norm(term);
    const evidence = known.some((k) => norm(k) === t || (t.length > 3 && norm(k).includes(t)));
    if (never.includes(t)) (avoid.includes(term) ? out.avoid : out.gaps).push(term);
    else (evidence ? out.backed : out.gaps).push(term);
  }
  const scored = out.backed.length + out.gaps.length;
  return { score: scored ? Math.round((out.backed.length / scored) * 100) : 0, ...out, note: "Only technologies are matched. Never claim a gap." };
}
