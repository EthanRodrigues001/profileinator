// Keeps me/stack current from what repositories actually declare, the same rules as the desktop app.
import { DEPS } from "./deps.ts";

type Json = any;
export const MANIFESTS = ["package.json", "requirements.txt", "Cargo.toml", "pyproject.toml"];
const SKIP = new Set(["node_modules", "dist", "build", "public", "docs", "doc", "assets", "static", "test", "tests", "examples", "scripts", "vendor", "target"]);
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9+#]/g, "");

/** Manifests at the top level and one folder down (monorepos, backend/, src-tauri/). */
export const isManifest = (path: string) => {
  const p = path.split("/");
  return p.length <= 2 && MANIFESTS.includes(p.at(-1)!) && !(p.length === 2 && (p[0].startsWith(".") || SKIP.has(p[0])));
};

export function depsIn(file: string, body: string): string[] {
  if (file === "package.json") {
    try {
      const v = JSON.parse(body);
      return ["dependencies", "devDependencies", "peerDependencies"].flatMap((k) => Object.keys(v[k] ?? {}));
    } catch {
      return [];
    }
  }
  const name = (s: string) => s.trim().replace(/^["',]+|["',]+$/g, "").split(/[=<>~![; ^]/)[0].toLowerCase();
  const lines = body.split("\n").map((l) => l.trim());
  if (file === "requirements.txt") return lines.filter((l) => l && !l.startsWith("#") && !l.startsWith("-")).map(name);
  const out: string[] = [];
  let table = false, list = false;
  for (const l of lines) {
    if (l.startsWith("[") && !l.startsWith('["')) (table = l.includes("dependencies")), (list = false);
    else if (l.startsWith("dependencies") && l.includes("[")) {
      list = !l.includes("]");
      if (!list) out.push(...[...l.matchAll(/["']([^"']+)["']/g)].map((m) => name(m[1])));
    } else if (list) l.startsWith("]") ? (list = false) : out.push(name(l));
    else if (table && l.includes("=")) out.push(name(l.split("=")[0]));
  }
  return out.filter(Boolean);
}

export function techFor(dep: string) {
  const d = dep.toLowerCase();
  const hit = DEPS.find(([k]) => (k.endsWith("/") ? d.startsWith(k) : d === k));
  return hit && { name: hit[1], category: hit[2] };
}

const tier = (count: number, recent: boolean) => (!recent ? "Past" : count >= 15 ? "Core" : count >= 5 ? "Regular" : count >= 2 ? "Working" : "Tried");

/** Update evidence in the stack from every non-fork repo. Entries you added by hand keep your tier and note. */
export function buildStack(stack: Json[], projects: Json, now = Date.now()) {
  const found = new Map<string, { name: string; category: string; repos: [string, Json][]; bytes: number }>();
  const see = (name: string, category: string, repo: string, p: Json, bytes = 0) => {
    const k = `${norm(name)}|${category}`;
    const e = found.get(k) ?? { name, category, repos: [], bytes: 0 };
    if (!e.repos.some(([r]) => r === repo)) e.repos.push([repo, p]);
    e.bytes += bytes;
    found.set(k, e);
  };
  let total = 0;
  for (const [repo, p] of Object.entries<Json>(projects)) {
    if (p.fork || !p.url) continue;
    for (const t of p.detected ?? []) see(t.name, t.category, repo, p);
    for (const [lang, bytes] of Object.entries<number>(p.langs ?? {})) (total += bytes), see(lang, "Languages", repo, p, bytes);
  }
  const cutoff = new Date(now - 365 * 86400_000).toISOString().slice(0, 10);
  const out = stack.map((s) => ({ ...s }));
  for (const t of found.values()) {
    const newest = t.repos.sort((a, b) => String(b[1].pushed).localeCompare(String(a[1].pushed)));
    const last = String(newest[0][1].pushed ?? "").slice(0, 10);
    const facts = {
      projects: t.repos.length, last_used: last,
      first_seen: t.repos.map(([, p]) => String(p.created ?? "").slice(0, 10)).filter(Boolean).sort()[0] ?? "",
      recent: newest.slice(0, 3).map(([r]) => r),
    };
    const grade = tier(t.repos.length, last >= cutoff);
    const note = t.category === "Languages" && total ? `${((t.bytes / total) * 100).toFixed(1)}% of code bytes` : "";
    const old = out.find((s) => norm(s.name) === norm(t.name) && s.category === t.category);
    if (!old) out.push({ name: t.name, category: t.category, tier: grade, ...facts, source: "scan", ...(note && { note }) });
    else Object.assign(old, facts, old.source === "scan" ? { tier: grade, ...(note && { note }) } : {});
  }
  return out;
}
