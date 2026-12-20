// Keyword search with a small thesaurus. Every key under me/ is indexed, so nothing stored is invisible.
// shortcut: no meaning-based search yet; add pgvector when real questions miss.

export type Item = { id: string; title: string; text: string; boost?: number };

const STOP = new Set("a an the of and or for with in on to is are was what which who how do does did i my me have has had about any tell show list give that this from by at it be can you your he she they his her their".split(" "));

const THESAURUS: Record<string, string[]> = {
  backend: ["server", "api", "node", "fastapi", "postgres", "neon", "drizzle", "database"],
  frontend: ["ui", "react", "next", "tailwind", "shadcn", "css", "design"],
  ai: ["llm", "gemini", "agent", "ml", "model"],
  job: ["experience", "role", "freelance", "intern", "work"],
  work: ["experience", "role", "freelance", "intern"],
  college: ["btech", "degree", "education"],
  study: ["btech", "degree", "school", "college", "education"],
  join: ["notice", "start", "date", "available"],
  salary: ["expected", "ctc", "compensation", "stipend"],
  contact: ["email", "phone", "link", "linkedin", "github"],
  like: ["prefer", "preference", "love", "favourite"],
  relocate: ["relocation", "willing", "location"],
  visa: ["authorization", "authorized"],
};

const stem = (w: string) => {
  for (const suf of ["ing", "ed", "es", "s"]) if (w.length > suf.length + 3 && w.endsWith(suf)) return w.slice(0, -suf.length);
  return w;
};
const words = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}+#]+/gu) ?? []).map(stem);

/** Flattens a JSON value into readable "key: value" text. */
export function render(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(render).filter(Boolean).join("; ");
  if (typeof v === "object")
    return Object.entries(v).map(([k, x]) => (render(x) ? `${k}: ${render(x)}` : "")).filter(Boolean).join(" | ");
  return String(v);
}

export function rank(items: Item[], question: string, limit: number): Item[] {
  const terms = new Map<string, number>();
  for (const w of words(question).filter((w) => !STOP.has(w))) {
    for (const rel of THESAURUS[w] ?? []) if (!terms.has(stem(rel))) terms.set(stem(rel), 0.5);
    terms.set(w, 1);
  }
  const hit = (ws: string[], t: string) => ws.some((w) => w === t || (t.length >= 3 && w.startsWith(t)));
  const indexed = items.map((item) => ({ item, title: words(item.title), body: words(item.text) }));
  const idf = new Map(
    [...terms.keys()].map((t) => [t, Math.log(1 + indexed.length / (1 + indexed.filter((d) => hit(d.title, t) || hit(d.body, t)).length))]),
  );
  return indexed
    .map(({ item, title, body }) => {
      let score = 0;
      for (const [t, weight] of terms) score += weight * idf.get(t)! * (hit(title, t) ? 3 : hit(body, t) ? 1 : 0);
      return { item, score: score * (item.boost ?? 1) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.item);
}
