import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { PaymentRequiredSchema } from "@x402/core/schemas";
import { getAddress, hexlify, randomBytes } from "ethers";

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
  createNonce = () => hexlify(randomBytes(32)),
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
    nonce: createNonce(),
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
        ? body.reason || body.error || body.message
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
