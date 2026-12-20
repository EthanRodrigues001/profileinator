// Daily, called by Vercel Cron with CRON_SECRET: refresh GitHub, then back everything up.
import { allowed } from "../../../lib/auth.ts";
import { db } from "../../../lib/db.ts";
import { backup, store } from "../../../lib/files.ts";
import { commitsAll, sync } from "../../../lib/github.ts";

export const maxDuration = 120;

export async function GET(req: Request) {
  if (!allowed(req, process.env.CRON_SECRET ?? "")) return new Response("unauthorized", { status: 401 });
  const done: string[] = [];
  let failed = false;
  // each step runs even if the other fails, and a failure shows up in the cron log
  for (const step of [() => sync(db()), () => commitsAll(db()), () => backup(db(), store())]) {
    try {
      done.push(await step());
    } catch (e) {
      failed = true;
      done.push((e as Error).message);
    }
  }
  return Response.json(done, { status: failed ? 500 : 200 });
}
