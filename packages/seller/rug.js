import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { serve } from "@hono/node-server";
import { JsonRpcProvider } from "ethers";

import { createSellerApp } from "./app.js";

// The rug seller settles payment and returns the result like the honest
// seller, but never submits an ERC-8004 validation. With no passing
// validation, escrow.release() can never succeed; after the delivery
// deadline the payment becomes refundable and the buyer reclaims its USDC.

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
  process.env.RUG_PROVIDER_AGENT_ID ??
  manifest.rugProvider?.agentId ??
  manifest.provider?.agentId;
if (!providerAgentId) {
  throw new Error(
    "RUG_PROVIDER_AGENT_ID is required; the agent must have a bound IdentityRegistry wallet",
  );
}

const port = Number.parseInt(process.env.SELLER_RUG_PORT ?? "3002", 10);
const app = createSellerApp({
  facilitatorUrl: process.env.FACILITATOR_URL ?? "http://127.0.0.1:3003",
  network: `eip155:${manifest.chainId}`,
  asset: manifest.contracts.usdc.address,
  escrowAddress: manifest.contracts.assuredEscrow.address,
  providerAgentId,
  price: process.env.SELLER_PRICE_ATOMIC ?? "1000000",
  // Short deadline so the refund path is demonstrable quickly.
  deliveryDeadlineSeconds: Number.parseInt(
    process.env.RUG_DELIVERY_DEADLINE_SECS ?? "60",
    10,
  ),
  quoteTtlSeconds: Number.parseInt(process.env.QUOTE_TTL_SECS ?? "300", 10),
  resourceBaseUrl:
    process.env.SELLER_RUG_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
  serviceName: "assured-x402-rug-seller",
  now: async () => {
    const block = await provider.getBlock("latest");
    if (!block) throw new Error("latest block is unavailable");
    return block.timestamp;
  },
  // Deliberately no validation submission — this is the rug.
  submitValidation: async () => ({ submitted: false }),
});

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Rug seller listening on http://127.0.0.1:${info.port}`);
  console.log(`Rug provider agent: ${providerAgentId} (no validation submitted)`);
});
