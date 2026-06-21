import "server-only";

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import dotenv from "dotenv";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  formatEther,
  formatUnits,
} from "ethers";

// ---------------------------------------------------------------------------
// Server-side buyer console. This is the agent-console backend ported into the
// Next.js app: it holds the buyer signer, talks to the escrow / reputation
// contracts, and exposes the wallet + provider marketplace. It is initialised
// lazily (on first request) so `next build` never tries to open an RPC socket.
// ---------------------------------------------------------------------------

const ESCROW_ABI = [
  "function payments(bytes32 paymentId) view returns (address payer,uint96 amount,uint256 providerAgentId,address providerWallet,bytes32 requestHash,uint40 deadline,uint40 disputeWindow,uint8 status)",
  "function claimRefund(bytes32 paymentId)",
];
const REPUTATION_ABI = [
  "function giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)",
];
const IDENTITY_ABI = [
  "function register(string agentURI) returns (uint256 agentId)",
  "function setAgentWallet(uint256 agentId,address newWallet,uint256 deadline,bytes signature)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function totalAgents() view returns (uint256)",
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

// --- repo root / env ----------------------------------------------------------
// pnpm runs scripts with cwd = package dir, so walk up to the workspace root to
// find the shared .env and deployments/ directory.
function findRepoRoot() {
  let dir = process.cwd();
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

const repoRoot = findRepoRoot();
dotenv.config({ path: path.join(repoRoot, ".env") });

export const watcherUrl = process.env.WATCHER_URL ?? "http://127.0.0.1:3004";

let ready = null;

// Initialise once and cache the promise so concurrent requests share a single
// signer + contract set.
function init() {
  if (ready) return ready;
  ready = (async () => {
    const deploymentFile =
      process.env.DEPLOYMENT_FILE ??
      path.join(
        repoRoot,
        "deployments",
        `${process.env.NETWORK_NAME ?? "localhost"}.json`,
      );
    const manifest = JSON.parse(await readFile(deploymentFile, "utf8"));
    const isLocal = manifest.network === "localhost";
    const chainId = BigInt(manifest.chainId);

    const rpcUrl =
      process.env.CONSOLE_RPC_URL ??
      process.env.BUYER_RPC_URL ??
      (isLocal ? "http://127.0.0.1:8545" : process.env.RPC_URL);
    if (!rpcUrl) throw new Error("CONSOLE_RPC_URL or RPC_URL is required");

    // On localhost the dispute window and rug deadline are fast-forwarded
    // through the Hardhat RPC so the demo plays out in seconds.
    const autoAdvance = isLocal && process.env.CONSOLE_AUTO_ADVANCE !== "0";

    const provider = new JsonRpcProvider(rpcUrl);
    const privateKey = process.env.BUYER_PRIVATE_KEY;
    let signer;
    if (privateKey) {
      signer = new Wallet(privateKey, provider);
    } else if (isLocal) {
      signer = await provider.getSigner(
        Number.parseInt(process.env.BUYER_ACCOUNT_INDEX ?? "1", 10),
      );
    } else {
      throw new Error("BUYER_PRIVATE_KEY is required outside localhost");
    }
    const buyerAddress = await signer.getAddress();

    const usdc = new Contract(manifest.contracts.usdc.address, USDC_ABI, provider);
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
    const identity = new Contract(
      manifest.contracts.identityRegistry.address,
      IDENTITY_ABI,
      provider,
    );

    // Both providers advertise the same service and look identical from the
    // outside — only their on-chain behaviour differs.
    const TEXT = encodeURIComponent(
      process.env.CONSOLE_REQUEST_TEXT ?? "Quarterly results",
    );
    const providers = [
      {
        id: "honest",
        name: process.env.HONEST_NAME ?? "TrustedSummaries",
        agentId: String(manifest.provider?.agentId ?? "1"),
        blurb: "AI document summarization · delivers + self-validates on ERC-8004",
        url:
          process.env.HONEST_URL ??
          `http://127.0.0.1:3001/api/summarize?text=${TEXT}`,
      },
      {
        id: "rug",
        name: process.env.RUG_NAME ?? "QuickSummary",
        agentId: String(manifest.rugProvider?.agentId ?? "2"),
        blurb: "AI document summarization · cheap and fast",
        url:
          process.env.RUG_URL ?? `http://127.0.0.1:3002/api/summarize?text=${TEXT}`,
      },
    ];

    return {
      manifest,
      isLocal,
      chainId,
      autoAdvance,
      provider,
      signer,
      buyerAddress,
      usdc,
      usdcDecimals,
      escrow,
      reputation,
      identity,
      builtinProviders: providers,
    };
  })().catch((error) => {
    ready = null; // allow a retry on the next request
    throw error;
  });
  return ready;
}

export function getConsole() {
  return init();
}

// Built-in demo providers plus every user-published catalog agent. Read fresh
// each call so newly published agents appear without restarting the app.
export async function getProviders(ctx) {
  const { catalogToProvider, readCatalog } = await import("./catalog.js");
  const published = (await readCatalog()).map(catalogToProvider);
  return [...ctx.builtinProviders, ...published];
}

export async function getProviderById(ctx, id) {
  return (await getProviders(ctx)).find((p) => p.id === id) ?? null;
}

// --- helpers ------------------------------------------------------------------

export function fmtUsdc(raw, decimals) {
  return Number(formatUnits(raw ?? 0n, decimals));
}

export async function readWallet(ctx) {
  const [usdcRaw, avaxRaw] = await Promise.all([
    ctx.usdc.balanceOf(ctx.buyerAddress),
    ctx.provider.getBalance(ctx.buyerAddress),
  ]);
  return {
    address: ctx.buyerAddress,
    usdc: {
      raw: usdcRaw.toString(),
      formatted: fmtUsdc(usdcRaw, ctx.usdcDecimals),
    },
    avax: { raw: avaxRaw.toString(), formatted: Number(formatEther(avaxRaw)) },
  };
}

export async function watcherAgents() {
  try {
    const res = await fetch(`${watcherUrl}/agents`, { cache: "no-store" });
    if (!res.ok) return new Map();
    const data = await res.json();
    return new Map(
      (data.agents ?? []).map((a) => [String(a.providerAgentId), a]),
    );
  } catch {
    return new Map();
  }
}

export async function watcherPayment(paymentId) {
  try {
    const res = await fetch(`${watcherUrl}/payments`, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.payments ?? []).find((p) => p.paymentId === paymentId) ?? null;
  } catch {
    return null;
  }
}

// Probe a seller's 402 quote to confirm it is online and read its live price.
export async function probeProvider(ctx, p) {
  try {
    const res = await fetch(p.url, {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    if (res.status === 402) {
      const body = await res.json().catch(() => null);
      const amount = body?.accepts?.[0]?.amount;
      return {
        online: true,
        price: amount ? fmtUsdc(BigInt(amount), ctx.usdcDecimals) : null,
      };
    }
    return { online: res.ok, price: null };
  } catch {
    return { online: false, price: null };
  }
}

export async function chainNow(ctx) {
  const block = await ctx.provider.getBlock("latest");
  return block ? block.timestamp : Math.floor(Date.now() / 1000);
}

export async function advanceTime(ctx, seconds) {
  if (seconds <= 0) return;
  await ctx.provider.send("evm_increaseTime", [Math.ceil(seconds)]);
  await ctx.provider.send("evm_mine", []);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
