import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { serve } from "@hono/node-server";
import { Contract, JsonRpcProvider, Wallet, keccak256, toUtf8Bytes } from "ethers";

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
const sellerPrivateKey = process.env.SELLER_PRIVATE_KEY;
let sellerSigner;
if (sellerPrivateKey) {
  sellerSigner = new Wallet(sellerPrivateKey, provider);
} else if (manifest.network === "localhost") {
  sellerSigner = await provider.getSigner(
    Number.parseInt(process.env.SELLER_ACCOUNT_INDEX ?? "3", 10),
  );
} else {
  throw new Error("SELLER_PRIVATE_KEY is required outside localhost");
}
const validation = new Contract(
  manifest.contracts.validationRegistry.address,
  [
    "function validationRequest(address validatorAddress,uint256 agentId,string requestURI,bytes32 requestHash)",
    "function validationResponse(bytes32 requestHash,uint8 response,string responseURI,bytes32 responseHash,string tag)",
    "function isValidationComplete(bytes32 requestHash) view returns (bool)",
  ],
  sellerSigner,
);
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
  submitValidation: async ({ providerAgentId, requestHash, result }) => {
    if (await validation.isValidationComplete(requestHash)) {
      return { submitted: true };
    }

    const validatorAddress = await sellerSigner.getAddress();
    const requestTransaction = await validation.validationRequest(
      validatorAddress,
      providerAgentId,
      "",
      requestHash,
    );
    await requestTransaction.wait();
    const responseTransaction = await validation.validationResponse(
      requestHash,
      100,
      "",
      keccak256(toUtf8Bytes(JSON.stringify(result))),
      "assured-delivery",
    );
    const receipt = await responseTransaction.wait();
    return { submitted: true, transaction: receipt.hash };
  },
});

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Honest seller listening on http://127.0.0.1:${info.port}`);
  console.log(`Provider agent: ${providerAgentId}`);
});
