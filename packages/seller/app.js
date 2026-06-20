import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import { PaymentPayloadSchema } from "@x402/core/schemas";
import { deepEqual } from "@x402/core/utils";
import { hexlify, keccak256, randomBytes, toUtf8Bytes } from "ethers";
import { Hono } from "hono";

const DEFAULT_SUMMARY =
  "Acme Corp reported strong quarterly revenue growth and improved operating margins.";

export function createSellerApp({
  facilitatorUrl,
  network,
  asset,
  escrowAddress,
  providerAgentId,
  price = "1000000",
  deliveryDeadlineSeconds = 3600,
  quoteTtlSeconds = 300,
  resourceBaseUrl = "http://127.0.0.1:3001",
  serviceName = "assured-x402-honest-seller",
  fetchImpl = fetch,
  submitValidation = async () => ({ submitted: false }),
  now = () => Math.floor(Date.now() / 1000),
  createId = () => hexlify(randomBytes(32)),
}) {
  if (
    !facilitatorUrl ||
    !network ||
    !asset ||
    !escrowAddress ||
    providerAgentId === undefined
  ) {
    throw new Error("seller dependencies are incomplete");
  }

  const app = new Hono();
  const quotes = new Map();

  function removeExpiredQuotes(timestamp) {
    for (const [paymentId, quote] of quotes) {
      if (quote.expiresAt <= timestamp) quotes.delete(paymentId);
    }
  }

  async function createQuote(resourceUrl) {
    const timestamp = await now();
    removeExpiredQuotes(timestamp);

    const paymentId = createId();
    const result = { summary: DEFAULT_SUMMARY };
    const requestHash = keccak256(
      toUtf8Bytes(`${paymentId}:${JSON.stringify(result)}`),
    );
    const deadline = timestamp + deliveryDeadlineSeconds;
    const requirements = {
      scheme: "exact",
      network,
      asset,
      amount: price,
      payTo: escrowAddress,
      maxTimeoutSeconds: quoteTtlSeconds,
      extra: {
        paymentId,
        providerAgentId: String(providerAgentId),
        requestHash,
        deadline: String(deadline),
      },
    };
    const paymentRequired = {
      x402Version: 2,
      error: "Payment required",
      resource: {
        url: resourceUrl,
        description: "Summarize supplied text",
        mimeType: "application/json",
      },
      accepts: [requirements],
    };

    quotes.set(paymentId, {
      requirements,
      result,
      expiresAt: timestamp + quoteTtlSeconds,
    });
    return paymentRequired;
  }

  async function callFacilitator(path, paymentPayload, paymentRequirements) {
    const response = await fetchImpl(`${facilitatorUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload,
        paymentRequirements,
      }),
    });
    if (!response.ok) {
      throw new Error(`facilitator ${path} returned HTTP ${response.status}`);
    }
    return response.json();
  }

  app.get("/health", (c) =>
    c.json({ status: "ok", service: serviceName, network }),
  );

  app.get("/api/summarize", async (c) => {
    const text = c.req.query("text")?.trim() || "Acme Corp quarterly report";
    const paymentHeader = c.req.header("PAYMENT-SIGNATURE");

    if (!paymentHeader) {
      const requestUrl = new URL(c.req.url);
      const resourceUrl = new URL(
        `${requestUrl.pathname}${requestUrl.search}`,
        resourceBaseUrl,
      );
      const paymentRequired = await createQuote(resourceUrl.toString());
      c.header(
        "PAYMENT-REQUIRED",
        encodePaymentRequiredHeader(paymentRequired),
      );
      return c.json(paymentRequired, 402);
    }

    let paymentPayload;
    try {
      paymentPayload = PaymentPayloadSchema.parse(
        decodePaymentSignatureHeader(paymentHeader),
      );
    } catch {
      return c.json({ error: "invalid_payment_header" }, 400);
    }

    const paymentId = paymentPayload.accepted?.extra?.paymentId;
    const quote = quotes.get(paymentId);
    if (!quote || quote.expiresAt <= (await now())) {
      return c.json({ error: "quote_not_found_or_expired" }, 402);
    }
    if (!deepEqual(paymentPayload.accepted, quote.requirements)) {
      return c.json({ error: "payment_requirements_mismatch" }, 402);
    }

    try {
      const verification = await callFacilitator(
        "/verify",
        paymentPayload,
        quote.requirements,
      );
      if (!verification.isValid) {
        return c.json(
          {
            error: "payment_verification_failed",
            reason: verification.invalidReason,
            message: verification.invalidMessage,
          },
          402,
        );
      }

      const settlement = await callFacilitator(
        "/settle",
        paymentPayload,
        quote.requirements,
      );
      if (!settlement.success) {
        return c.json(
          {
            error: "payment_settlement_failed",
            reason: settlement.errorReason,
            message: settlement.errorMessage,
          },
          402,
        );
      }

      quotes.delete(paymentId);
      let validation = { submitted: false };
      try {
        validation = await submitValidation({
          paymentId,
          providerAgentId: quote.requirements.extra.providerAgentId,
          requestHash: quote.requirements.extra.requestHash,
          result: quote.result,
        });
      } catch (error) {
        validation = {
          submitted: false,
          error: error.shortMessage || error.message,
        };
      }

      c.header("PAYMENT-RESPONSE", encodePaymentResponseHeader(settlement));
      return c.json({
        ...quote.result,
        paymentId,
        requestHash: quote.requirements.extra.requestHash,
        validationSubmitted: validation.submitted,
        ...(validation.transaction
          ? { validationTransaction: validation.transaction }
          : {}),
        ...(validation.error ? { validationError: validation.error } : {}),
      });
    } catch (error) {
      return c.json(
        {
          error: "facilitator_unavailable",
          message: error.message,
        },
        502,
      );
    }
  });

  return app;
}

// Backwards-compatible alias. The honest seller is just a seller that submits
// a passing validation; the rug seller is the same app with no validation.
export const createHonestSellerApp = createSellerApp;
