import { allowed } from "../../../lib/auth.ts";
import { db } from "../../../lib/db.ts";
import { loadGraph } from "../../../lib/walk.ts";

export async function GET(req: Request) {
  if (!allowed(req)) return new Response("unauthorized", { status: 401 });
  return Response.json(await loadGraph(db()), { headers: { "cache-control": "private, no-store" } });
}
