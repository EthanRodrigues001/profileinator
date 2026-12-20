// The rest of the desktop app's tools: link history, activity log, setup checklist, integrations, file upkeep.
import { createHash } from "node:crypto";
import { read, write } from "./brain.ts";
import type { Db } from "./db.ts";
import { KINDS, type Store } from "./files.ts";

type Json = any;

// ---------- links ----------
export async function recordLinks(db: Db, results: { url: string; status: string; code: number; ms: number }[]) {
  const day = new Date().toISOString().slice(0, 10);
  await db.tx(async (q) => {
    const all = await read(q, "links");
    for (const { url, ...r } of results) all[url] = { ...r, checked: day, history: [...(all[url]?.history ?? []), { at: day, ...r }].slice(-10) };
    await write(q, "links", all);
  });
}

export async function links(db: Db) {
  const all = await read(db.query, "links");
  return Object.entries<Json>(all).map(([url, r]) => `${r.status} ${r.code} ${r.checked} ${url}`).join("\n") || "nothing checked yet: call check_links";
}

export async function linkHistory(db: Db, url: string) {
  const r = (await read(db.query, "links"))[url];
  return r ? r.history.map((h: Json) => `${h.at} ${h.status} ${h.code} ${h.ms}ms`).join("\n") : "that link has not been checked";
}

/** Recent changes and notes together, newest first. */
export async function log(db: Db, limit = 20) {
  // the old app's activity, ported once
  const old = (await read(db.query, "desktop_export")).profile?.log ?? [];
  const before = old.filter((l: Json) => l.kind === "change").map((l: Json) => ({ at: l.ts * 1000, what: `desktop: ${l.text}` }));
  const rows = await db.query(
    `select at, coalesce(what, op || ' ' || target) as what from history where target not like 'memory/%' union all select created as at, 'memory: ' || text as what from memory where status <> 'forgotten' order by at desc limit $1`,
    [limit],
  );
  return [...rows, ...before].sort((a, b) => +new Date(b.at) - +new Date(a.at)).slice(0, limit).map((r) => `${new Date(r.at).toISOString().slice(0, 16).replace("T", " ")} ${String(r.what).slice(0, 200)}`).join("\n") || "nothing yet";
}

// ---------- setup ----------
export async function onboarding(db: Db) {
  const [me, projects, checked] = [await read(db.query, "me"), await read(db.query, "projects"), await read(db.query, "links")];
  const id = me.identity ?? {};
  const pinned = Object.entries<Json>(projects).filter(([, p]) => p.pinned);
  const has = (v: Json) => Array.isArray(v) && v.length > 0;
  const gap = (items: string[], text: string) => (items.length ? `${text}: ${items.join(", ")}` : "");
  const steps: [string, string][] = [
    ["Identity", gap(["name", "email", "phone", "location", "headline", "summary"].filter((k) => !id[k]), "ask, then set_identity")],
    ["Links", gap(["github", "linkedin"].filter((l) => !(me.links ?? []).some((x: Json) => x.id === l)), "ask, then add_link")],
    ["GitHub projects", Object.keys(projects).length ? "" : "call sync"],
    ["Tech stack", has(me.stack) ? "" : "call sync, which reads each repo's dependencies"],
    ["Experience", has(me.experience) ? "" : "ask one role at a time, then add_experience"],
    ["Education", has(me.education) ? "" : "ask, then add_education"],
    ["Achievements", has(me.achievements) ? "" : "ask (optional), then add_achievement"],
    ["Resume projects", pinned.length < 4 ? "ask which 4 to 6 projects show their work best, then pin" :
      gap(pinned.filter(([, p]) => !p.tagline || !has(p.bullets)).map(([n]) => n), "needs a tagline and outcome bullets (update_project)")],
    ["Positioning", me.positioning?.direction || me.target ? "" : "ask the target role, then set_positioning"],
    ["Standard answers", gap(["work_authorization", "notice_period", "expected_salary", "willing_to_relocate", "earliest_start_date"].filter((k) => !me.answers?.[k]), "ask, then set_answer")],
    ["Link health", Object.keys(checked).length ? "" : "call check_links"],
  ];
  return `# Setup: ${steps.filter(([, t]) => !t).length} of ${steps.length} steps done\nAsk one section at a time and never invent facts.\n` +
    steps.map(([name, todo]) => `## [${todo ? " " : "x"}] ${name}${todo ? `\n${todo}` : ""}`).join("\n");
}

export function integrations() {
  const on = (v: string, how: string) => (process.env[v] ? "connected" : how);
  return {
    github: on("GITHUB_TOKEN", "public repos only: add GITHUB_TOKEN"),
    files_and_backups: on("UPLOADTHING_TOKEN", "add UPLOADTHING_TOKEN"),
    meaning_search: on("GEMINI_API_KEY", "keyword search only: add GEMINI_API_KEY"),
    daily_job: on("CRON_SECRET", "off: add CRON_SECRET"),
    linkedin: "no public API: import your data export by hand",
  };
}

// ---------- files ----------
const LINK_TYPES = ["project", "experience", "education", "achievement"] as const;
export type FileLink = { type: (typeof LINK_TYPES)[number]; ref: string };
const same = (a: FileLink, b: FileLink) => a.type === b.type && a.ref === b.ref;

export async function updateFile(db: Db, a: { id: string; name?: string; note?: string; label?: string; kind?: (typeof KINDS)[number]; current?: boolean; link?: FileLink; unlink?: FileLink }) {
  return db.tx(async (q) => {
    const all = await read(q, "files");
    const f = Object.hasOwn(all, a.id) ? all[a.id] : undefined;
    if (!f) throw new Error(`no file ${a.id}`);
    for (const k of ["name", "note", "label", "kind"] as const) if (a[k] !== undefined) f[k] = a[k];
    if (a.current) {
      for (const x of Object.values<Json>(all)) if (x.kind === f.kind) x.current = false;
      f.current = true;
    }
    if (a.link && !(f.links ?? []).some((l: FileLink) => same(l, a.link!))) f.links = [...(f.links ?? []), a.link];
    if (a.unlink) f.links = (f.links ?? []).filter((l: FileLink) => !same(l, a.unlink!));
    await write(q, "files", all);
    return `file ${a.id} updated`;
  });
}

export async function setAvatar(db: Db, id: string) {
  const f = (await read(db.query, "files"))[id];
  if (!f || !["avatar", "screenshot"].includes(f.kind)) throw new Error(`no image file ${id}`);
  await db.tx(async (q) => {
    const me = await read(q, "me");
    me.identity = { ...me.identity, avatar: id };
    await write(q, "me", me);
  });
  return "profile picture set";
}

/** Space used by kind, and files with identical contents. Fingerprints are computed once and remembered. */
export async function storage(db: Db, s: Store) {
  const files = Object.values<Json>(await read(db.query, "files"));
  const found: Record<string, string> = {};
  for (const f of files) if (!f.sha) found[f.id] = createHash("sha256").update(await s.get(f.key)).digest("hex");
  if (Object.keys(found).length)
    await db.tx(async (q) => {
      const all = await read(q, "files");
      for (const [id, sha] of Object.entries(found)) if (all[id]) all[id].sha = sha;
      await write(q, "files", all);
    });
  const by_kind: Record<string, { files: number; bytes: number }> = {};
  const groups: Record<string, string[]> = {};
  for (const f of files) {
    const k = (by_kind[f.kind] ??= { files: 0, bytes: 0 });
    k.files++, (k.bytes += f.size);
    (groups[f.sha ?? found[f.id]] ??= []).push(f.id);
  }
  return { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0), by_kind, duplicates: Object.values(groups).filter((g) => g.length > 1) };
}
