// Meaning-based search. Uses a Gemini key if set, otherwise Vercel's AI Gateway. Without either, search stays keyword only.
import { createHash } from "node:crypto";
import { getVercelOidcToken } from "@vercel/oidc";
import type { Db } from "./db.ts";

export type Embedder = (texts: string[]) => Promise<number[][]>;

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`embedding request failed: ${r.status}`);
  return r.json();
}

export function embedder(): Embedder | undefined {
  const gemini = process.env.GEMINI_API_KEY;
  if (gemini)
    return async (texts) => {
      const model = "models/gemini-embedding-001";
      const j = await post(`https://generativelanguage.googleapis.com/v1beta/${model}:batchEmbedContents`, { "x-goog-api-key": gemini },
        { requests: texts.map((text) => ({ model, content: { parts: [{ text }] }, outputDimensionality: 768 })) });
      return j.embeddings.map((e: any) => e.values);
    };
  if (!process.env.VERCEL && !process.env.AI_GATEWAY_API_KEY) return undefined;
  return async (texts) => {
    const key = process.env.AI_GATEWAY_API_KEY || (await getVercelOidcToken());
    const j = await post("https://ai-gateway.vercel.sh/v1/embeddings", { authorization: `Bearer ${key}` }, { model: "openai/text-embedding-3-small", input: texts });
    return j.data.map((d: any) => d.embedding);
  };
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) (dot += a[i] * b[i]), (x += a[i] * a[i]), (y += b[i] * b[i]);
  return dot / (Math.sqrt(x * y) || 1);
};

/** How close each text is to the question. Vectors are cached by content, so only new or changed text is sent. */
export async function similarity(db: Db, embed: Embedder, question: string, texts: string[]) {
  const hashes = texts.map((t) => createHash("sha256").update(`${process.env.GEMINI_API_KEY ? "gemini" : "gateway"}\n${t}`).digest("hex"));
  const cached = new Map<string, number[]>((await db.query("select hash, v from vec where hash = any($1)", [hashes])).map((r) => [r.hash, r.v]));
  const missing = [...new Set(hashes.filter((h) => !cached.has(h)))];
  // Gemini's free tier allows 100 texts a minute, so the index fills over a few questions
  const batch = missing.slice(0, 90);
  if (batch.length) {
    const vectors = await embed(batch.map((h) => texts[hashes.indexOf(h)]));
    for (const [j, h] of batch.entries()) {
      cached.set(h, vectors[j]);
      await db.query("insert into vec (hash, v) values ($1, $2::jsonb) on conflict (hash) do nothing", [h, JSON.stringify(vectors[j])]);
    }
  }
  const [q] = await embed([question]);
  return hashes.map((h) => (cached.has(h) ? cosine(q, cached.get(h)!) : 0));
}
