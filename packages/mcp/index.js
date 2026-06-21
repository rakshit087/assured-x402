#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { buildServer } from "./server.js";

// Entry point: speak MCP over stdio so any MCP client (Claude Desktop, Claude
// Code, custom agents) can drive the Assured x402 marketplace as tools.
async function main() {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Logs must go to stderr — stdout is the MCP transport.
  console.error("assured-x402 MCP server ready (stdio)");
}

main().catch((error) => {
  console.error("fatal:", error);
  process.exit(1);
});
