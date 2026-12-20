import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import * as apply from "../../../lib/apply.ts";
import * as brain from "../../../lib/brain.ts";
import * as extra from "../../../lib/extra.ts";
import * as files from "../../../lib/files.ts";
import * as github from "../../../lib/github.ts";
import { db } from "../../../lib/db.ts";
import * as more from "../../../lib/more.ts";
import { hasAccess } from "../../../lib/oauth.ts";
import { usage } from "../../../lib/usage.ts";
import * as walk from "../../../lib/walk.ts";

const INSTRUCTIONS =
  "This is the user's brain: facts and memories about them. Call brief first. Use ask for any question about the user and never guess: if it is not stored, ask them. " +
  "When you learn something lasting about the user (a preference, opinion, story, goal, change of job), save it with remember. " +
  "Call confirm only after the user approves. Use set/append/del only for facts the user stated. For a job application call prepare_application first, and save_application after the user approves. For a tailored resume, write it from export_resume and match_job using only stored facts, then save_tailored_resume once approved. Never quote a project or repository count. When a write lists notes that may be out of date, check them and offer the user the correction.";

const path = z.string().describe("Path such as me/identity/location or projects/<name>/tagline");
const id = z.number().int().positive().describe("Memory id");

// the order list_tools shows them in
const GROUPS: Record<string, string[]> = {"Start here":["brief","ask","list_tools","onboarding","next_questions","review"],"Notes (memories)":["remember","confirm","forget","memories"],"Read facts":["get","search","autofill","export"],"Change facts":["set","append","del","undo","history","log","set_identity","set_answer","set_positioning","add_link","add_experience","add_education","add_achievement","add_tech","add_skill","add_claim_gap"],"Projects and GitHub":["repos","add_project","update_project","pin","repo_context","sync","commits","commits_all","feed","commit_detail","project_extras","github_status","github_connect"],"Jobs and resume":["match_job","prepare_application","save_application","applications","export_resume","save_tailored_resume"],"Graph":["graph_explain","graph_neighbors","graph_path","graph_stats"],"Files and links":["files","add_file","file_update","delete_file","set_avatar","capture_screenshot","storage","check_links","links","link_history"],"System":["usage","integrations","backup_now"]};

const handler = createMcpHandler(
  (server) => {
    const catalog = new Map<string, string>();
    const tool = <S extends z.ZodRawShape>(name: string, description: string, shape: S, run: (a: z.infer<z.ZodObject<S>>) => Promise<unknown>, readOnly = false) =>
    {
      const args = Object.entries(shape).map(([key, type]) => ((type as z.ZodType).safeParse(undefined).success ? `${key}?` : key));
      catalog.set(name, `- ${name}(${args.join(", ")}): ${description}`);
      server.registerTool(
        name,
        { description, inputSchema: z.object(shape), annotations: { readOnlyHint: readOnly, destructiveHint: ["del", "forget", "delete_file"].includes(name), openWorldHint: false } },
        async (args: any) => {
          try {
            const out = await run(args);
            return { content: [{ type: "text" as const, text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }] };
          } catch (e) {
            return { isError: true, content: [{ type: "text" as const, text: (e as Error).message }] };
          }
        },
      );
    };

    tool("list_tools", "This list: every tool, grouped, with its arguments (? means optional).", {}, async () => {
      const grouped = new Set(Object.values(GROUPS).flat());
      // a tool added without a group still shows up
      const all = { ...GROUPS, Other: [...catalog.keys()].filter((n) => !grouped.has(n)) };
      return Object.entries(all).filter(([, names]) => names.length).map(([group, names]) => `## ${group}\n${names.map((n) => catalog.get(n)).join("\n")}`).join("\n\n");
    }, true);
    tool("brief", "Overview of the user: identity, application answers, experience, education, skills, links, pinned projects and notes. Call first in every conversation; full=true adds every project and the whole stack.", { full: z.boolean().optional().describe("true adds every project and the whole stack") }, (a) => brain.brief(db(), a.full), true);
    tool("ask", "Answer any question about the user. Searches facts, projects and notes by keyword and meaning. depth=1 also lists what the matches connect to. If nothing matches, ask the user; never guess.",
      { q: z.string().min(2), limit: z.number().int().min(1).max(30).optional(), depth: z.number().int().min(0).max(1).optional().describe("1 also lists what the matches connect to") },
      async (a) => { const out = await brain.ask(db(), a.q, a.limit); return a.depth ? walk.related(db(), out) : out; }, true);
    tool("get", "Exact stored value at a path, such as me/identity, me/experience/0 or projects/<name>. Use before changing a value.", { path }, (a) => brain.get(db(), a.path), true);
    tool("graph_explain", "Everything about one thing (skill, project, role, company, note) and what it connects to.", { node: z.string().min(1) }, (a) => walk.explain(db(), a.node), true);
    tool("graph_neighbors", "What surrounds a thing, up to 3 steps away. rel filters by connection, such as used, uses, at or learned.",
      { node: z.string().min(1), depth: z.number().int().min(1).max(3).optional(), rel: z.string().optional() }, (a) => walk.neighbors(db(), a.node, a.depth, a.rel), true);
    tool("graph_path", "How two things connect, such as a technology and a company.", { from: z.string().min(1), to: z.string().min(1) }, (a) => walk.path(db(), a.from, a.to), true);
    tool("graph_stats", "Size of the graph, the most connected things and anything unconnected.", {}, () => walk.stats(db()), true);
    tool("usage", "What agents have read most.", { limit: z.number().int().min(1).max(100).optional() }, (a) => usage(db(), a.limit), true);
    tool("autofill", "Ready values for job application forms (name, email, links, notice period, salary) plus the questions still unanswered.", {}, () => brain.autofill(db()), true);
    tool("memories", "List notes, newest first. status=unconfirmed shows what agents saved and the user has not approved.",
      { status: z.enum(["unconfirmed", "confirmed", "superseded", "forgotten"]).optional(), topic: z.string().optional() }, (a) => brain.memories(db(), a), true);
    tool("history", "Recent changes that undo can reverse. Check it before undo.", { limit: z.number().int().min(1).max(100).optional() }, (a) => brain.history(db(), a.limit), true);

    tool("remember", "Save one lasting thing about the user: a preference, opinion, story, goal or way of working. Saved as unconfirmed. To update an older note pass replaces=id. The reply lists similar notes so you do not duplicate them.",
      { text: z.string().min(3), topic: z.string().optional().describe("Short label, e.g. preferences, work, life, goals"), replaces: id.optional().describe("Id of an older memory this one makes outdated") },
      (a) => brain.remember(db(), a.text, a.topic, a.replaces));
    tool("confirm", "Approve a note, which retires the note it replaces (kept in history). Only after the user says it is correct.", { id }, (a) => brain.confirm(db(), a.id));
    tool("forget", "Hide a note from all answers. It is not erased; undo brings it back.", { id }, (a) => brain.forget(db(), a.id));
    tool("set", "Create or overwrite one fact at a path. Takes effect at once, so only use what the user stated. The reply lists notes that may now be out of date.", { path, value: z.json() }, (a) => brain.set(db(), a.path, a.value));
    tool("append", "Add one item to a list, such as me/experience or me/achievements.", { path, value: z.json() }, (a) => brain.append(db(), a.path, a.value));
    tool("del", "Delete the value at a path. Ask the user first. undo restores it.", { path }, (a) => brain.del(db(), a.path));
    tool("undo", "Reverse the latest changes, newest first (n of them, default 1). Does not cover GitHub sync or files.", { n: z.number().int().min(1).max(50).optional() }, (a) => brain.undo(db(), a.n));
    const str = z.string().min(1);
    const opt = z.string().optional();
    const list = z.array(z.string()).optional();
    const date = z.string().regex(/^(Present|\d{4}(-\d{2})?)$/, "use YYYY-MM, YYYY or Present");
    const texts = z.array(z.object({ label: str, text: str })).optional();

    tool("set_identity", "Change name, contact details, headline or summary. Only the fields you pass change.",
      { name: opt, legal_name: opt, pronouns: opt, location: opt, email: z.email().optional(), phone: opt, headline: opt, summary: opt },
      (a) => more.merge(db(), "me/identity", a));
    tool("set_answer", "Store the answer to any question, standard (notice_period) or custom. The same question replaces its answer; null marks it unanswered.",
      { question: z.string().min(3).max(200), value: z.string().nullable() }, (a) => {
        const key = a.question.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
        if (!key) throw new Error("the question needs some words");
        return brain.set(db(), "me/answers/" + key, a.value);
      });
    tool("set_positioning", "Target role, headline and summary variants, things never to lead with and the honest skill order.",
      { direction: opt, headlines: texts, summaries: texts, avoid: list, skill_order: list }, (a) => more.merge(db(), "me/positioning", a));
    tool("add_link", "Add or update a profile link (github, linkedin, portfolio). resume=true puts it on the resume.",
      { id: str, label: str, url: z.url({ protocol: /^(https?|mailto)$/ }), resume: z.boolean().optional(), note: opt }, (a) => more.addLink(db(), a));
    tool("add_experience", "Add a job, internship, freelance or open source role. Dates are YYYY-MM, YYYY or Present.",
      { role: str, org: str, type: z.enum(["Full-time", "Part-time", "Internship", "Freelance", "Contract", "Volunteer", "Open source"]), start: date, end: date,
        mode: z.enum(["On-site", "Remote", "Hybrid"]).optional(), location: opt, highlights: list, stack: list, learned: list, note: opt },
      (a) => more.addEntry(db(), "experience", ["role", "org", "start"], a));
    tool("add_education", "Add a degree, diploma, school stage or certification, with clubs or roles held there.",
      { level: z.enum(["Degree", "Diploma", "Higher secondary", "Secondary", "Certification"]), degree: str, school: str, end: date, start: date.optional(), field: opt, grade: opt, courses: list, highlights: list, activities: z.array(z.object({ role: str, org: opt, note: opt })).optional() },
      (a) => more.addEntry(db(), "education", ["degree", "school", "end"], a));
    tool("add_achievement", "Add a hackathon, competition, course, certification, award or event.",
      { title: str, kind: z.enum(["Hackathon", "Competition", "Course", "Certification", "Award", "Event"]), date, note: opt, link: opt },
      (a) => more.addEntry(db(), "achievements", ["title", "date"], a));
    tool("add_tech", "Add one technology to the stack by hand. sync keeps repo-backed ones current.",
      { name: str, category: str, tier: z.enum(["Core", "Regular", "Working", "Tried", "Past"]), projects: z.number().int().min(0).optional(), first_seen: opt, last_used: opt, recent: list, note: opt },
      (a) => more.addEntry(db(), "stack", ["name", "category"], a));
    tool("add_skill", "Add a skill the user confirmed, as strong, working or no_evidence.",
      { group: z.enum(["strong", "working", "no_evidence"]), name: str }, (a) => more.addSkill(db(), a.group, a.name));
    tool("add_claim_gap", "Record a skill that must not be claimed because nothing backs it.",
      { name: str, where: str, evidence: str, action: opt }, (a) => more.addEntry(db(), "claim_gaps", ["name"], a));

    const about = { tagline: opt, summary: opt, category: opt, status: opt, when: opt, live_url: opt, homepage: opt, note: opt, stack: list, bullets: list, repo: opt, local_path: opt, license: opt,
      visibility: z.enum(["Public", "Keep off profiles"]).optional(), cover: opt, pinned: z.boolean().optional(), impact: z.array(z.object({ label: str, value: str, note: opt })).optional() };
    tool("add_project", "Add a project, including one that is not on GitHub.", { name: str, ...about, summary: str },
      ({ name, ...f }) => more.project(db(), name, f, true));
    tool("update_project", "Change a project's tagline, summary, resume bullets, stack, links, impact numbers or visibility.", { name: str, ...about },
      ({ name, ...f }) => more.project(db(), name, f, false));
    tool("pin", "Pin or unpin a project. Pinned projects appear on the resume and to others.", { name: str, on: z.boolean() },
      (a) => more.project(db(), a.name, { pinned: a.on }, false));
    tool("repos", "Browse projects, pinned first, filtered by text or language. Never report how many there are.",
      { q: opt, lang: opt, pinned: z.boolean().optional(), limit: z.number().int().min(1).max(50).optional() }, (a) => more.repos(db(), a), true);
    tool("search", "Find an exact word or phrase in stored facts and get the paths to read or edit.", { q: str }, (a) => more.search(db(), a.q), true);
    tool("export_resume", "Markdown resume built from stored facts and pinned projects.", {}, () => more.exportResume(db()), true);
    tool("match_job", "Compare a job description with the profile: technologies backed, missing and to avoid.",
      { text: z.string().min(20) }, (a) => more.matchJob(db(), a.text), true);
    tool("check_links", "Check that profile and pinned project links work; pass url to check one.", { url: opt },
      (a) => more.checkLinks(db(), a.url), true);

    tool("prepare_application", "Call before writing anything for a job: fit, relevant experience, projects, stories, past answers and writing rules for that company.",
      { company: str, job_description: z.string().min(20), role: opt, questions: list }, (a) => apply.prepareApplication(db(), a), true);
    tool("save_application", "Save or update an application: status, job description, notes and the answers the user approved.",
      { company: str, role: opt, url: opt, job_description: opt, status: z.enum(apply.STATUSES).optional(), notes: opt,
        answers: z.array(z.object({ question: str, answer: str })).optional() }, (a) => apply.saveApplication(db(), a));
    tool("applications", "List applications with their status; pass company to see what was sent.",
      { company: opt, status: z.enum(apply.STATUSES).optional() }, (a) => apply.applications(db(), a), true);
    tool("next_questions", "The next interview questions whose answers are missing. Use when the user says 'interview me', one question at a time.",
      { n: z.number().int().min(1).max(10).optional() }, (a) => apply.nextQuestions(db(), a.n), true);
    tool("review", "Health check: notes waiting for approval, stale or missing facts and applications to follow up.", {}, () => apply.review(db()), true);

    tool("sync", "Refresh projects and the skills list from GitHub. Also runs every night. Never changes what the user wrote.", {}, () => github.sync(db()));
    tool("repo_context", "A project's README, languages and current tagline. Read before writing about it.", { name: str }, (a) => github.repoContext(db(), a.name), true);
    tool("commits", "Recent commits of one project.", { name: str, limit: z.number().int().min(1).max(50).optional() }, (a) => github.commits(db(), a.name, a.limit), true);
    tool("files", "Stored resumes, screenshots and other files, each with a private link that works for one hour.",
      { kind: z.enum(files.KINDS).optional(), ref: opt.describe("only files linked to this project or role") }, (a) => files.listFiles(db(), files.store(), a.kind, a.ref), true);
    tool("add_file", "Store a file from an https link. A new resume becomes the current one.",
      { url: z.url({ protocol: /^https$/ }), name: str, kind: z.enum(files.KINDS), label: opt }, (a) => files.addFromUrl(db(), files.store(), a));
    tool("capture_screenshot", "Picture of a project's live site, stored and linked to it. Only the site address goes to a public screenshot service.",
      { name: str, url: z.url({ protocol: /^https$/ }).optional() }, (a) => files.captureScreenshot(db(), files.store(), a.name, a.url));
    tool("save_tailored_resume", "Store the resume written for one job, after the user approves it. The main resume is not replaced.",
      { company: str, role: str, markdown: str }, (a) => files.addFile(db(), files.store(), {
        name: `resume-${a.company}-${a.role}.md`.toLowerCase().replace(/[^a-z0-9.]+/g, "-"), bytes: new TextEncoder().encode(a.markdown),
        type: "text/markdown", kind: "resume", label: `tailored for ${a.company}, ${a.role}`, tailored: true }));
    tool("delete_file", "Permanently delete a file. Cannot be undone: ask the user first.", { id: str }, (a) => files.deleteFile(db(), files.store(), a.id));
    const link = z.object({ type: z.enum(["project", "experience", "education", "achievement"]), ref: str }).optional();
    tool("file_update", "Rename a file, change its label, note or kind, mark a resume current, or link it to a project or role.",
      { id: str, name: opt, note: opt, label: opt, kind: z.enum(files.KINDS).optional(), current: z.boolean().optional(), link, unlink: link }, (a) => extra.updateFile(db(), a));
    tool("set_avatar", "Use a stored image as the profile picture.", { id: str }, (a) => extra.setAvatar(db(), a.id));
    tool("storage", "Space used by files, by kind, and identical duplicates.", {}, () => extra.storage(db(), files.store()), true);
    tool("links", "Last result of every link check.", {}, () => extra.links(db()), true);
    tool("link_history", "The last 10 checks of one link.", { url: str }, (a) => extra.linkHistory(db(), a.url), true);
    tool("log", "What was added and changed, newest first, with old and new values, plus new notes and the old desktop activity.", { limit: z.number().int().min(1).max(100).optional() }, (a) => extra.log(db(), a.limit), true);
    tool("onboarding", "Setup checklist: what is filled in, what is missing and which tool stores each answer. Use for a new or incomplete profile.", {}, () => extra.onboarding(db()), true);
    tool("integrations", "Which outside services are connected.", {}, async () => extra.integrations(), true);
    tool("export", "Everything rendered as a markdown resume, the full brief, or JSON of the profile and pinned projects.", { what: z.enum(["resume", "json", "brief"]).optional() }, async (a) => {
      if (a.what === "brief") return brain.brief(db(), true);
      if (a.what !== "json") return more.exportResume(db());
      const q = db().query;
      return { me: await brain.read(q, "me"), projects: Object.fromEntries(Object.entries<any>(await brain.read(q, "projects")).filter(([, p]) => p.pinned)) };
    }, true);
    tool("commits_all", "Refresh recent commits across projects so feed has data.", { limit: z.number().int().min(1).max(50).optional() }, (a) => github.commitsAll(db(), a.limit));
    tool("feed", "Recent commits across all projects, newest first.", { limit: z.number().int().min(1).max(150).optional() }, (a) => github.feed(db(), a.limit), true);
    tool("commit_detail", "Files changed in one commit, with lines added and removed.", { name: str, sha: str }, (a) => github.commitDetail(db(), a.name, a.sha), true);
    tool("project_extras", "A project's latest release, CI runs and open issues and pull requests.", { name: str }, (a) => github.projectExtras(db(), a.name));
    tool("github_status", "Whether GitHub is connected and as whom.", {}, () => github.status(db()), true);
    tool("github_connect", "Fill blank identity fields and the GitHub link from the account, then sync.", {}, () => github.connect(db()));
    tool("backup_now", "Save a private copy of the whole brain now. It also happens every night.", {}, () => files.backup(db(), files.store()));
  },
  { serverInfo: { name: "profileinator", version: "0.1.0" }, instructions: INSTRUCTIONS },
);

function guarded(req: Request) {
  // no token configured means closed, never open
  return hasAccess(req) ? handler(req) : new Response("unauthorized", {
    status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${new URL(req.url).origin}/.well-known/oauth-protected-resource/api/mcp"` },
  });
}

export { guarded as GET, guarded as POST };
