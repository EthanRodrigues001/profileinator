// Resume versions, screenshots and other files (private on UploadThing), and backups of the whole brain.
import { randomUUID } from "node:crypto";
import { UTApi, UTFile } from "uploadthing/server";
import { read, refuseSecrets, write } from "./brain.ts";
import type { Db } from "./db.ts";
import { open, seal, signedQuery } from "./seal.ts";

type Json = any;
export type Store = {
  put: (bytes: Uint8Array) => Promise<string>;
  get: (key: string) => Promise<Uint8Array>;
  link: (key: string, name: string) => Promise<string>;
  remove: (key: string) => Promise<unknown>;
};
export const KINDS = ["resume", "screenshot", "avatar", "other"] as const;

export function store(): Store {
  const token = process.env.UPLOADTHING_TOKEN;
  if (!token) throw new Error("file storage is not set up: add UPLOADTHING_TOKEN in Vercel");
  const ut = new UTApi();
  const { appId } = JSON.parse(Buffer.from(token, "base64").toString());
  const base = `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "profileinator-web.vercel.app"}`;
  return {
    async put(bytes) {
      const name = `${randomUUID()}.bin`;
      const res = await ut.uploadFiles(new UTFile([seal(bytes)], name, { type: "application/octet-stream" }));
      if (res.error) throw new Error(`upload failed: ${res.error.message}`);
      return res.data.key;
    },
    async get(key) {
      const r = await fetch(`https://${appId}.ufs.sh/f/${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`could not download the file: ${r.status}`);
      return open(new Uint8Array(await r.arrayBuffer()));
    },
    link: async (key, name) => `${base}/api/files?${signedQuery(key, name)}`,
    remove: (key) => ut.deleteFiles(key),
  };
}

export async function addFile(db: Db, s: Store, f: { name: string; bytes: Uint8Array; type: string; kind: (typeof KINDS)[number]; label?: string; tailored?: boolean; links?: { type: string; ref: string }[] }) {
  // a resume tailored to one job never replaces the main one
  const current = f.kind === "resume" && !f.tailored;
  if (!f.bytes.length || f.bytes.length > 16 * 1024 * 1024) throw new Error("a file must be between 1 byte and 16 MB");
  refuseSecrets([f.name, f.label]);
  const key = await s.put(f.bytes);
  return db.tx(async (q) => {
    const all = await read(q, "files");
    const id = String(Math.max(0, ...Object.keys(all).map(Number)) + 1);
    if (current) for (const x of Object.values<Json>(all)) if (x.kind === "resume") x.current = false;
    all[id] = { id, name: f.name, kind: f.kind, label: f.label ?? "", size: f.bytes.length, key, current, links: f.links ?? [], added: new Date().toISOString().slice(0, 10) };
    await write(q, "files", all);
    return `stored file ${id}: ${f.name}${current ? " (now the current resume)" : ""}`;
  });
}

export async function addFromUrl(db: Db, s: Store, a: { url: string; name: string; kind: (typeof KINDS)[number]; label?: string }) {
  if (!a.url.startsWith("https://")) throw new Error("only https links can be fetched");
  const r = await fetch(a.url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`could not fetch the file: ${r.status}`);
  return addFile(db, s, { ...a, bytes: new Uint8Array(await r.arrayBuffer()), type: r.headers.get("content-type") ?? "application/octet-stream" });
}

/** A picture of a project's live site, made by the same public service the desktop app used. Only the site address is sent. */
export async function captureScreenshot(db: Db, s: Store, name: string, url?: string) {
  const p = (await read(db.query, "projects"))[name];
  if (!p) throw new Error(`no project ${name}`);
  const site = url || p.live_url || p.homepage;
  if (!/^https:\/\//.test(site ?? "")) throw new Error("this project has no https live link; pass url or set live_url");
  const r = await fetch(`https://image.thum.io/get/width/1440/crop/900/noanimate/${new URL(site).href}`, { signal: AbortSignal.timeout(40000) });
  const type = r.headers.get("content-type") ?? "";
  if (!r.ok || !type.startsWith("image/")) throw new Error(`the screenshot service failed: ${r.status}`);
  const ext = type.includes("jpeg") ? "jpg" : type.split("/")[1].split(";")[0];
  return addFile(db, s, { name: `${name}-live.${ext}`, bytes: new Uint8Array(await r.arrayBuffer()), type, kind: "screenshot", label: `Live site ${site}`, links: [{ type: "project", ref: name }] });
}

export async function listFiles(db: Db, s: Store, kind?: string, ref?: string) {
  const rows = Object.values<Json>(await read(db.query, "files")).filter((f) => (!kind || f.kind === kind) && (!ref || f.links?.some((l: Json) => l.ref === ref))).reverse();
  const out = await Promise.all(rows.map(async (f) => `- ${f.id}: ${f.name} [${f.kind}${f.current ? ", current" : ""}] ${f.label} added ${f.added}${f.links?.length ? ` linked to ${f.links.map((l: Json) => l.ref).join(", ")}` : ""}\n  ${await s.link(f.key, f.name)}`));
  return out.join("\n") || "no files stored";
}

export async function deleteFile(db: Db, s: Store, id: string) {
  const file = (await read(db.query, "files"))[id];
  if (!file) throw new Error(`no file ${id}`);
  await s.remove(file.key);
  return db.tx(async (q) => {
    const all = await read(q, "files");
    delete all[id];
    await write(q, "files", all);
    return `deleted ${file.name} for good`;
  });
}

/** A private copy of everything, keeping the latest 14. */
export async function backup(db: Db, s: Store) {
  const data: Record<string, unknown> = {};
  for (const table of ["doc", "memory", "history"]) data[table] = await db.query(`select * from ${table}`);
  const day = new Date().toISOString().slice(0, 10);
  const key = await s.put(new TextEncoder().encode(JSON.stringify(data)));
  const old = await db.tx(async (q) => {
    const list: Json[] = (await read(q, "backups")).list ?? [];
    list.push({ day, key });
    const drop = list.splice(0, Math.max(0, list.length - 14));
    await write(q, "backups", { list });
    return drop;
  });
  for (const o of old) await s.remove(o.key);
  return `backup saved: brain-${day}.json`;
}

export async function latestBackup(db: Db, s: Store) {
  const last = (await read(db.query, "backups")).list?.at(-1);
  return last && { name: `brain-${last.day}.json`, bytes: await s.get(last.key) };
}
