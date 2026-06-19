import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { serve } from "@hono/node-server";
import { JsonRpcProvider } from "ethers";

import { createHonestSellerApp } from "./app.js";

const deploymentFile =
  process.env.DEPLOYMENT_FILE ??
  path.resolve("deployments", `${process.env.NETWORK_NAME ?? "localhost"}.json`);
const manifest = JSON.parse(await readFile(deploymentFile, "utf8"));
const rpcUrl =
  process.env.SELLER_RPC_URL ??
  (manifest.network === "localhost"
    ? "http://127.0.0.1:8545"
    : process.env.RPC_URL);
if (!rpcUrl) throw new Error("SELLER_RPC_URL or RPC_URL is required");
const provider = new JsonRpcProvider(rpcUrl);
const providerAgentId =
  process.env.PROVIDER_AGENT_ID ?? manifest.provider?.agentId;

if (!providerAgentId) {
  throw new Error(
    "PROVIDER_AGENT_ID is required; the agent must have a bound IdentityRegistry wallet",
  );
}

const port = Number.parseInt(process.env.SELLER_HONEST_PORT ?? "3001", 10);
const app = createHonestSellerApp({
  facilitatorUrl:
    process.env.FACILITATOR_URL ?? "http://127.0.0.1:3003",
  network: `eip155:${manifest.chainId}`,
  asset: manifest.contracts.usdc.address,
  escrowAddress: manifest.contracts.assuredEscrow.address,
  providerAgentId,
  price: process.env.SELLER_PRICE_ATOMIC ?? "1000000",
  deliveryDeadlineSeconds: Number.parseInt(
    process.env.DELIVERY_DEADLINE_SECS ?? "3600",
    10,
  ),
  quoteTtlSeconds: Number.parseInt(
    process.env.QUOTE_TTL_SECS ?? "300",
    10,
  ),
  resourceBaseUrl:
    process.env.SELLER_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
  now: async () => {
    const block = await provider.getBlock("latest");
    if (!block) throw new Error("latest block is unavailable");
    return block.timestamp;
  },
});

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Honest seller listening on http://127.0.0.1:${info.port}`);
  console.log(`Provider agent: ${providerAgentId}`);
});
