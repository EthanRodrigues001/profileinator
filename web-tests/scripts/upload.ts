// Upload a file:            npm run upload -- <file> [resume|screenshot|avatar|other] [label]
// Upload a desktop backup:  npm run upload -- --from-backup <backup folder>
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

const URL_ = "https://profileinator-web.vercel.app/api/files";
const TYPES: Record<string, string> = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

async function send(path: string, name: string, kind: string, label: string) {
  const form = new FormData();
  form.set("file", new File([readFileSync(path)], name, { type: TYPES[extname(name).toLowerCase()] ?? "application/octet-stream" }));
  form.set("kind", kind);
  form.set("label", label);
  const r = await fetch(URL_, { method: "POST", headers: { authorization: `Bearer ${process.env.MCP_TOKEN}` }, body: form });
  console.log(`${r.ok ? "ok  " : "FAIL"} ${name}: ${await r.text()}`);
}

const [first, second, third] = process.argv.slice(2);
if (first === "--from-backup") {
  const files: any[] = JSON.parse(readFileSync(join(second, "profile.json"), "utf8")).files ?? [];
  // oldest first, so the version that was current is uploaded last and stays current
  for (const f of files.sort((a, b) => Number(!!a.current) - Number(!!b.current))) {
    const path = join(second, "files", `${f.id}.${f.ext}`);
    if (existsSync(path)) await send(path, f.name, f.kind, f.label ?? "");
  }
} else if (first) await send(first, basename(first), second ?? "other", third ?? "");
else console.log("usage: npm run upload -- <file> [kind] [label]");
export {};
