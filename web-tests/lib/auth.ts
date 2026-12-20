import { createHash, timingSafeEqual } from "node:crypto";

const sha = (s: string) => createHash("sha256").update(s).digest();

/** True only when a long enough secret is configured and the request carries it. */
export function allowed(req: Request, secret = process.env.MCP_TOKEN ?? "") {
  const given = req.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "";
  return secret.length >= 32 && timingSafeEqual(sha(given), sha(secret));
}
