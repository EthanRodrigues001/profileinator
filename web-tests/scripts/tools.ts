// Lists the live server's tools. Usage: npm run tools [-- <url>]
const url = process.argv[2] ?? "https://profileinator-web.vercel.app/api/mcp";
const res = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${process.env.MCP_TOKEN}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
const body = await res.text();
const { tools } = JSON.parse(body.match(/^data: (.*)$/m)?.[1] ?? body).result;
for (const t of tools) {
  const args = Object.keys(t.inputSchema.properties ?? {}).map((a) => (t.inputSchema.required?.includes(a) ? a : `${a}?`));
  console.log(`\n${t.name}(${args.join(", ")})  [${t.annotations?.readOnlyHint ? "read" : "write"}]\n  ${t.description}`);
}

export {};
