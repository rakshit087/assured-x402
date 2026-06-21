import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import dotenv from "dotenv";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  formatEther,
  formatUnits,
} from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ESCROW_ABI = [
  "function payments(bytes32 paymentId) view returns (address payer,uint96 amount,uint256 providerAgentId,address providerWallet,bytes32 requestHash,uint40 deadline,uint40 disputeWindow,uint8 status)",
  "function claimRefund(bytes32 paymentId)",
  "function release(bytes32 paymentId)",
];
const REPUTATION_ABI = [
  "function giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)",
];
const USDC_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

export const STATUS = {
  0: "NONE",
  1: "PENDING",
  2: "RELEASED",
  3: "REFUNDED",
  4: "DISPUTED",
};

// Load .env from cwd (user's project) then from the package dir, so local dev
// inside the monorepo still picks up the workspace .env automatically.
dotenv.config({ path: path.join(process.cwd(), ".env") });
dotenv.config({ path: path.join(__dirname, ".env") });

export const dashboardUrl =
  process.env.DASHBOARD_URL ?? "http://127.0.0.1:3000";
export const watcherUrl = process.env.WATCHER_URL ?? "http://127.0.0.1:3004";

// Resolve the deployment manifest. Priority:
//   1. DEPLOYMENT_FILE env var (absolute path)
//   2. deployments/<NETWORK_NAME>.json relative to cwd (monorepo dev)
//   3. GET <DASHBOARD_URL>/api/manifest (npm install / hosted use)
async function loadManifest() {
  if (process.env.DEPLOYMENT_FILE) {
    return JSON.parse(await readFile(process.env.DEPLOYMENT_FILE, "utf8"));
  }

  const localPath = path.join(
    process.cwd(),
    "deployments",
    `${process.env.NETWORK_NAME ?? "localhost"}.json`,
  );
  if (existsSync(localPath)) {
    return JSON.parse(await readFile(localPath, "utf8"));
  }

  // Installed via npm — fetch from the hosted dashboard.
  const url = `${dashboardUrl}/api/manifest`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(
      `Could not load deployment manifest. Set DEPLOYMENT_FILE or make sure DASHBOARD_URL (${dashboardUrl}) is reachable.`,
    );
  }
  return res.json();
}

let ready = null;

export function getContext() {
  if (ready) return ready;
  ready = (async () => {
    const manifest = await loadManifest();
    const isLocal = manifest.network === "localhost";
    const chainId = BigInt(manifest.chainId);

    const rpcUrl =
      process.env.MCP_RPC_URL ??
      process.env.CONSOLE_RPC_URL ??
      process.env.BUYER_RPC_URL ??
      (isLocal ? "http://127.0.0.1:8545" : null);
    if (!rpcUrl) {
      throw new Error(
        "MCP_RPC_URL is required — set it to your JSON-RPC endpoint (e.g. https://api.avax-test.network/ext/bc/C/rpc)",
      );
    }

    const provider = new JsonRpcProvider(rpcUrl);
    const privateKey =
      process.env.MCP_PRIVATE_KEY ?? process.env.BUYER_PRIVATE_KEY;
    let signer;
    if (privateKey) {
      signer = new Wallet(privateKey, provider);
    } else if (isLocal) {
      signer = await provider.getSigner(
        Number.parseInt(process.env.BUYER_ACCOUNT_INDEX ?? "1", 10),
      );
    } else {
      throw new Error(
        "MCP_PRIVATE_KEY is required — set it to the private key of the wallet that will pay for resources.",
      );
    }
    const buyerAddress = await signer.getAddress();

    const usdc = new Contract(
      manifest.contracts.usdc.address,
      USDC_ABI,
      provider,
    );
    const usdcDecimals = Number(await usdc.decimals());
    const escrow = new Contract(
      manifest.contracts.assuredEscrow.address,
      ESCROW_ABI,
      provider,
    );
    const reputation = new Contract(
      manifest.contracts.reputationRegistry.address,
      REPUTATION_ABI,
      provider,
    );

    return {
      manifest,
      isLocal,
      chainId,
      provider,
      signer,
      buyerAddress,
      usdc,
      usdcDecimals,
      escrow,
      reputation,
    };
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

export function fmtUsdc(raw, decimals) {
  return Number(formatUnits(raw ?? 0n, decimals));
}

export function fmtEther(raw) {
  return Number(formatEther(raw ?? 0n));
}
