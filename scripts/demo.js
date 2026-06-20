import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { Contract, JsonRpcProvider } from "ethers";

import {
  payForResource,
  submitFeedback,
  waitForRefund,
} from "../packages/buyer/client.js";

// Deterministic local demo. Assumes `pnpm run node`, `pnpm run deploy:local`
// and `pnpm run services` are already running. Drives both lifecycle paths:
//   honest seller  → validation → dispute window → RELEASED → positive feedback
//   rug seller     → no validation → deadline → REFUNDED → negative feedback
// Time is advanced through the Hardhat RPC so the demo finishes in seconds.

const ESCROW_ABI = [
  "function payments(bytes32 paymentId) view returns (address payer,uint96 amount,uint256 providerAgentId,address providerWallet,bytes32 requestHash,uint40 deadline,uint40 disputeWindow,uint8 status)",
  "function claimRefund(bytes32 paymentId)",
];
const REPUTATION_ABI = [
  "function giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)",
];
const STATUS = { 0: "NONE", 1: "PENDING", 2: "RELEASED", 3: "REFUNDED", 4: "DISPUTED" };

const manifestPath = path.resolve("deployments", "localhost.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest.network !== "localhost") {
  throw new Error("demo script only targets the local Hardhat network");
}

const provider = new JsonRpcProvider("http://127.0.0.1:8545");
const buyer = await provider.getSigner(
  Number.parseInt(process.env.BUYER_ACCOUNT_INDEX ?? "1", 10),
);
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

const chainId = BigInt(manifest.chainId);
const tokenAddress = manifest.contracts.usdc.address;
const expectedNetwork = `eip155:${manifest.chainId}`;
const expectedEscrow = manifest.contracts.assuredEscrow.address;

const honestUrl =
  process.env.DEMO_HONEST_URL ??
  "http://127.0.0.1:3001/api/summarize?text=Quarterly%20results";
const rugUrl =
  process.env.DEMO_RUG_URL ??
  "http://127.0.0.1:3002/api/summarize?text=Quarterly%20results";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function advanceTime(seconds) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

async function pay(url, label) {
  console.log(`\n— ${label}: requesting and paying —`);
  const result = await payForResource({
    url,
    signer: buyer,
    chainId,
    tokenAddress,
    expectedNetwork,
    expectedEscrow,
  });
  if (!result.paid) throw new Error(`${label}: resource did not require payment`);
  const paymentId = result.body.paymentId;
  console.log(`  paymentId      ${paymentId}`);
  console.log(`  settlement tx  ${result.paymentResponse.transaction}`);
  console.log(`  validation     ${result.body.validationSubmitted ? "submitted" : "NOT submitted"}`);
  return paymentId;
}

async function waitForStatus(paymentId, target, attempts = 30) {
  for (let i = 0; i < attempts; i += 1) {
    const status = STATUS[Number((await escrow.payments(paymentId)).status)];
    if (status === target) return status;
    await sleep(1000);
  }
  throw new Error(`payment did not reach ${target} in time`);
}

async function feedback(agentId, score, label) {
  const f = await submitFeedback({ reputation, signer: buyer, agentId, score });
  console.log(`  ${label} feedback (${score}/100) → ${f.transaction}`);
}

// 1) Honest path
const honestPaymentId = await pay(honestUrl, "Honest seller");
const honestAgent = (await escrow.payments(honestPaymentId)).providerAgentId;
console.log("  advancing chain past the dispute window (1h)…");
await advanceTime(3601);
console.log("  waiting for the settlement watcher to release…");
await waitForStatus(honestPaymentId, "RELEASED");
console.log("  status RELEASED ✓");
await feedback(honestAgent, 100, "positive");

// 2) Rug path
const rugPaymentId = await pay(rugUrl, "Rug seller");
const rugAgent = (await escrow.payments(rugPaymentId)).providerAgentId;
console.log("  advancing chain past the delivery deadline…");
await advanceTime(120);
console.log("  claiming refund (permissionless, returns to payer)…");
const refund = await waitForRefund({
  escrow,
  signer: buyer,
  paymentId: rugPaymentId,
  pollIntervalMs: 500,
  maxAttempts: 30,
});
console.log(`  status REFUNDED ✓  refund tx ${refund.transaction}`);
await feedback(rugAgent, 0, "negative");

console.log("\nDemo complete. Open the explorer to see both lifecycle paths.");
process.exit(0);
