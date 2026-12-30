#!/usr/bin/env node
import readline from "node:readline";
import { MemForgeMcpServer, type JsonRpcRequest } from "./server.js";

const server = new MemForgeMcpServer({
  proxyUrl: process.env.MEMFORGE_PROXY_URL?.trim() || "http://127.0.0.1:8787",
  ontologyRsiUrl: process.env.MEMFORGE_ONTOLOGY_RSI_URL?.trim() || "http://127.0.0.1:8790",
  ...(process.env.MEMFORGE_API_KEY?.trim() ? { apiKey: process.env.MEMFORGE_API_KEY.trim() } : {}),
  ...(process.env.MEMFORGE_DEFAULT_DOMAIN?.trim()
    ? { defaultDomainId: process.env.MEMFORGE_DEFAULT_DOMAIN.trim() }
    : {}),
  ...(process.env.MEMFORGE_DEFAULT_ROLE?.trim()
    ? { defaultRoleId: process.env.MEMFORGE_DEFAULT_ROLE.trim() }
    : {}),
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n",
    );
    return;
  }
  void server.handleMessage(req).then((resp) => {
    if (resp !== null) {
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  });
});
