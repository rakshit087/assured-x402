import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { serve } from "@hono/node-server";
import { Contract, JsonRpcProvider, Wallet } from "ethers";

import { createSettlementWatcher } from "./watcher.js";

const ESCROW_ABI = [
  "event Deposited(bytes32 indexed paymentId,address indexed payer,uint256 indexed providerAgentId,uint256 amount,bytes32 requestHash,uint40 deadline)",
  "function payments(bytes32 paymentId) view returns (address payer,uint96 amount,uint256 providerAgentId,address providerWallet,bytes32 requestHash,uint40 deadline,uint40 disputeWindow,uint8 status)",
  "function release(bytes32 paymentId)",
];
const VALIDATION_ABI = [
  "function isValidationComplete(bytes32 requestHash) view returns (bool)",
  "function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress,uint256 agentId,uint8 response,bytes32 responseHash,string tag,uint256 lastUpdate)",
];
const IDENTITY_ABI = [
  "function getAgentWallet(uint256 agentId) view returns (address)",
];
const TIER_LENS_ABI = [
  "function getTier(uint256 agentId) view returns (uint8)",
];
const REPUTATION_ABI = [
  "function getClients(uint256 agentId) view returns (address[])",
  "function getSummary(uint256 agentId,address[] clientAddresses,string tag1,string tag2) view returns (uint64 count,int128 summaryValue,uint8 summaryValueDecimals)",
];

const deploymentFile =
  process.env.DEPLOYMENT_FILE ??
  path.resolve("deployments", `${process.env.NETWORK_NAME ?? "localhost"}.json`);
const manifest = JSON.parse(await readFile(deploymentFile, "utf8"));
const rpcUrl =
  process.env.SETTLEMENT_RPC_URL ??
  (manifest.network === "localhost"
    ? "http://127.0.0.1:8545"
    : process.env.RPC_URL);
if (!rpcUrl) throw new Error("SETTLEMENT_RPC_URL or RPC_URL is required");

const provider = new JsonRpcProvider(rpcUrl);
const privateKey = process.env.SETTLEMENT_PRIVATE_KEY;
let signer;
if (privateKey) {
  signer = new Wallet(privateKey, provider);
} else if (manifest.network === "localhost") {
  signer = await provider.getSigner(
    Number.parseInt(process.env.SETTLEMENT_ACCOUNT_INDEX ?? "4", 10),
  );
} else {
  throw new Error("SETTLEMENT_PRIVATE_KEY is required outside localhost");
}

const escrow = new Contract(
  manifest.contracts.assuredEscrow.address,
  ESCROW_ABI,
  provider,
);
const validation = new Contract(
  manifest.contracts.validationRegistry.address,
  VALIDATION_ABI,
  provider,
);
const identity = new Contract(
  manifest.contracts.identityRegistry.address,
  IDENTITY_ABI,
  provider,
);
const tierLens = new Contract(
  manifest.contracts.reputationTierLens.address,
  TIER_LENS_ABI,
  provider,
);
const reputation = new Contract(
  manifest.contracts.reputationRegistry.address,
  REPUTATION_ABI,
  provider,
);
const deploymentReceipt = await provider.getTransactionReceipt(
  manifest.contracts.assuredEscrow.deploymentTransaction,
);
if (!deploymentReceipt) throw new Error("escrow deployment receipt not found");

const watcher = createSettlementWatcher({
  escrow,
  validation,
  signer,
  identity,
  tierLens,
  reputation,
  network: manifest.network,
  chainId: manifest.chainId,
  fromBlock: deploymentReceipt.blockNumber,
});
const pollInterval = Number.parseInt(process.env.POLL_INTERVAL_MS ?? "2000", 10);
const timer = setInterval(() => {
  watcher.sync().catch((error) => console.error("Settlement sync failed", error));
}, pollInterval);
timer.unref();
await watcher.sync();

const port = Number.parseInt(process.env.SETTLEMENT_PORT ?? "3004", 10);
serve({ fetch: watcher.app.fetch, port }, (info) => {
  console.log(`Settlement watcher listening on http://127.0.0.1:${info.port}`);
});
