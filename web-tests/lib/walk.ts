// The graph questions agents can ask: explain a node, walk its neighbours, connect two things.
import { read } from "./brain.ts";
import type { Db } from "./db.ts";
import { buildGraph, type Edge, type Node } from "./graph.ts";
import { bump, usageOf } from "./usage.ts";

export async function loadGraph(db: Db) {
  const q = db.query;
  const [me, projects, applications, memories] = await Promise.all([
    read(q, "me"), read(q, "projects"), read(q, "applications"),
    q("select id, text, topic, status from memory where status in ('unconfirmed', 'confirmed')"),
  ]);
  return buildGraph(me, projects, memories, applications);
}

type G = ReturnType<typeof buildGraph>;
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#]/g, "");

/** An id or a label. Several matches are reported, never guessed. */
function resolve(g: G, q: string): Node {
  const exact = g.nodes.find((n) => n.id === q);
  if (exact) return exact;
  const k = norm(q);
  if (!k) throw new Error("give a name or id");
  const same = g.nodes.filter((n) => norm(n.label) === k);
  const order = ["tech", "project", "experience", "education", "org"];
  const rank = (n: Node) => (order.indexOf(n.kind) + 1 || 99);
  if (same.length) return same.sort((a, b) => rank(a) - rank(b))[0];
  const close = g.nodes.filter((n) => norm(n.label).includes(k));
  if (close.length === 1) return close[0];
  if (!close.length) throw new Error(`nothing in the graph matches "${q}"`);
  throw new Error(`"${q}" matches several, pick an id:\n${close.slice(0, 8).map((n) => `${n.id}  ${n.label}`).join("\n")}`);
}

const touching = (g: G, id: string) => g.edges.filter((e) => e.a === id || e.b === id);
const other = (e: Edge, id: string) => (e.a === id ? e.b : e.a);

export async function explain(db: Db, q: string) {
  const g = await loadGraph(db);
  const n = resolve(g, q);
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const groups: Record<string, string[]> = {};
  for (const e of touching(g, n.id)) (groups[e.a === n.id ? e.rel : `${e.rel} (from)`] ??= []).push(byId.get(other(e, n.id))!.label);
  const reads = await usageOf(db, n.id);
  await bump(db, [n]);
  return [`# ${n.label} [${n.kind}] id ${n.id}`, ...n.info, reads && `agent reads: ${reads}`, "## connections",
    ...Object.entries(groups).map(([rel, l]) => `- ${rel}: ${l.slice(0, 15).join(", ")}${l.length > 15 ? " and more" : ""}`)].filter(Boolean).join("\n");
}

export async function neighbors(db: Db, q: string, depth = 1, rel?: string) {
  const g = await loadGraph(db);
  const start = resolve(g, q);
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const seen = new Set([start.id]);
  let edge = [start.id];
  const out = [`# around ${start.label}`];
  for (let hop = 1; hop <= Math.min(Math.max(depth, 1), 3); hop++) {
    const next: string[] = [], lines: string[] = [];
    for (const u of edge)
      for (const e of touching(g, u)) {
        const v = other(e, u);
        // the person connects to everything, so walking through them says nothing
        if (seen.has(v) || byId.get(v)!.kind === "person" || (rel && e.rel !== rel)) continue;
        seen.add(v);
        next.push(v);
        lines.push(`- ${byId.get(u)!.label} ${e.a === u ? "->" : "<-"} [${e.rel}] ${byId.get(v)!.label} (${byId.get(v)!.kind})`);
      }
    if (lines.length) out.push(`## ${hop} hop${hop > 1 ? "s" : ""}`, ...lines.slice(0, 40), ...(lines.length > 40 ? ["- and more"] : []));
    edge = next;
  }
  await bump(db, [start]);
  return out.join("\n");
}

export async function path(db: Db, from: string, to: string) {
  const g = await loadGraph(db);
  const a = resolve(g, from), b = resolve(g, to);
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const prev = new Map<string, Edge | null>([[a.id, null]]);
  const queue = [a.id];
  while (queue.length && !prev.has(b.id)) {
    const u = queue.shift()!;
    for (const e of touching(g, u)) {
      const v = other(e, u);
      if (prev.has(v) || (byId.get(v)!.kind === "person" && v !== b.id)) continue;
      prev.set(v, e);
      queue.push(v);
    }
  }
  await bump(db, [a, b]);
  if (!prev.has(b.id)) return `No link between ${a.label} and ${b.label}, apart from through you.`;
  let text = b.label;
  for (let v = b.id; v !== a.id; ) {
    const e = prev.get(v)!;
    const u = other(e, v);
    text = `${byId.get(u)!.label} ${e.a === u ? "->" : "<-"} [${e.rel}] ${text}`;
    v = u;
  }
  return text;
}

export async function stats(db: Db) {
  const g = await loadGraph(db);
  const count = (keys: string[]) => keys.reduce<Record<string, number>>((c, k) => ((c[k] = (c[k] ?? 0) + 1), c), {});
  const degree = count(g.edges.flatMap((e) => [e.a, e.b]));
  return {
    items: g.nodes.length, connections: g.edges.length, by_kind: count(g.nodes.map((n) => n.kind)),
    most_connected: g.nodes.filter((n) => n.kind !== "person").sort((a, b) => (degree[b.id] ?? 0) - (degree[a.id] ?? 0)).slice(0, 8).map((n) => n.label),
    unconnected: g.nodes.filter((n) => !degree[n.id]).map((n) => n.label).slice(0, 20),
  };
}

/** What is one step away from the things a search returned. */
export async function related(db: Db, answer: string) {
  const g = await loadGraph(db);
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const lines: string[] = [];
  for (const [, ref] of answer.matchAll(/^### (.+)$/gm)) {
    const [root, a, b] = ref.split("/");
    const id = root === "projects" ? `project:${norm(a)}` : root === "memory" ? `memory:${a}` : a === "experience" || a === "education" ? `${a}:${b}` : "";
    const near = touching(g, id).map((e) => byId.get(other(e, id))!).filter((n) => n.kind !== "person");
    if (near.length) lines.push(`- ${byId.get(id)!.label}: ${near.slice(0, 10).map((n) => n.label).join(", ")}`);
  }
  return lines.length ? `${answer}\n\n## connected\n${lines.join("\n")}` : answer;
}
