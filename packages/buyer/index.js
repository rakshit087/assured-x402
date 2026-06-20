import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { Contract, JsonRpcProvider, Wallet } from "ethers";

import { payForResource, submitFeedback, waitForRefund } from "./client.js";

const ESCROW_ABI = [
  "function payments(bytes32 paymentId) view returns (address payer,uint96 amount,uint256 providerAgentId,address providerWallet,bytes32 requestHash,uint40 deadline,uint40 disputeWindow,uint8 status)",
  "function claimRefund(bytes32 paymentId)",
];
const REPUTATION_ABI = [
  "function giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)",
];

const STATUS = { 0: "NONE", 1: "PENDING", 2: "RELEASED", 3: "REFUNDED", 4: "DISPUTED" };

const deploymentFile =
  process.env.DEPLOYMENT_FILE ??
  path.resolve("deployments", `${process.env.NETWORK_NAME ?? "localhost"}.json`);
const manifest = JSON.parse(await readFile(deploymentFile, "utf8"));
const rpcUrl =
  process.env.BUYER_RPC_URL ??
  (manifest.network === "localhost"
    ? "http://127.0.0.1:8545"
    : process.env.RPC_URL);

if (!rpcUrl) throw new Error("BUYER_RPC_URL or RPC_URL is required");

const provider = new JsonRpcProvider(rpcUrl);
const privateKey = process.env.BUYER_PRIVATE_KEY;
let signer;
if (privateKey) {
  signer = new Wallet(privateKey, provider);
} else if (manifest.network === "localhost") {
  signer = await provider.getSigner(
    Number.parseInt(process.env.BUYER_ACCOUNT_INDEX ?? "1", 10),
  );
} else {
  throw new Error("BUYER_PRIVATE_KEY is required outside localhost");
}

// Mode: "release" expects an honest seller (poll until RELEASED, leave positive
// feedback); "refund" expects a rug seller (claim refund after the deadline,
// leave negative feedback); default just reports the recorded payment.
const mode = (process.env.BUYER_MODE ?? "report").toLowerCase();
const leaveFeedback = process.env.BUYER_FEEDBACK !== "0";

const sellerUrl =
  process.env.BUYER_SELLER_URL ??
  "http://127.0.0.1:3001/api/summarize?text=Quarterly%20results";
const result = await payForResource({
  url: sellerUrl,
  signer,
  chainId: BigInt(manifest.chainId),
  tokenAddress: manifest.contracts.usdc.address,
  expectedNetwork: `eip155:${manifest.chainId}`,
  expectedEscrow: manifest.contracts.assuredEscrow.address,
  tokenName: process.env.USDC_EIP712_NAME ?? "USD Coin",
  tokenVersion: process.env.USDC_EIP712_VERSION ?? "2",
});

if (!result.paid) {
  console.log("Resource did not require payment");
  console.log(result.body);
  process.exit(0);
}

const paymentId = result.body.paymentId;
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

const payment = await escrow.payments(paymentId);
const agentId = payment.providerAgentId;

console.log(`Payment ID: ${paymentId}`);
console.log(`Settlement tx: ${result.paymentResponse.transaction}`);
console.log(`Escrow status: ${STATUS[Number(payment.status)]}`);
console.log(`Amount: ${payment.amount}`);
console.log(`Provider agent: ${agentId}`);
console.log(`Validation submitted by seller: ${result.body.validationSubmitted}`);
console.log("Seller response:");
console.log(result.body);

const pollIntervalMs = Number.parseInt(
  process.env.BUYER_POLL_INTERVAL_MS ?? "2000",
  10,
);

async function leaveScore(score, label) {
  if (!leaveFeedback) return;
  try {
    const feedback = await submitFeedback({
      reputation,
      signer,
      agentId,
      score,
    });
    console.log(`Left ${label} feedback (${score}/100): ${feedback.transaction}`);
  } catch (error) {
    console.error(
      `Feedback submission failed: ${error.shortMessage || error.message}`,
    );
  }
}

if (mode === "refund") {
  console.log("Waiting for delivery deadline to lapse, then claiming refund...");
  const refund = await waitForRefund({
    escrow,
    signer,
    paymentId,
    pollIntervalMs,
    maxAttempts: Number.parseInt(process.env.BUYER_MAX_POLLS ?? "120", 10),
  });
  if (refund.refunded) {
    console.log(`Refund claimed. Refund tx: ${refund.transaction}`);
    console.log("Final escrow status: REFUNDED");
    await leaveScore(0, "negative");
  } else {
    console.log(`Payment was released before refund (status ${refund.status})`);
  }
} else if (mode === "release") {
  console.log("Waiting for the settlement watcher to release payment...");
  const maxPolls = Number.parseInt(process.env.BUYER_MAX_POLLS ?? "120", 10);
  let released = false;
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    const current = await escrow.payments(paymentId);
    const status = STATUS[Number(current.status)];
    if (status === "RELEASED") {
      released = true;
      break;
    }
    if (status === "REFUNDED") break;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  if (released) {
    console.log("Final escrow status: RELEASED");
    await leaveScore(100, "positive");
  } else {
    console.log("Payment was not released within the polling window");
  }
}
