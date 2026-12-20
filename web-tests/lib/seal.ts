// UploadThing's free plan has no private files, so everything is encrypted before upload and served through our own expiring links.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

function key() {
  const hex = process.env.FILES_KEY ?? "";
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("FILES_KEY is not set (64 hex characters)");
  return Buffer.from(hex, "hex");
}

export function seal(bytes: Uint8Array) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([c.update(bytes), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function open(sealed: Uint8Array) {
  const d = createDecipheriv("aes-256-gcm", key(), sealed.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
}

const sign = (k: string, name: string, expires: string) => createHmac("sha256", key()).update(JSON.stringify([k, name, expires])).digest("hex");

export function signedQuery(k: string, name: string, now = Date.now()) {
  const e = String(now + 3600_000);
  return new URLSearchParams({ k, n: name, e, s: sign(k, name, e) }).toString();
}

export function checkQuery(q: URLSearchParams, now = Date.now()) {
  const [k, name, e, s] = ["k", "n", "e", "s"].map((p) => q.get(p) ?? "");
  const want = sign(k, name, e);
  const ok = s.length === want.length && timingSafeEqual(Buffer.from(s), Buffer.from(want)) && Number(e) > now;
  return ok ? { k, name } : undefined;
}
