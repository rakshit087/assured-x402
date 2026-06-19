import "dotenv/config";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { Contract, JsonRpcProvider, Wallet } from "ethers";

import { payForResource } from "./client.js";

const ESCROW_ABI = [
  "function payments(bytes32 paymentId) view returns (address payer,uint96 amount,uint256 providerAgentId,address providerWallet,bytes32 requestHash,uint40 deadline,uint40 disputeWindow,uint8 status)",
];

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
const payment = await escrow.payments(paymentId);

console.log(`Payment ID: ${paymentId}`);
console.log(`Settlement tx: ${result.paymentResponse.transaction}`);
console.log(`Escrow status: ${payment.status} (1=PENDING)`);
console.log(`Amount: ${payment.amount}`);
console.log("Seller response:");
console.log(result.body);
