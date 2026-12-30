import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const registry = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));

test("the MCP server reports the package's version, and server.json lists the same one", async () => {
  // Starting and listing the tools opens no wallet, so no key or node is needed.
  const transport = new StdioClientTransport({ command: process.execPath, args: [new URL("../src/mcp.mjs", import.meta.url).pathname], stderr: "ignore" });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  try {
    assert.deepEqual(client.getServerVersion(), { name: "kx402", version: pkg.version });
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "kaspa_x402_pay"));
  } finally { await client.close(); }
  assert.equal(registry.version, pkg.version);
  assert.ok(registry.packages.every((p) => p.version === pkg.version));
});
