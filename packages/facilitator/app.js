import { PaymentPayloadSchema, PaymentRequirementsSchema } from "@x402/core/schemas";
import {
  AbiCoder,
  getAddress,
  keccak256,
  Signature,
  verifyTypedData,
} from "ethers";
import { Hono } from "hono";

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

const UINT40_MAX = (1n << 40n) - 1n;
const ZERO_BYTES32 = `0x${"00".repeat(32)}`;
const abiCoder = AbiCoder.defaultAbiCoder();

function escrowTermsNonce({
  paymentId,
  providerAgentId,
  requestHash,
  deadline,
}) {
  return keccak256(
    abiCoder.encode(
      ["bytes32", "uint256", "bytes32", "uint40"],
      [paymentId, providerAgentId, requestHash, deadline],
    ),
  );
}

class InvalidPaymentError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "InvalidPaymentError";
    this.reason = reason;
  }
}

function invalid(reason, message) {
  throw new InvalidPaymentError(reason, message);
}

function parseUint(value, field) {
  try {
    const parsed = BigInt(value);
    if (parsed < 0n) invalid("invalid_payload", `${field} must be non-negative`);
    return parsed;
  } catch (error) {
    if (error instanceof InvalidPaymentError) throw error;
    invalid("invalid_payload", `${field} must be an integer string`);
  }
}

function parseBytes32(value, field, { nonzero = false } = {}) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    invalid("invalid_payload", `${field} must be a bytes32 hex string`);
  }
  if (nonzero && value.toLowerCase() === ZERO_BYTES32) {
    invalid("invalid_payload", `${field} cannot be zero`);
  }
  return value;
}

function parseAddress(value, field) {
  try {
    return getAddress(value);
  } catch {
    invalid("invalid_payload", `${field} must be a valid EVM address`);
  }
}

function sameAddress(left, right) {
  return parseAddress(left, "address") === parseAddress(right, "address");
}

function assertSameRequirements(accepted, requirements) {
  for (const field of ["scheme", "network", "amount", "maxTimeoutSeconds"]) {
    if (accepted[field] !== requirements[field]) {
      invalid("requirements_mismatch", `paymentPayload.accepted.${field} does not match`);
    }
  }

  for (const field of ["asset", "payTo"]) {
    if (!sameAddress(accepted[field], requirements[field])) {
      invalid("requirements_mismatch", `paymentPayload.accepted.${field} does not match`);
    }
  }

  const acceptedMetadata = parseMetadata(accepted.extra);
  const requiredMetadata = parseMetadata(requirements.extra);
  for (const field of [
    "paymentId",
    "providerAgentId",
    "requestHash",
    "deadline",
  ]) {
    if (acceptedMetadata[field] !== requiredMetadata[field]) {
      invalid(
        "requirements_mismatch",
        `paymentPayload.accepted.extra.${field} does not match`,
      );
    }
  }

  return requiredMetadata;
}

function parseMetadata(extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
    invalid("invalid_metadata", "paymentRequirements.extra must be an object");
  }

  const paymentId = parseBytes32(extra.paymentId, "extra.paymentId", {
    nonzero: true,
  });
  const requestHash = parseBytes32(extra.requestHash, "extra.requestHash", {
    nonzero: true,
  });
  const providerAgentId = parseUint(
    extra.providerAgentId,
    "extra.providerAgentId",
  );
  const deadline = parseUint(extra.deadline, "extra.deadline");

  if (deadline > UINT40_MAX) {
    invalid("invalid_metadata", "extra.deadline exceeds uint40");
  }

  return { paymentId, providerAgentId, requestHash, deadline };
}

function parseRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    invalid("invalid_request", "request body must be a JSON object");
  }
  if (body.x402Version !== 2) {
    invalid("unsupported_version", "only x402Version 2 is supported");
  }

  const paymentPayloadResult = PaymentPayloadSchema.safeParse(body.paymentPayload);
  if (!paymentPayloadResult.success) {
    invalid("invalid_payload", "paymentPayload does not match the x402 schema");
  }

  const requirementsResult = PaymentRequirementsSchema.safeParse(
    body.paymentRequirements,
  );
  if (!requirementsResult.success) {
    invalid(
      "invalid_requirements",
      "paymentRequirements does not match the x402 schema",
    );
  }

  const paymentPayload = paymentPayloadResult.data;
  const paymentRequirements = requirementsResult.data;
  if (paymentPayload.x402Version !== 2) {
    invalid("unsupported_version", "payment payload must use x402Version 2");
  }

  return { paymentPayload, paymentRequirements };
}

function failure(error, payer) {
  if (error instanceof InvalidPaymentError) {
    return {
      isValid: false,
      invalidReason: error.reason,
      invalidMessage: error.message,
      ...(payer ? { payer } : {}),
    };
  }

  throw error;
}

export function createFacilitatorApp({
  escrow,
  token,
  signer,
  network,
  chainId,
  tokenName = "USD Coin",
  tokenVersion = "2",
}) {
  if (!escrow || !token || !signer || !network || chainId === undefined) {
    throw new Error("facilitator dependencies are incomplete");
  }

  const app = new Hono();

  async function verify(body) {
    let payer;

    try {
      const { paymentPayload, paymentRequirements } = parseRequest(body);
      if (paymentRequirements.scheme !== "exact") {
        invalid("unsupported_scheme", "only the exact scheme is supported");
      }
      if (paymentRequirements.network !== network) {
        invalid("unsupported_network", `expected network ${network}`);
      }

      const escrowAddress = await escrow.getAddress();
      const tokenAddress = await token.getAddress();
      if (!sameAddress(paymentRequirements.payTo, escrowAddress)) {
        invalid("invalid_pay_to", "paymentRequirements.payTo must be the escrow");
      }
      if (!sameAddress(paymentRequirements.asset, tokenAddress)) {
        invalid("invalid_asset", "paymentRequirements.asset is not supported");
      }

      const metadata = assertSameRequirements(
        paymentPayload.accepted,
        paymentRequirements,
      );

      const payload = paymentPayload.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        invalid("invalid_payload", "payment payload must be an object");
      }
      if (!payload.authorization || payload.permit2Authorization) {
        invalid("unsupported_payload", "only EIP-3009 authorization is supported");
      }
      if (typeof payload.signature !== "string") {
        invalid("invalid_signature", "payment signature is required");
      }

      const authorization = payload.authorization;
      payer = parseAddress(authorization.from, "authorization.from");
      const to = parseAddress(authorization.to, "authorization.to");
      const value = parseUint(authorization.value, "authorization.value");
      const validAfter = parseUint(
        authorization.validAfter,
        "authorization.validAfter",
      );
      const validBefore = parseUint(
        authorization.validBefore,
        "authorization.validBefore",
      );
      const nonce = parseBytes32(authorization.nonce, "authorization.nonce");
      const amount = parseUint(paymentRequirements.amount, "paymentRequirements.amount");
      if (to !== getAddress(escrowAddress)) {
        invalid("invalid_authorization_to", "authorization.to must be the escrow");
      }
      if (value === 0n || value !== amount) {
        invalid("invalid_authorization_value", "authorization value must equal amount");
      }
      if (nonce.toLowerCase() !== escrowTermsNonce(metadata).toLowerCase()) {
        invalid(
          "invalid_authorization_nonce",
          "authorization nonce is not bound to the escrow terms",
        );
      }

      const latestBlock = await signer.provider.getBlock("latest");
      if (!latestBlock) throw new Error("latest block is unavailable");
      const now = BigInt(latestBlock.timestamp);
      if (now <= validAfter) {
        invalid("authorization_not_yet_valid", "authorization is not yet valid");
      }
      if (now >= validBefore) {
        invalid("authorization_expired", "authorization has expired");
      }
      if (metadata.deadline <= now) {
        invalid("invalid_metadata", "escrow deadline must be in the future");
      }

      let signature;
      try {
        signature = Signature.from(payload.signature).serialized;
      } catch {
        invalid("invalid_signature", "payment signature is malformed");
      }

      const recovered = verifyTypedData(
        {
          name: tokenName,
          version: tokenVersion,
          chainId,
          verifyingContract: tokenAddress,
        },
        RECEIVE_WITH_AUTHORIZATION_TYPES,
        {
          from: payer,
          to,
          value,
          validAfter,
          validBefore,
          nonce,
        },
        signature,
      );
      if (getAddress(recovered) !== payer) {
        invalid("invalid_signature", "payment signature does not match payer");
      }

      if (await token.authorizationState(payer, nonce)) {
        invalid("authorization_used", "authorization nonce has already been used");
      }
      if ((await token.balanceOf(payer)) < value) {
        invalid("insufficient_funds", "payer token balance is too low");
      }

      const payment = await escrow.payments(metadata.paymentId);
      if (Number(payment.status) !== 0) {
        invalid("payment_id_used", "paymentId has already been recorded");
      }

      return {
        isValid: true,
        payer,
        extra: {
          paymentId: metadata.paymentId,
        },
        settlement: {
          authorization: {
            from: payer,
            to,
            value,
            validAfter,
            validBefore,
            nonce,
          },
          signature: Signature.from(signature),
          metadata,
          amount: value,
        },
      };
    } catch (error) {
      return failure(error, payer);
    }
  }

  app.get("/health", (c) =>
    c.json({ status: "ok", service: "assured-x402-facilitator", network }),
  );

  app.get("/supported", async (c) =>
    c.json({
      kinds: [{ x402Version: 2, scheme: "exact", network }],
      extensions: [],
      signers: { [network]: [await signer.getAddress()] },
    }),
  );

  app.post("/verify", async (c) => {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          isValid: false,
          invalidReason: "invalid_json",
          invalidMessage: "request body must contain valid JSON",
        },
        400,
      );
    }

    const result = await verify(body);
    const { settlement: _, ...response } = result;
    return c.json(response);
  });

  app.post("/settle", async (c) => {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          success: false,
          errorReason: "invalid_json",
          errorMessage: "request body must contain valid JSON",
          transaction: "",
          network,
        },
        400,
      );
    }

    const verification = await verify(body);
    if (!verification.isValid) {
      return c.json({
        success: false,
        errorReason: verification.invalidReason,
        errorMessage: verification.invalidMessage,
        payer: verification.payer,
        transaction: "",
        network,
      });
    }

    const { authorization, signature, metadata, amount } =
      verification.settlement;

    try {
      const transaction = await escrow.connect(signer).settleAndRecord(
        authorization.from,
        authorization.value,
        authorization.validAfter,
        authorization.validBefore,
        authorization.nonce,
        signature.v,
        signature.r,
        signature.s,
        metadata.paymentId,
        metadata.providerAgentId,
        metadata.requestHash,
        metadata.deadline,
      );
      const receipt = await transaction.wait();

      return c.json({
        success: true,
        payer: verification.payer,
        transaction: receipt.hash,
        network,
        amount: amount.toString(),
        extra: { paymentId: metadata.paymentId },
      });
    } catch (error) {
      console.error("settle failed", error);
      return c.json({
        success: false,
        errorReason: "settlement_failed",
        errorMessage:
          error.shortMessage || error.reason || "settlement transaction failed",
        payer: verification.payer,
        transaction: "",
        network,
      });
    }
  });

  app.onError((error, c) => {
    console.error(error);
    return c.json(
      {
        error: "internal_error",
        message: "facilitator request failed",
      },
      500,
    );
  });

  return app;
}
