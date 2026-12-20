// The knowledge graph, derived from the stored data on every request so it cannot drift.
type Json = any;
export type Node = { id: string; kind: string; label: string; info: string[] };
export type Edge = { a: string; b: string; rel: string };

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9+#]/g, "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v : []);

export function buildGraph(me: Json, projects: Json, memories: Json[] = [], applications: Json = {}) {
  const nodes = new Map<string, Node>();
  const edges = new Map<string, Edge>();
  const add = (kind: string, key: string, label: unknown, ...info: unknown[]) => {
    const id = `${kind}:${key}`;
    if (!nodes.has(id)) nodes.set(id, { id, kind, label: String(label), info: [] });
    const n = nodes.get(id)!;
    for (const i of info.flat()) if (i && !n.info.includes(String(i))) n.info.push(String(i));
    return id;
  };
  const link = (a: string, b: string, rel: string) => {
    if (a !== b && !edges.has(`${a}|${b}`)) edges.set(`${a}|${b}`, { a, b, rel });
  };
  const tech = (name: unknown, ...info: unknown[]) => (norm(name) ? add("tech", norm(name), name, ...info) : "");
  const org = (name: unknown) => (norm(name) ? add("org", norm(name), name) : "");
  const uses = (from: string, names: unknown, rel: string) => {
    for (const t of list(names)) {
      const id = tech(typeof t === "string" ? t : t?.name);
      if (id) link(from, id, rel);
    }
  };

  const who = me.identity ?? {};
  const root = add("person", "me", who.name || "Me", who.headline, who.location, who.summary);
  if (me.target || me.positioning?.direction) link(root, add("goal", "target", "Target role", me.positioning?.direction || me.target), "targets");

  list(me.links).forEach((l, i) => link(root, add("link", norm(l.id) || i + "", l.label || l.id, l.url, l.note), "link"));
  list(me.experience).forEach((e, i) => {
    const r = add("experience", `${i}`, `${e.role} @ ${e.org}`, [e.type, e.mode].filter(Boolean).join(", "), [e.start, e.end].filter(Boolean).join(" to "), list(e.highlights), e.note);
    link(root, r, "held");
    if (org(e.org)) link(r, org(e.org), "at");
    uses(r, e.stack, "used");
    uses(r, e.learned, "learned");
  });
  list(me.education).forEach((e, i) => {
    const ed = add("education", `${i}`, [e.degree, e.field].filter(Boolean).join(" ") || e.school, e.school, [e.start, e.end].filter(Boolean).join(" to "), e.status, list(e.highlights));
    link(root, ed, "studied");
    if (org(e.school)) link(ed, org(e.school), "at");
    uses(ed, e.courses, "covered");
    list(e.activities).forEach((a, j) => {
      const role = add("experience", `edu${i}-${j}`, `${a.role} @ ${a.org}`, a.note);
      link(ed, role, "had role");
      if (org(a.org)) link(role, org(a.org), "at");
    });
  });
  list(me.achievements).forEach((a, i) => link(root, add("achievement", `${i}`, a.title ?? a, a.kind, a.date, a.note), "earned"));

  for (const [name, p] of Object.entries<Json>(projects)) {
    const id = add("project", norm(name), name, p.tagline || p.desc, p.summary, list(p.bullets), p.status, p.live_url || p.homepage, p.url ?? "local only, not on GitHub",
      p.pinned && "pinned (on resume)", p.fork && "fork");
    uses(id, p.stack, "uses");
    uses(id, p.detected, "uses");
    if (p.primary && tech(p.primary)) link(id, tech(p.primary), "written in");
    const area = p.category || (p.fork ? "Forks" : p.private ? "Private repos" : "Other repos");
    link(id, add("area", `p-${norm(area)}`, area), "in");
  }

  for (const t of list(me.stack)) {
    const id = tech(t.name, t.tier && `tier: ${t.tier}`, t.last_used && `last used ${t.last_used}`, t.note);
    if (!id) continue;
    if (t.category) link(id, add("area", norm(t.category), t.category), "in area");
    for (const r of list(t.recent)) {
      const project = `project:${norm(String(r).split("(")[0])}`;
      if (nodes.has(project)) link(project, id, "uses");
    }
  }
  for (const level of ["strong", "working", "no_evidence"]) for (const s of list(me.skills?.[level])) tech(s, `claim: ${level.replace("_", " ")}`);

  // an organisation that is also a project (the role and the repo)
  for (const n of [...nodes.values()]) if (n.kind === "org" && nodes.has(`project:${norm(n.label)}`)) link(n.id, `project:${norm(n.label)}`, "same as");

  list(me.claim_gaps).forEach((c, i) => {
    const n = add("claim", `${i}`, `Claim: ${c.name}`, c.where && `listed on ${c.where}`, c.evidence, c.action);
    link(root, n, "do not claim");
    if (nodes.has(`tech:${norm(c.name)}`)) link(n, `tech:${norm(c.name)}`, "about");
  });
  for (const [k, v] of Object.entries<Json>(me.answers ?? {}))
    link(root, add("answer", norm(k), k.replaceAll("_", " "), v == null ? "unanswered" : typeof v === "string" ? v : JSON.stringify(v)), "answers");

  // free text links to whatever it names
  const named = [...nodes.values()].filter((n) => ["tech", "project", "org"].includes(n.kind) && n.label.length >= 4)
    .map((n) => ({ id: n.id, re: new RegExp(`(^|[^a-z0-9])${n.label.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`) }));
  const mention = (from: string, text: string) => {
    for (const n of named) if (n.re.test(text.toLowerCase())) link(from, n.id, "mentions");
  };
  list(me.positioning?.avoid).forEach((a, i) => {
    const n = add("avoid", `${i}`, a, "avoid claiming or doing this");
    link(root, n, "avoids");
    mention(n, String(a));
  });
  for (const m of memories) {
    const label = m.text.length > 60 ? `${m.text.slice(0, 59)}…` : m.text;
    const n = add("memory", `${m.id}`, label, m.text, m.topic, m.status);
    link(root, n, "remembers");
    mention(n, m.text);
  }
  for (const [slug, a] of Object.entries<Json>(applications)) {
    const n = add("application", slug, `${a.role} @ ${a.company}`, a.status, a.updated, a.notes);
    link(root, n, "applied");
    if (org(a.company)) link(n, org(a.company), "at");
  }

  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}
