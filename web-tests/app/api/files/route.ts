// POST: upload from your PC (npm run upload). Vercel caps a request at about 4 MB.
// GET: open a file through a one-hour signed link, or ?backup (with the token) for the latest backup.
import { allowed } from "../../../lib/auth.ts";
import { db } from "../../../lib/db.ts";
import { addFile, KINDS, latestBackup, store } from "../../../lib/files.ts";
import { checkQuery } from "../../../lib/seal.ts";

const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", json: "application/json", gif: "image/gif", md: "text/plain; charset=utf-8" };

function send(bytes: Uint8Array, name: string) {
  const type = TYPES[name.split(".").pop()!.toLowerCase()];
  return new Response(new Blob([bytes as BlobPart]).stream(), {
    headers: {
      "content-type": type ?? "application/octet-stream",
      "content-disposition": `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

export async function GET(req: Request) {
  try {
    const q = new URL(req.url).searchParams;
    if (q.has("backup")) {
      if (!allowed(req)) return new Response("unauthorized", { status: 401 });
      const b = await latestBackup(db(), store());
      return b ? send(b.bytes, b.name) : new Response("no backup yet", { status: 404 });
    }
    const link = checkQuery(q);
    return link ? send(await store().get(link.k), link.name) : new Response("link expired or invalid", { status: 401 });
  } catch (e) {
    console.error(e);
    return new Response("could not read the file", { status: 500 });
  }
}

export async function POST(req: Request) {
  if (!allowed(req)) return new Response("unauthorized", { status: 401 });
  try {
    const form = await req.formData();
    const file = form.get("file");
    const kind = String(form.get("kind") ?? "other") as (typeof KINDS)[number];
    if (!(file instanceof File) || !KINDS.includes(kind)) return new Response(`send file and kind (${KINDS.join(", ")})`, { status: 400 });
    const bytes = new Uint8Array(await file.arrayBuffer());
    return new Response(await addFile(db(), store(), { name: file.name, bytes, type: file.type || "application/octet-stream", kind, label: String(form.get("label") ?? "") }));
  } catch (e) {
    return new Response((e as Error).message, { status: 500 });
  }
}
