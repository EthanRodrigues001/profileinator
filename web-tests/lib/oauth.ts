// Sign-in for apps that cannot send a fixed token (Claude, ChatGPT). Stateless: everything is signed with MCP_TOKEN,
// so changing the token signs every app out.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { allowed } from "./auth.ts";
import type { Db } from "./db.ts";

type Json = any;
// only these may receive a sign-in, so a stranger cannot point the form at their own site
const HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "localhost", "127.0.0.1"];

const secret = () => {
  const s = process.env.MCP_TOKEN ?? "";
  if (s.length < 32) throw new Error("MCP_TOKEN is not set");
  return s;
};
const mac = (body: string) => createHmac("sha256", secret()).update(body).digest("base64url");
const sha = (s: string) => createHash("sha256").update(s).digest("base64url");

function sign(type: string, data: Json, seconds: number) {
  const body = Buffer.from(JSON.stringify({ ...data, type, exp: Date.now() + seconds * 1000 })).toString("base64url");
  return `${body}.${mac(body)}`;
}

export function verify(type: string, token: string): Json {
  const [body, sig] = token.split(".");
  if (!body || !sig) return;
  const want = mac(body);
  if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return;
  const data = JSON.parse(Buffer.from(body, "base64url").toString());
  if (data.type === type && data.exp > Date.now()) return data;
}

const goodRedirect = (u: string) => {
  try {
    const url = new URL(u);
    return HOSTS.includes(url.hostname) && (url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
};

export const hasAccess = (req: Request) =>
  allowed(req) || !!verify("access", req.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "");

export const serverMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
});

const fail = (error: string, status = 400) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

export async function register(req: Request) {
  const body = await req.json().catch(() => null);
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string" && u.length < 500 && goodRedirect(u)))
    return fail("invalid_redirect_uri");
  const client_name = String(body.client_name ?? "An app").slice(0, 80);
  return Response.json({ client_id: sign("client", { uris, client_name }, 10 * 365 * 86400), client_name, redirect_uris: uris, token_endpoint_auth_method: "none" }, { status: 201 });
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method"];

function request(p: URLSearchParams) {
  const client = verify("client", p.get("client_id") ?? "");
  const redirect = p.get("redirect_uri") ?? "";
  if (!client || !client.uris.includes(redirect) || !goodRedirect(redirect)) return;
  if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) return;
  return { client, redirect };
}

function page(p: URLSearchParams, r: { client: Json; redirect: string }, error = "") {
  const hidden = FIELDS.map((f) => `<input type="hidden" name="${f}" value="${escape(p.get(f) ?? "")}">`).join("");
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to your brain</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0a0d;color:#f2f2f5;font:15px/1.5 system-ui,sans-serif}form{width:min(380px,90vw);background:#15151b;border:1px solid #2a2a33;border-radius:16px;padding:26px}h1{font-size:18px;margin:0 0 8px}p{color:#a9a9b6;margin:0 0 14px}b{color:#f2f2f5}input[type=password],button{box-sizing:border-box;width:100%;padding:10px 12px;border-radius:9px;font:inherit}input[type=password]{background:#0e0e13;border:1px solid #33333d;color:inherit}button{margin-top:12px;border:0;background:#f2f2f5;color:#101014;font-weight:600}.e{color:#fca5a5}</style>
<form method="post" action="/oauth/authorize"><h1>Connect to your brain</h1>
<p><b>${escape(r.client.client_name)}</b> at <b>${escape(new URL(r.redirect).host)}</b> will be able to read and change everything stored about you. Only continue if you just started this yourself.</p>
${hidden}<input type="password" name="token" required autofocus aria-label="MCP token" placeholder="Your MCP_TOKEN">
${error ? `<p class="e" role="alert">${error}</p>` : ""}<button>Allow</button></form></html>`,
    { status: error ? 401 : 200, headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

export async function authorize(req: Request) {
  const posted = req.method === "POST";
  const p = posted ? new URLSearchParams(await req.text()) : new URL(req.url).searchParams;
  const r = request(p);
  if (!r) return new Response("This sign-in link is not valid. Start again from the app.", { status: 400 });
  if (!posted) return page(p, r);
  const attempt = new Request(req.url, { headers: { authorization: `Bearer ${(p.get("token") ?? "").trim()}` } });
  if (!allowed(attempt)) return page(p, r, "That token was not accepted.");
  const to = new URL(r.redirect);
  to.searchParams.set("code", sign("code", { c: sha(p.get("client_id")!), r: r.redirect, h: p.get("code_challenge") }, 300));
  if (p.get("state")) to.searchParams.set("state", p.get("state")!);
  return new Response(null, { status: 303, headers: { location: to.href, "cache-control": "no-store" } });
}

export async function token(req: Request, db: Db) {
  const p = new URLSearchParams(await req.text());
  const client = p.get("client_id") ?? "";
  if (!verify("client", client)) return fail("invalid_client", 401);
  const c = sha(client);
  if (p.get("grant_type") === "authorization_code") {
    const code = p.get("code") ?? "";
    const data = verify("code", code);
    if (!data || data.c !== c || data.r !== p.get("redirect_uri") || data.h !== sha(p.get("code_verifier") ?? "")) return fail("invalid_grant");
    // a code works once
    const fresh = await db.query("insert into doc (key, value) values ($1, 'true'::jsonb) on conflict (key) do nothing returning key", [`used-code:${sha(code)}`]);
    if (!fresh.length) return fail("invalid_grant");
  } else if (p.get("grant_type") !== "refresh_token" || verify("refresh", p.get("refresh_token") ?? "")?.c !== c) return fail("invalid_grant");
  return Response.json(
    { access_token: sign("access", { c }, 86400), token_type: "Bearer", expires_in: 86400, refresh_token: sign("refresh", { c }, 90 * 86400) },
    { headers: { "cache-control": "no-store" } },
  );
}
