import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { serve } from "@hono/node-server";
import { Contract, JsonRpcProvider, Wallet } from "ethers";

import { createFacilitatorApp } from "./app.js";

const ESCROW_ABI = [
  "function settleAndRecord(address from,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s,bytes32 paymentId,uint256 providerAgentId,bytes32 requestHash,uint40 deadline)",
  "function payments(bytes32 paymentId) view returns (address payer,uint96 amount,uint256 providerAgentId,address providerWallet,bytes32 requestHash,uint40 deadline,uint40 disputeWindow,uint8 status)",
];
const TOKEN_ABI = [
  "function authorizationState(address authorizer,bytes32 nonce) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
];

async function loadConfig() {
  const deploymentFile =
    process.env.DEPLOYMENT_FILE ??
    path.resolve("deployments", `${process.env.NETWORK_NAME ?? "localhost"}.json`);
  const manifest = JSON.parse(await readFile(deploymentFile, "utf8"));
  const rpcUrl =
    process.env.FACILITATOR_RPC_URL ??
    (manifest.network === "localhost"
      ? "http://127.0.0.1:8545"
      : process.env.RPC_URL);

  if (!rpcUrl) {
    throw new Error("FACILITATOR_RPC_URL or RPC_URL is required");
  }

  const provider = new JsonRpcProvider(rpcUrl);
  const privateKey =
    process.env.FACILITATOR_PRIVATE_KEY || process.env.PRIVATE_KEY;
  let signer;
  if (privateKey) {
    signer = new Wallet(privateKey, provider);
  } else if (manifest.network === "localhost") {
    signer = await provider.getSigner(
      Number.parseInt(process.env.FACILITATOR_ACCOUNT_INDEX ?? "2", 10),
    );
  } else {
    throw new Error("FACILITATOR_PRIVATE_KEY is required outside localhost");
  }

  const escrow = new Contract(
    manifest.contracts.assuredEscrow.address,
    ESCROW_ABI,
    provider,
  );
  const token = new Contract(
    manifest.contracts.usdc.address,
    TOKEN_ABI,
    provider,
  );

  return {
    escrow,
    token,
    signer,
    network: `eip155:${manifest.chainId}`,
    chainId: BigInt(manifest.chainId),
    tokenName: process.env.USDC_EIP712_NAME ?? "USD Coin",
    tokenVersion: process.env.USDC_EIP712_VERSION ?? "2",
  };
}

const port = Number.parseInt(process.env.FACILITATOR_PORT ?? "3003", 10);
const app = createFacilitatorApp(await loadConfig());

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Facilitator listening on http://127.0.0.1:${info.port}`);
});
