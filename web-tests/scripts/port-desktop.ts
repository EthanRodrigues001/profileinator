// Copy everything from the desktop app into the cloud. Safe to run again: npm run port
// The desktop values win over cloud ones for facts, so `undo` is available for me/ and projects.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { read, record, write } from "../lib/brain.ts";
import { db } from "../lib/db.ts";

const dir = process.argv[2] ?? join(process.env.APPDATA ?? "", "profileinator");
const old = JSON.parse(readFileSync(join(dir, "profile.json"), "utf8"));
const usage = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"));
const day = (t: any) => (typeof t === "number" ? new Date(t * 1000).toISOString().slice(0, 10) : t);

await db().tx(async (q) => {
  // an exact copy of the originals, whatever the live shapes below do with them
  await write(q, "desktop_export", { profile: old, usage });

  const files = await read(q, "files");
  const fileId: Record<string, string> = {};
  for (const f of old.files ?? []) {
    const m: any = Object.values(files).find((x: any) => x.name === f.name && x.size === f.size);
    if (!m) {
      console.log(`file not uploaded yet: ${f.name} (run: npm run upload -- --from-backup "${dir}")`);
      continue;
    }
    fileId[f.id] = m.id;
    Object.assign(m, { kind: f.kind, label: f.label ?? "", note: f.note ?? "", links: f.links ?? [], current: !!f.current, added: day(f.added), mime: f.mime, ext: f.ext });
  }
  await write(q, "files", files);

  const me = await read(q, "me");
  await record(q, "port", "me", me);
  const identity = { ...me.identity, ...old.me.identity };
  if (identity.avatar && fileId[identity.avatar]) identity.avatar = fileId[identity.avatar];
  // you asked for project counts such as "40+" to stay out of the summary
  if (/\d+\+/.test(identity.summary ?? "")) identity.summary = me.identity?.summary;
  await write(q, "me", { ...me, ...old.me, identity });

  const projects = await read(q, "projects");
  await record(q, "port", "projects", projects);
  for (const [name, p] of Object.entries<any>(old.projects)) projects[name] = { ...projects[name], ...p };
  await write(q, "projects", projects);

  const commits = await read(q, "commits");
  for (const [repo, c] of Object.entries<any>(old.commits ?? {})) {
    const mine = (c.nodes ?? []).map((n: any) => ({ ...n, sha: String(n.sha ?? n.oid ?? "").slice(0, 7), message: n.msg ?? n.message ?? "" }));
    const seen = new Set(mine.map((n: any) => n.sha));
    commits[repo] = [...mine, ...(commits[repo] ?? []).filter((n: any) => !seen.has(n.sha))].sort((a: any, b: any) => String(b.date).localeCompare(String(a.date)));
  }
  await write(q, "commits", commits);

  const links = await read(q, "links");
  const urls = new Set([...Object.keys(old.state?.links ?? {}), ...Object.keys(old.state?.link_history ?? {})]);
  for (const url of urls) {
    const past = (old.state.link_history?.[url] ?? []).map((h: any) => ({ ...h, at: day(h.at) }));
    const all = [...past, ...(links[url]?.history ?? [])];
    const history = [...new Map(all.map((h: any) => [JSON.stringify([h.at, h.status, h.code, h.ms]), h])).values()].sort((a: any, b: any) => String(a.at).localeCompare(String(b.at))).slice(-10);
    const last = old.state.links?.[url];
    links[url] = { ...(last && { ...last, checked: day(last.checked) }), ...links[url], history };
  }
  await write(q, "links", links);

  const counts = await read(q, "usage");
  for (const [id, u] of Object.entries<any>(usage))
    if (!counts[id] || counts[id].n < u.n) counts[id] = { n: u.n, last: day(u.last), label: u.label || id };
  await write(q, "usage", counts);

  // every note becomes a memory with its original date; an agent's own review waits for your approval
  let added = 0;
  for (const n of (old.log ?? []).filter((n: any) => n.kind !== "change" && n.text)) {
    const at = new Date(n.ts * 1000).toISOString();
    const [have] = await q("select id from memory where text = $1", [n.text]);
    if (have) await q("update memory set created = $2 where id = $1", [have.id, at]);
    else {
      added++;
      await q("insert into memory (text, topic, source, status, created) values ($1, $2, 'import', $3, $4)", [n.text, n.kind ?? "note", /review/i.test(n.kind) ? "unconfirmed" : "confirmed", at]);
    }
  }
  console.log(`ported: ${Object.keys(old.projects).length} projects, ${Object.keys(fileId).length} files, ${urls.size} links, ${Object.keys(usage).length} usage records, ${added} new notes`);
});
process.exit(0);
