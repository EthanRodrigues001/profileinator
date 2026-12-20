// Company applications, the interview that fills the brain, and the health check.
// The server gathers material and remembers results; the agent does the writing.
import { read, record, refuseSecrets, write } from "./brain.ts";
import type { Db } from "./db.ts";
import { matchJob } from "./more.ts";
import { rank, render, type Item } from "./search.ts";

type Json = any;
export const STATUSES = ["draft", "applied", "assessment", "interview", "offer", "rejected", "withdrawn"] as const;

const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
const active = (db: Db) => db.query("select id, text, topic, status from memory where status in ('unconfirmed', 'confirmed') order by id desc");

/** A company without a role means its only application; with several, the role decides. */
function findKey(all: Json, company: string, role?: string): string {
  const base = slug(company);
  if (!base) throw new Error("company needs a name");
  if (role) return `${base}--${slug(role)}`;
  const same = Object.keys(all).filter((k) => k === base || k.startsWith(`${base}--`));
  if (same.length > 1) throw new Error(`several applications for ${company}: pass role (${same.map((k) => all[k].role).join(", ")})`);
  return same[0] ?? base;
}

export type Application = {
  company: string; role?: string; url?: string; job_description?: string; status?: (typeof STATUSES)[number];
  notes?: string; answers?: { question: string; answer: string }[];
};

export async function saveApplication(db: Db, a: Application) {
  refuseSecrets(a);
  return db.tx(async (q) => {
    const all = await read(q, "applications");
    const key = findKey(all, a.company, a.role);
    const old = all[key];
    const today = new Date().toISOString().slice(0, 10);
    const answers: Json[] = [...(old?.answers ?? [])];
    for (const n of a.answers ?? []) {
      const i = answers.findIndex((x) => slug(x.question) === slug(n.question));
      if (i < 0) answers.push(n);
      else answers[i] = n;
    }
    const status = a.status ?? old?.status ?? "draft";
    const given = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined));
    all[key] = { ...old, ...given, status, answers, created: old?.created ?? today, updated: today };
    if (status === "applied" && !all[key].applied_on) all[key].applied_on = today;
    await record(q, "save application", `applications/${key}`, old ?? null);
    await write(q, "applications", all);
    return `saved ${a.company}${all[key].role ? ` (${all[key].role})` : ""}: ${status}, ${answers.length} answers`;
  });
}

export async function applications(db: Db, f: { company?: string; status?: string }) {
  const rows = Object.values<Json>(await read(db.query, "applications"))
    .filter((a) => (!f.company || slug(a.company).includes(slug(f.company))) && (!f.status || a.status === f.status))
    .sort((x, y) => y.updated.localeCompare(x.updated));
  if (!rows.length) return "no applications match";
  // one company asked for: show everything that was said to them
  if (f.company) return rows.map((a) => JSON.stringify(a, null, 2)).join("\n\n");
  return rows.map((a) => `- ${a.company}${a.role ? `, ${a.role}` : ""}: ${a.status} (updated ${a.updated}, ${a.answers.length} answers)`).join("\n");
}

export async function prepareApplication(db: Db, a: { company: string; job_description: string; role?: string; questions?: string[] }) {
  const me = await read(db.query, "me");
  const projects = await read(db.query, "projects");
  const past = Object.values<Json>(await read(db.query, "applications"));
  const about = `${a.job_description} ${(a.questions ?? []).join(" ")}`;

  const items = (list: [string, string][]): Item[] => list.map(([title, text], i) => ({ id: String(i), title, text }));
  const top = (list: Item[], query: string, n: number) => rank(list, query, n).map((x) => `- ${x.text}`).join("\n");

  const work = items(Object.entries<Json>(projects).filter(([, p]) => !p.fork && p.visibility !== "Keep off profiles" && (p.pinned || p.bullets?.length))
    .map(([n, p]) => [n, `${n}: ${render({ tagline: p.tagline, summary: p.summary, stack: p.stack, bullets: p.bullets, site: p.live_url || p.homepage })}`]));
  const stories = items((await active(db)).map((m: Json) => [m.topic, `${m.status === "unconfirmed" ? "(unconfirmed) " : ""}${String(m.text).slice(0, 600)}`]));
  const said = items(past.flatMap((p) => (p.answers ?? []).map((x: Json) => [x.question, `to ${p.company}, "${x.question}": ${x.answer}`] as [string, string])));
  const before = past.filter((p) => slug(p.company) === slug(a.company));
  const section = (title: string, body: string) => (body ? `## ${title}\n${body}` : "");
  const match = await matchJob(db, a.job_description);

  return [
    `# Material for ${a.company}${a.role ? `, ${a.role}` : ""}`,
    section("Fit", `backed: ${match.backed.join(", ") || "none"}\nnot backed, never claim: ${match.gaps.join(", ") || "none"}\navoid: ${match.avoid.join(", ") || "none"}`),
    section("Experience", (me.experience ?? []).map((e: Json) => `- ${render(e)}`).join("\n")),
    section("Most relevant projects", top(work, about, 5) || work.slice(0, 4).map((x) => `- ${x.text}`).join("\n")),
    section("Stories, motivations and preferences", top(stories, `${about} why proud built hardest learned goal enjoy company team`, 10)),
    section("Already applied to this company", before.map((p) => `- ${p.role ?? "role not given"}: ${p.status}, updated ${p.updated}`).join("\n")),
    section("What was said before to similar questions", top(said, about, 5)),
    section("Positioning", render(me.positioning)),
    section("How to write", [
      "Research the company first, and use one specific, true thing about it in each answer that asks why.",
      "Use only the material above. If an answer needs a story or motive that is missing, ask the user, then save it with remember.",
      "Do not reuse a past answer word for word. Plain words, first person, no flattery, no project counts.",
      "After the user approves, save with save_application, including the job description and answers.",
    ].map((s) => `- ${s}`).join("\n")),
  ].filter(Boolean).join("\n\n");
}

// ---------- interview ----------
const QUESTIONS: [string, string][] = [
  ["proudest-project", "Which project are you proudest of, why did you build it, and what was the hardest part?"],
  ["hardest-bug", "Describe the hardest bug or technical problem you solved, and how."],
  ["why-ai", "What pulled you into AI and agents?"],
  ["next-role", "What do you want to work on next, and what kind of team suits you?"],
  ["failure", "Tell me about something that failed and what you changed afterwards."],
  ["disagreement", "When did you disagree with someone on a project, and how did it end?"],
  ["ownership", "When did you take something on that nobody asked you to?"],
  ["deadline", "When did you have to ship under a tight deadline? What did you cut?"],
  ["teaching", "When did you help or mentor someone, or lead a group?"],
  ["users", "Has anything you built been used by real people? What did they say?"],
  ["feedback", "What criticism have you received that was right?"],
  ["learning", "How do you pick up something new? Give a recent example."],
  ["strengths", "What do people rely on you for?"],
  ["weakness", "What are you still bad at, and what are you doing about it?"],
  ["work-style", "How do you like to work: hours, communication, planning, tools?"],
  ["companies", "Which companies or industries excite you, and which would you refuse?"],
  ["three-years", "Where do you want to be in three years?"],
  ["outside-work", "What do you do when you are not working?"],
  ["opinion", "What is an opinion about software that you would defend?"],
  ["writing", "How should AI agents write for you? What wording do you hate?"],
];

export async function nextQuestions(db: Db, n = 3) {
  const done = new Set((await active(db)).map((m: Json) => m.topic));
  const me = await read(db.query, "me");
  const forms = Object.entries<Json>(me.answers ?? {}).filter(([, v]) => v === null).map(([k]) => `- ${k} (save with set_answer)`);
  const open = QUESTIONS.filter(([id]) => !done.has(id));
  return [
    `${QUESTIONS.length - open.length} of ${QUESTIONS.length} interview topics covered.`,
    ...open.slice(0, n).map(([id, q]) => `- ${q} (save the answer with remember, topic "${id}", in the user's own words)`),
    ...forms.slice(0, n),
    "Ask one at a time. Follow up once if the answer is vague.",
  ].join("\n");
}

// ---------- health check ----------
export async function review(db: Db) {
  const me = await read(db.query, "me");
  const projects = await read(db.query, "projects");
  const all = Object.values<Json>(await read(db.query, "applications"));
  const month = new Date().toISOString().slice(0, 7);
  const out: string[] = [];
  const add = (title: string, list: string[]) => list.length && out.push(`## ${title}\n${list.map((x) => `- ${x}`).join("\n")}`);

  add("Memories waiting for approval", (await active(db)).filter((m: Json) => m.status === "unconfirmed").slice(0, 20).map((m: Json) => `${m.id}: ${m.text.slice(0, 200)}`));
  add("Roles marked as current: still true?", (me.experience ?? []).filter((e: Json) => e.end === "Present").map((e: Json) => `${e.role} at ${e.org}`));
  add("Roles with no highlights", (me.experience ?? []).filter((e: Json) => !e.highlights?.length).map((e: Json) => `${e.role} at ${e.org}`));
  add("Education that should have ended", (me.education ?? []).filter((e: Json) => e.status === "Ongoing" && e.end < month).map((e: Json) => `${e.degree}, ${e.end}`));
  add("Unanswered form questions", Object.entries<Json>(me.answers ?? {}).filter(([, v]) => v === null).map(([k]) => k));
  add("Pinned projects missing a tagline or bullets", Object.entries<Json>(projects).filter(([, p]) => p.pinned && (!p.tagline || !p.bullets?.length)).map(([n]) => n));
  const stale = new Date(Date.now() - 14 * 86400_000).toISOString().slice(0, 10);
  add("No news for two weeks: follow up?", all.filter((a) => a.status === "applied" && a.updated < stale).map((a) => `${a.company} ${a.role ?? ""}`));
  return out.join("\n\n") || "nothing needs attention";
}
