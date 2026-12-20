import { db } from "../../../lib/db.ts";
import { authorize, register, token } from "../../../lib/oauth.ts";

type Ctx = { params: Promise<{ step: string }> };
const missing = () => new Response("not found", { status: 404 });

export async function GET(req: Request, { params }: Ctx) {
  return (await params).step === "authorize" ? authorize(req) : missing();
}

export async function POST(req: Request, { params }: Ctx) {
  const { step } = await params;
  if (step === "register") return register(req);
  if (step === "authorize") return authorize(req);
  return step === "token" ? token(req, db()) : missing();
}
