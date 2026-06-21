import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { PaymentRequiredSchema } from "@x402/core/schemas";
import { AbiCoder, getAddress, keccak256 } from "ethers";

const RECEIVE_WITH_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};
const abiCoder = AbiCoder.defaultAbiCoder();

function escrowTermsNonce(extra) {
  return keccak256(
    abiCoder.encode(
      ["bytes32", "uint256", "bytes32", "uint40"],
      [
        extra.paymentId,
        extra.providerAgentId,
        extra.requestHash,
        extra.deadline,
      ],
    ),
  );
}

function sameAddress(left, right) {
  try {
    return getAddress(left) === getAddress(right);
  } catch {
    return false;
  }
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function latestTimestamp(signer) {
  if (signer.provider) {
    const block = await signer.provider.getBlock("latest");
    if (block) return block.timestamp;
  }
  return Math.floor(Date.now() / 1000);
}

export async function payForResource({
  url,
  signer,
  chainId,
  tokenAddress,
  expectedNetwork,
  expectedEscrow,
  tokenName = "USD Coin",
  tokenVersion = "2",
  fetchImpl = fetch,
  requestInit = {},
}) {
  if (!url || !signer || chainId === undefined || !tokenAddress) {
    throw new Error("buyer dependencies are incomplete");
  }

  const initialResponse = await fetchImpl(url, requestInit);
  if (initialResponse.status !== 402) {
    return {
      paid: false,
      response: initialResponse,
      body: await readJson(initialResponse),
    };
  }

  const requiredHeader = initialResponse.headers.get("PAYMENT-REQUIRED");
  if (!requiredHeader) {
    throw new Error("seller returned 402 without PAYMENT-REQUIRED");
  }

  let paymentRequired;
  try {
    paymentRequired = PaymentRequiredSchema.parse(
      decodePaymentRequiredHeader(requiredHeader),
    );
  } catch {
    throw new Error("seller returned an invalid PAYMENT-REQUIRED header");
  }
  if (paymentRequired.x402Version !== 2) {
    throw new Error("seller does not support x402 v2");
  }

  const accepted = paymentRequired.accepts.find(
    (requirement) =>
      requirement.scheme === "exact" &&
      (!expectedNetwork || requirement.network === expectedNetwork) &&
      sameAddress(requirement.asset, tokenAddress) &&
      (!expectedEscrow || sameAddress(requirement.payTo, expectedEscrow)),
  );
  if (!accepted) {
    throw new Error("seller did not offer a supported escrow payment");
  }
  if (BigInt(accepted.amount) <= 0n) {
    throw new Error("seller offered an invalid payment amount");
  }

  const from = await signer.getAddress();
  const now = await latestTimestamp(signer);
  const authorization = {
    from,
    to: accepted.payTo,
    value: accepted.amount,
    validAfter: String(Math.max(0, now - 1)),
    validBefore: String(now + accepted.maxTimeoutSeconds),
    nonce: escrowTermsNonce(accepted.extra),
  };
  const signature = await signer.signTypedData(
    {
      name: tokenName,
      version: tokenVersion,
      chainId,
      verifyingContract: tokenAddress,
    },
    RECEIVE_WITH_AUTHORIZATION_TYPES,
    authorization,
  );
  const paymentPayload = {
    x402Version: 2,
    resource: paymentRequired.resource,
    accepted,
    payload: {
      signature,
      authorization,
    },
  };

  const headers = new Headers(requestInit.headers);
  headers.set(
    "PAYMENT-SIGNATURE",
    encodePaymentSignatureHeader(paymentPayload),
  );
  const paidResponse = await fetchImpl(url, {
    ...requestInit,
    headers,
  });
  const body = await readJson(paidResponse);

  if (!paidResponse.ok) {
    const reason =
      body && typeof body === "object"
        ? [body.reason || body.error, body.message]
            .filter(Boolean)
            .join(" — ")
        : body;
    throw new Error(
      `paid request failed with HTTP ${paidResponse.status}${
        reason ? `: ${reason}` : ""
      }`,
    );
  }

  const responseHeader = paidResponse.headers.get("PAYMENT-RESPONSE");
  if (!responseHeader) {
    throw new Error("seller returned success without PAYMENT-RESPONSE");
  }

  let paymentResponse;
  try {
    paymentResponse = decodePaymentResponseHeader(responseHeader);
  } catch {
    throw new Error("seller returned an invalid PAYMENT-RESPONSE header");
  }
  if (!paymentResponse.success) {
    throw new Error(
      `settlement failed: ${
        paymentResponse.errorReason || paymentResponse.errorMessage || "unknown"
      }`,
    );
  }

  return {
    paid: true,
    response: paidResponse,
    body,
    paymentRequired,
    paymentPayload,
    paymentResponse,
  };
}

const PAYMENT_STATUS = {
  0: "NONE",
  1: "PENDING",
  2: "RELEASED",
  3: "REFUNDED",
  4: "DISPUTED",
};

const ZERO_HASH =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function latestBlockTimestamp(escrow) {
  const block = await escrow.runner?.provider?.getBlock("latest");
  if (block) return block.timestamp;
  return Math.floor(Date.now() / 1000);
}

/**
 * Polls escrow state until a payment can be refunded, then submits the
 * permissionless claimRefund. Funds always return to the original payer,
 * regardless of who triggers the call.
 */
export async function waitForRefund({
  escrow,
  signer,
  paymentId,
  pollIntervalMs = 2000,
  maxAttempts = 60,
  sleepImpl = sleep,
}) {
  if (!escrow || !signer || !paymentId) {
    throw new Error("refund dependencies are incomplete");
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const payment = await escrow.payments(paymentId);
    const status = PAYMENT_STATUS[Number(payment.status)] ?? "UNKNOWN";

    if (status === "REFUNDED") {
      return { refunded: true, status, amount: payment.amount.toString() };
    }
    if (status === "RELEASED") {
      return { refunded: false, released: true, status };
    }

    const timestamp = await latestBlockTimestamp(escrow);
    if (status === "PENDING" && timestamp > Number(payment.deadline)) {
      const transaction = await escrow
        .connect(signer)
        .claimRefund(paymentId);
      const receipt = await transaction.wait();
      return {
        refunded: true,
        status: "REFUNDED",
        amount: payment.amount.toString(),
        transaction: receipt.hash,
      };
    }

    await sleepImpl(pollIntervalMs);
  }

  throw new Error("refund did not become claimable within the polling window");
}

/**
 * Submits ERC-8004 reputation feedback for a provider agent. The tier lens
 * reads "starred" feedback, so successful deliveries use a high score and
 * refunds use a low score. The provider cannot rate itself (registry rejects
 * self-feedback), so the buyer signer must be a distinct wallet.
 */
export async function submitFeedback({
  reputation,
  signer,
  agentId,
  score,
  tag = "starred",
  endpoint = "",
  feedbackURI = "",
  feedbackHash = ZERO_HASH,
}) {
  if (!reputation || !signer || agentId === undefined || score === undefined) {
    throw new Error("feedback dependencies are incomplete");
  }

  const transaction = await reputation
    .connect(signer)
    .giveFeedback(
      agentId,
      BigInt(score),
      0,
      tag,
      "",
      endpoint,
      feedbackURI,
      feedbackHash,
    );
  const receipt = await transaction.wait();
  return { submitted: true, transaction: receipt.hash, score: Number(score) };
}
