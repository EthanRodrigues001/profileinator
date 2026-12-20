// GitHub over its REST API. With GITHUB_TOKEN it sees private repos; without it, public ones only.
import { read, write } from "./brain.ts";
import type { Db } from "./db.ts";
import { buildStack, depsIn, isManifest, techFor } from "./stack.ts";

type Json = any;
const safe = (s: string) => /^[A-Za-z0-9_.-]+$/.test(s) && !["__proto__", "constructor", "prototype", ".", ".."].includes(s);

async function gh(path: string, accept = "application/vnd.github+json"): Promise<Response> {
  const token = process.env.GITHUB_TOKEN;
  const r = await fetch(`https://api.github.com${path}`, {
    headers: { accept, "user-agent": "profileinator-web", ...(token && { authorization: `Bearer ${token}` }) },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`GitHub ${r.status} for ${path.split("?")[0]}`);
  return r;
}

/** Technologies a repo declares in its dependency files. */
async function detect(full: string, branch: string) {
  const tree: Json = await (await gh(`/repos/${full}/git/trees/${encodeURIComponent(branch)}?recursive=1`)).json();
  const found = new Map<string, Json>();
  for (const path of tree.tree.filter((t: Json) => t.type === "blob" && isManifest(t.path)).map((t: Json) => t.path).slice(0, 8)) {
    const body = await (await gh(`/repos/${full}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, "application/vnd.github.raw+json")).text();
    for (const dep of depsIn(path.split("/").at(-1)!, body)) {
      const t = techFor(dep);
      if (t) found.set(t.name, t);
    }
  }
  return [...found.values()];
}

async function owner(db: Db): Promise<string> {
  const me = await read(db.query, "me");
  const login = (me.links ?? []).find((l: Json) => l.id === "github")?.url?.replace(/\/+$/, "").split("/").pop();
  if (!login || !safe(login)) throw new Error("add a github link first (add_link with id github)");
  return login;
}

/** Refreshes repo facts. Fields you wrote (pinned, tagline, bullets, stack, notes) are never touched. */
export async function sync(db: Db) {
  const token = !!process.env.GITHUB_TOKEN;
  const login = await owner(db);
  const repos: Json[] = [];
  for (let page = 1; page <= 10; page++) {
    const path = token ? `/user/repos?affiliation=owner&per_page=100&page=${page}` : `/users/${login}/repos?per_page=100&page=${page}`;
    const batch = await (await gh(path)).json();
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  const before = await read(db.query, "projects");
  // languages cost one request each, so ask only for repos that changed (and not at all without a token)
  const langs: Record<string, Json> = {};
  const changed = token ? repos.filter((r) => safe(r.name) && (!before[r.name]?.langs || before[r.name].pushed !== r.pushed_at)) : [];
  for (let i = 0; i < changed.length; i += 8)
    await Promise.all(changed.slice(i, i + 8).map(async (r) => {
      langs[r.name] = await (await gh(`/repos/${r.full_name}/languages`)).json();
    }));

  // shortcut: 40 repos per run keeps inside the function time limit; the rest follow on later runs
  const detected: Record<string, Json> = {};
  const unscanned = token ? repos.filter((r) => safe(r.name) && !r.fork && before[r.name]?.scanned !== r.pushed_at).slice(0, 40) : [];
  for (let i = 0; i < unscanned.length; i += 8)
    await Promise.all(unscanned.slice(i, i + 8).map(async (r) => {
      try {
        detected[r.name] = { detected: await detect(r.full_name, r.default_branch), scanned: r.pushed_at };
      } catch (e) {
        // an empty repo has no tree; anything else is retried next run
        if (/GitHub (404|409)/.test((e as Error).message)) detected[r.name] = { scanned: r.pushed_at };
      }
    }));

  return db.tx(async (q) => {
    const all = await read(q, "projects");
    let added = 0;
    for (const r of repos) {
      if (!safe(r.name)) continue;
      if (!Object.hasOwn(all, r.name)) added++;
      all[r.name] = {
        ...all[r.name],
        url: r.html_url, desc: r.description ?? "", homepage: r.homepage ?? "", private: r.private, fork: r.fork, stars: r.stargazers_count,
        pushed: r.pushed_at, created: r.created_at, primary: r.language ?? all[r.name]?.primary ?? null, topics: r.topics, license: r.license?.name ?? null, branch: r.size === 0 ? "" : r.default_branch, forks: r.forks_count, size_kb: r.size,
        ...(langs[r.name] && { langs: langs[r.name] }),
        ...detected[r.name],
      };
    }
    await write(q, "projects", all);
    const me = await read(q, "me");
    me.stack = buildStack(me.stack ?? [], all);
    await write(q, "me", me);
    return `GitHub synced${token ? "" : " (public repos only)"}: ${added} new, skills updated (${Object.keys(detected).length} repos scanned)`;
  });
}

async function known(db: Db, name: string) {
  const p = (await read(db.query, "projects"))[name];
  if (!p?.url || !safe(name)) throw new Error(`${name} is not a synced GitHub project`);
  return { project: p, path: new URL(p.url).pathname };
}

/** Facts for writing a resume entry about one repo. */
export async function repoContext(db: Db, name: string) {
  const { project, path } = await known(db, name);
  const readme = await gh(`/repos${path}/readme`, "application/vnd.github.raw+json").then((r) => r.text()).catch(() => "no README");
  const langs = await gh(`/repos${path}/languages`).then((r) => r.json()).catch(() => ({}));
  return `# ${name}\n${project.desc ?? ""}\nlanguages: ${Object.keys(langs).join(", ")}\ncurrent tagline: ${project.tagline ?? "none"}\n\n## README (start)\n${readme.slice(0, 3500)}`;
}

const cache = (db: Db, found: Record<string, Json[]>) =>
  db.tx(async (q) => write(q, "commits", { ...(await read(q, "commits")), ...found }));
const fetchCommits = async (path: string, limit: number): Promise<Json[]> =>
  (await (await gh(`/repos${path}/commits?per_page=${limit}`)).json()).map((c: Json) => ({ date: c.commit.author?.date ?? "", sha: c.sha.slice(0, 7), message: c.commit.message.split("\n")[0] }));

/** Pull recent commits of every non-fork repo, most recently pushed first, so feed has data. */
export async function commitsAll(db: Db, limit = 20) {
  // shortcut: the 100 most recently pushed, to stay inside the function time limit
  const repos = Object.entries<Json>(await read(db.query, "projects")).filter(([n, p]) => !p.fork && p.url && safe(n))
    .sort(([, a], [, b]) => String(b.pushed).localeCompare(String(a.pushed))).slice(0, 100);
  const found: Record<string, Json[]> = {};
  let failed = 0;
  for (let i = 0; i < repos.length; i += 8)
    await Promise.all(repos.slice(i, i + 8).map(async ([n, p]) => {
      try {
        found[n] = await fetchCommits(new URL(p.url).pathname, Math.min(limit, 50));
      } catch {
        failed++;
      }
    }));
  await cache(db, found);
  return `commits refreshed${failed ? `, ${failed} repos could not be read` : ""}`;
}

export async function feed(db: Db, limit = 50) {
  const rows = Object.entries<Json[]>(await read(db.query, "commits")).flatMap(([repo, list]) => list.map((c) => ({ repo, ...c })));
  return rows.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit).map((c) => `${c.date.slice(0, 10)} ${c.repo} ${c.sha} ${c.message}`).join("\n") || "nothing cached: call commits_all";
}

export async function commitDetail(db: Db, name: string, sha: string) {
  const { path } = await known(db, name);
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error("sha must be 7 to 40 hex characters");
  const c: Json = await (await gh(`/repos${path}/commits/${sha}`)).json();
  return { message: c.commit.message, url: c.html_url, stats: c.stats, files: (c.files ?? []).slice(0, 60).map((f: Json) => ({ name: f.filename, status: f.status, add: f.additions, del: f.deletions })) };
}

/** Latest release, recent CI runs and open issues and pull requests. What the token may not read says so. */
export async function projectExtras(db: Db, name: string) {
  const { project, path } = await known(db, name);
  const get = async (p: string) => (await gh(`/repos${path}${p}`)).json();
  const no = (e: Error) => (/GitHub 404/.test(e.message) ? null : "unavailable with this token");
  const [release, ci, pulls, repo] = await Promise.all([
    get("/releases/latest").then((r) => ({ tag: r.tag_name, date: r.published_at, url: r.html_url }), no),
    get(`/actions/runs?branch=${encodeURIComponent(project.branch ?? "main")}&per_page=7`).then((r) => r.workflow_runs.map((w: Json) => ({ result: w.conclusion ?? w.status, at: w.updated_at })), no),
    get("/pulls?state=open&per_page=100").then((r) => r.length, no),
    get("").then((r) => r.open_issues_count, no),
  ]);
  const extras = { release, ci, open_prs: pulls, open_issues: typeof pulls === "number" && typeof repo === "number" ? repo - pulls : repo };
  await db.tx(async (q) => {
    const all = await read(q, "projects");
    if (all[name]) all[name].extras = { ...extras, fetched: new Date().toISOString().slice(0, 10) };
    await write(q, "projects", all);
  });
  return extras;
}

export async function status(db: Db) {
  if (!process.env.GITHUB_TOKEN) return { token: false, login: await owner(db), note: "public repos only" };
  const u: Json = await (await gh("/user")).json();
  return { token: true, login: u.login, name: u.name, followers: u.followers, public_repos: u.public_repos };
}

/** Fill blank identity fields and the GitHub link from the account, then sync. */
export async function connect(db: Db) {
  if (!process.env.GITHUB_TOKEN) throw new Error("add GITHUB_TOKEN in Vercel first");
  const u: Json = await (await gh("/user")).json();
  await db.tx(async (q) => {
    const me = await read(q, "me");
    me.identity ??= {};
    for (const [k, v] of [["name", u.name ?? u.login], ["location", u.location], ["email", u.email], ["summary", u.bio]]) if (v && !me.identity[k]) me.identity[k] = v;
    me.links ??= [];
    if (!me.links.some((l: Json) => l.id === "github")) me.links.push({ id: "github", label: "GitHub", url: u.html_url, resume: true });
    await write(q, "me", me);
  });
  return sync(db);
}

export async function commits(db: Db, name: string, limit = 15) {
  const { path } = await known(db, name);
  const list = await fetchCommits(path, Math.min(limit, 50));
  await cache(db, { [name]: list });
  return list.map((c) => `${c.date.slice(0, 10)} ${c.sha} ${c.message}`).join("\n") || "no commits";
}
