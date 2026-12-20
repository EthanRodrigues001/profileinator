import { serverMetadata } from "../../../lib/oauth.ts";

export const GET = (req: Request) => Response.json(serverMetadata(new URL(req.url).origin));
