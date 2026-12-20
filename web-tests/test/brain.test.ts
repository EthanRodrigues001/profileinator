// Runs against an in-process Postgres, with a made-up person.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as apply from "../lib/apply.ts";
import * as brain from "../lib/brain.ts";
import * as extra from "../lib/extra.ts";
import * as github from "../lib/github.ts";
import { buildGraph } from "../lib/graph.ts";
import { createHash } from "node:crypto";
import * as oauth from "../lib/oauth.ts";
import { buildStack, depsIn, isManifest, techFor } from "../lib/stack.ts";
import * as walk from "../lib/walk.ts";
import { usage } from "../lib/usage.ts";
import * as files from "../lib/files.ts";
import { checkQuery, open, seal, signedQuery } from "../lib/seal.ts";
import * as more from "../lib/more.ts";
import { SCHEMA, type Db } from "../lib/db.ts";

async function fresh(): Promise<Db> {
  const pg = new PGlite();
  for (const sql of SCHEMA) await pg.query(sql);
  const query: Db["query"] = async (sql, params) => (await pg.query(sql, params)).rows as any[];
  return {
    query,
    tx: (fn) => pg.transaction((t) => fn(async (sql, params) => (await t.query(sql, params)).rows as any[])) as any,
  };
}

test("facts: set, ask finds unknown sections, undo restores", async () => {
  const d = await fresh();
  await brain.set(d, "me/identity/location", "Testville");
  await brain.set(d, "me/hobbies", ["kite surfing"]);
  assert.match(await brain.ask(d, "what are the hobbies?"), /kite surfing/);
  await brain.set(d, "me/identity/location", "Elsewhere");
  await brain.undo(d);
  assert.equal(await brain.get(d, "me/identity/location"), "Testville");
  await brain.append(d, "me/hobbies", "chess");
  await brain.del(d, "me/hobbies/0");
  assert.deepEqual(await brain.get(d, "me/hobbies"), ["chess"]);
  await brain.undo(d, 2);
  assert.deepEqual(await brain.get(d, "me/hobbies"), ["kite surfing"]);
});

test("memories: unconfirmed, replaced on approval, forgotten, restored", async () => {
  const d = await fresh();
  await brain.remember(d, "Prefers tea", "preferences");
  await brain.remember(d, "Prefers coffee now", "preferences", 1);
  assert.match(await brain.ask(d, "preferences"), /Prefers tea/); // old one stays until approval
  await brain.confirm(d, 2);
  const after = await brain.ask(d, "preferences");
  assert.doesNotMatch(after, /Prefers tea/);
  assert.match(after, /coffee/);
  await brain.forget(d, 2);
  assert.match(await brain.ask(d, "coffee"), /Nothing stored/);
  await brain.undo(d);
  assert.match(await brain.brief(d), /coffee/);
});

test("typed writers, resume and job match", async () => {
  const d = await fresh();
  await more.addSkill(d, "strong", "React");
  const job = { role: "Dev", org: "Acme", start: "2026-01", end: "Present" };
  await more.addEntry(d, "experience", ["role", "org", "start"], job);
  assert.match(await more.addEntry(d, "experience", ["role", "org", "start"], job), /already stored/);
  await assert.rejects(more.project(d, "ghost", { tagline: "x" }, false), /no project/);
  const m = await more.matchJob(d, "We need React and Kubernetes experience here");
  assert.deepEqual([m.backed, m.gaps], [["react"], ["kubernetes"]]);
  assert.match(await more.exportResume(d), /Acme/);
});

test("applications: tailored material, saved answers, undo, secrets refused", async () => {
  const d = await fresh();
  await brain.remember(d, "Built a kite tracker because wind data was painful", "proudest-project");
  const material = await apply.prepareApplication(d, { company: "Acme", job_description: "We need React engineers who care about wind data" });
  assert.match(material, /kite tracker/);
  await apply.saveApplication(d, { company: "Acme", role: "Engineer", answers: [{ question: "Why us?", answer: "first" }] });
  await apply.saveApplication(d, { company: "Acme", status: "applied", answers: [{ question: "why us", answer: "second" }] });
  const saved = await apply.applications(d, { company: "acme" });
  assert.match(saved, /second/);
  assert.doesNotMatch(saved, /first/);
  await brain.undo(d);
  assert.match(await apply.applications(d, { company: "acme" }), /first/);
  assert.doesNotMatch(await apply.nextQuestions(d, 1), /proudest/);
  assert.match(await apply.review(d), /approval/);
  await assert.rejects(brain.remember(d, "my password: hunter2"), /does not store/);
  await assert.rejects(brain.set(d, "me/identity/id", "1234 5678 9012"), /does not store/);
  await brain.set(d, "me/identity/phone", "+91 9000000000");
});

test("meaning search finds what keywords miss, and stays quiet when unrelated", async () => {
  const d = await fresh();
  await brain.remember(d, "Loves kite surfing", "life");
  const fake = async (texts: string[]) => texts.map((t) => (/kite|water sport/.test(t) ? [1, 0] : [0, 1]));
  assert.match(await brain.ask(d, "water sports?", 3, fake), /kite surfing/);
  assert.match(await brain.ask(d, "quantum physics", 3, fake), /Nothing stored/);
});

test("files: newest resume is current, delete and backup", async () => {
  const d = await fresh();
  const kept = new Set<string>();
  let n = 0;
  const fake = { put: async () => (kept.add(`k${++n}`), `k${n}`), get: async () => new Uint8Array(), link: async (k: string) => `https://x/${k}`, remove: async (k: string) => kept.delete(k) };
  const file = { bytes: new Uint8Array([1]), type: "application/pdf", kind: "resume" as const };
  await files.addFile(d, fake, { ...file, name: "v1.pdf" });
  await files.addFile(d, fake, { ...file, name: "v2.pdf" });
  const list = await files.listFiles(d, fake);
  assert.match(list, /v2\.pdf \[resume, current\]/);
  assert.match(list, /v1\.pdf \[resume\]/);
  await files.addFile(d, fake, { ...file, name: "acme.md", tailored: true });
  assert.match(await files.listFiles(d, fake), /v2\.pdf \[resume, current\]/);
  await files.deleteFile(d, fake, "3");
  await files.deleteFile(d, fake, "1");
  assert.equal(kept.size, 1);
  await files.backup(d, fake);
  assert.equal(kept.size, 2);
});

test("stored files are encrypted and links cannot be altered", () => {
  process.env.FILES_KEY = "a".repeat(64);
  const sealed = seal(new TextEncoder().encode("my resume"));
  assert.ok(!sealed.includes("my resume"));
  assert.equal(open(sealed).toString(), "my resume");
  const q = new URLSearchParams(signedQuery("k1", "cv.pdf", 0));
  assert.deepEqual(checkQuery(q, 1), { k: "k1", name: "cv.pdf" });
  assert.equal(checkQuery(q, 3_600_001), undefined);
  q.set("k", "k2");
  assert.equal(checkQuery(q, 1), undefined);
});

test("unsafe paths are refused", async () => {
  const d = await fresh();
  await assert.rejects(brain.set(d, "me/__proto__/x", 1), /not allowed/);
  await assert.rejects(brain.set(d, "secrets/x", 1), /must start with/);
});

test("graph links one skill across sources, has no dangling edges and leaves the phone out", () => {
  const g = buildGraph(
    { identity: { name: "A", phone: "99999" }, stack: [{ name: "Next.js", category: "Web", recent: ["shop"] }], experience: [{ role: "Dev", org: "Shop", stack: ["next.js"] }] },
    { shop: { stack: ["Next.js"] } }, [{ id: 1, text: "Likes Next.js", topic: "", status: "confirmed" }]);
  assert.equal(g.nodes.filter((n) => n.kind === "tech").length, 1);
  const ids = new Set(g.nodes.map((n) => n.id));
  assert.ok(g.edges.every((e) => ids.has(e.a) && ids.has(e.b)));
  assert.ok(g.edges.some((e) => e.a === "memory:1" && e.b === "tech:nextjs"));
  assert.ok(g.edges.some((e) => e.rel === "same as"));
  assert.ok(!JSON.stringify(g).includes("99999"));
});

test("skills come from dependency files and keep what you set by hand", () => {
  assert.deepEqual(depsIn("package.json", '{"dependencies":{"next":"1"}}'), ["next"]);
  assert.deepEqual(depsIn("pyproject.toml", '[project]\ndependencies = [\n "fastapi>=1",\n]'), ["fastapi"]);
  assert.deepEqual(depsIn("Cargo.toml", "[dependencies]\naxum = \"1\""), ["axum"]);
  assert.ok(isManifest("backend/package.json") && !isManifest("node_modules/package.json") && !isManifest("a/b/package.json"));
  assert.equal(techFor("@ai-sdk/google")?.name, "Vercel AI SDK");
  const projects = { a: { url: "u", pushed: "2026-12-01", created: "2025-01-01", detected: [{ name: "FastAPI", category: "B" }, { name: "Next", category: "F" }] }, f: { url: "u", fork: true, detected: [{ name: "Flask", category: "B" }] } };
  const out = buildStack([{ name: "Next", category: "F", tier: "Core" }], projects, Date.parse("2026-12-13"));
  assert.equal(out.find((s) => s.name === "Next").tier, "Core");
  assert.equal(out.find((s) => s.name === "FastAPI").tier, "Tried");
  assert.ok(!out.some((s) => s.name === "Flask"));
});

test("agents can walk the graph and reads are counted", async () => {
  const d = await fresh();
  await brain.set(d, "me/experience", [{ role: "Dev", org: "Acme", start: "2025", stack: ["Rust"] }]);
  assert.match(await walk.path(d, "Rust", "Acme"), /Rust <- \[used\] Dev @ Acme -> \[at\] Acme/);
  assert.match(await walk.neighbors(d, "Acme", 2), /Rust/);
  assert.match(await walk.explain(d, "Rust"), /agent reads: 1/);
  assert.match(await usage(d), /2x Rust/);
});

test("sign-in gives a token only with the right password, redirect and proof", async () => {
  process.env.MCP_TOKEN = "t".repeat(40);
  const d = await fresh();
  const post = (path: string, body: string) => new Request("https://x" + path, { method: "POST", body });
  assert.equal((await oauth.register(post("/r", JSON.stringify({ redirect_uris: ["https://evil.example/cb"] })))).status, 400);
  const redirect = "https://claude.ai/api/mcp/auth_callback";
  const { client_id } = await (await oauth.register(post("/r", JSON.stringify({ redirect_uris: [redirect] })))).json();
  const verifier = "v".repeat(43);
  const ask = { response_type: "code", client_id, redirect_uri: redirect, state: "s", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
  assert.equal((await oauth.authorize(post("/a", new URLSearchParams({ ...ask, token: "wrong" }).toString()))).status, 401);
  const ok = await oauth.authorize(post("/a", new URLSearchParams({ ...ask, token: process.env.MCP_TOKEN }).toString()));
  const code = new URL(ok.headers.get("location")!).searchParams.get("code")!;
  const swap = (v: string) => oauth.token(post("/t", new URLSearchParams({ grant_type: "authorization_code", client_id, redirect_uri: redirect, code, code_verifier: v }).toString()), d);
  assert.equal((await swap("x".repeat(43))).status, 400);
  const tokens = await (await swap(verifier)).json();
  assert.equal((await swap(verifier)).status, 400);
  const withAuth = (t: string) => new Request("https://x/api/mcp", { headers: { authorization: "Bearer " + t } });
  assert.ok(oauth.hasAccess(withAuth(tokens.access_token)));
  assert.ok(!oauth.hasAccess(withAuth(tokens.refresh_token)));
});

test("ported extras: link history, log, setup, files and feed", async () => {
  const d = await fresh();
  await extra.recordLinks(d, [{ url: "https://a.b", status: "ok", code: 200, ms: 5 }]);
  assert.match(await extra.links(d), /ok 200 .* https:\/\/a\.b/);
  assert.match(await extra.linkHistory(d, "https://a.b"), /200 5ms/);
  await brain.remember(d, "Likes tea", "life");
  assert.match(await extra.log(d), /memory: Likes tea/);
  assert.match(await extra.onboarding(d), /\[x\] Link health/);
  let n = 0;
  const store = { put: async () => "k" + ++n, get: async () => new Uint8Array([1]), link: async () => "u", remove: async () => {} };
  const file = { bytes: new Uint8Array([1]), type: "image/png", kind: "screenshot" as const };
  await files.addFile(d, store, { ...file, name: "a.png" });
  await files.addFile(d, store, { ...file, name: "b.png" });
  await extra.updateFile(d, { id: "1", link: { type: "project", ref: "shop" } });
  assert.match(await files.listFiles(d, store, undefined, "shop"), /a\.png.*linked to shop/);
  assert.deepEqual((await extra.storage(d, store)).duplicates, [["1", "2"]]);
  await extra.setAvatar(d, "1");
  assert.equal(await brain.get(d, "me/identity/avatar"), "1");
  await assert.rejects(extra.updateFile(d, { id: "__proto__" }));
  assert.match(await github.feed(d), /nothing cached/);
});

test("changes and new notes point at the notes they may have made stale", async () => {
  const d = await fresh();
  await brain.set(d, "me/experience", [{ org: "IISER Mohali", role: "Research Intern" }]);
  await brain.remember(d, "The IISER Mohali research internship is over", "work");
  assert.match(await brain.set(d, "me/experience/0/role", "ML Intern"), /out of date[\s\S]*memory 1/);
  assert.match(await brain.remember(d, "The IISER Mohali internship was a machine learning project", "work"), /Similar notes[\s\S]*memory 1/);
  assert.doesNotMatch(await brain.set(d, "me/identity/location", "Mumbai"), /out of date/);
});

test("the log says what was added and changed", async () => {
  const d = await fresh();
  await brain.set(d, "me/identity/location", "Pune");
  await brain.set(d, "me/identity/location", "Mumbai");
  await brain.append(d, "me/hobbies", "chess");
  await brain.del(d, "me/hobbies/0");
  const out = await extra.log(d);
  assert.match(out, /location: Pune -> Mumbai/);
  assert.match(out, /hobbies: added chess/);
  assert.match(out, /removed chess/);
  await brain.undo(d, 2);
  await assert.rejects(brain.get(d, "me/hobbies"));
});
