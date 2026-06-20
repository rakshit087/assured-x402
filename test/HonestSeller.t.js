import { expect } from "chai";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";

import { createHonestSellerApp } from "../packages/seller/app.js";

const PAYMENT_ID = `0x${"11".repeat(32)}`;

describe("Honest x402 seller", function () {
  function createFixture({
    verifyResponse = { isValid: true, payer: "0x0000000000000000000000000000000000000004" },
    settleResponse = {
      success: true,
      transaction: `0x${"22".repeat(32)}`,
      network: "eip155:31337",
      payer: "0x0000000000000000000000000000000000000004",
      amount: "1000000",
    },
    submitValidation = async () => ({
      submitted: true,
      transaction: `0x${"55".repeat(32)}`,
    }),
  } = {}) {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      const body = url.endsWith("/verify") ? verifyResponse : settleResponse;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const app = createHonestSellerApp({
      facilitatorUrl: "http://facilitator.test",
      network: "eip155:31337",
      asset: "0x0000000000000000000000000000000000000001",
      escrowAddress: "0x0000000000000000000000000000000000000002",
      providerAgentId: "1",
      resourceBaseUrl: "http://seller.test",
      fetchImpl,
      submitValidation,
      now: () => 1_000,
      createId: () => PAYMENT_ID,
    });

    return { app, calls };
  }

  async function getQuote(app) {
    const response = await app.request("/api/summarize?text=Quarterly%20results");
    const required = decodePaymentRequiredHeader(
      response.headers.get("PAYMENT-REQUIRED"),
    );
    return { response, required };
  }

  function createPaymentPayload(required) {
    return {
      x402Version: 2,
      resource: required.resource,
      accepted: required.accepts[0],
      payload: {
        signature: `0x${"33".repeat(65)}`,
        authorization: {
          from: "0x0000000000000000000000000000000000000004",
          to: required.accepts[0].payTo,
          value: required.accepts[0].amount,
          validAfter: "999",
          validBefore: "1300",
          nonce: `0x${"44".repeat(32)}`,
        },
      },
    };
  }

  it("returns a standard x402 v2 payment requirement", async function () {
    const { app } = createFixture();
    const { response, required } = await getQuote(app);

    expect(response.status).to.equal(402);
    expect(required.x402Version).to.equal(2);
    expect(required.resource.url).to.equal(
      "http://seller.test/api/summarize?text=Quarterly%20results",
    );
    expect(required.accepts[0]).to.deep.include({
      scheme: "exact",
      network: "eip155:31337",
      amount: "1000000",
      payTo: "0x0000000000000000000000000000000000000002",
    });
    expect(required.accepts[0].extra).to.deep.include({
      paymentId: PAYMENT_ID,
      providerAgentId: "1",
      deadline: "4600",
    });
  });

  it("verifies, settles, and returns PAYMENT-RESPONSE", async function () {
    const { app, calls } = createFixture();
    const { required } = await getQuote(app);
    const paymentPayload = createPaymentPayload(required);

    const response = await app.request(
      "/api/summarize?text=Quarterly%20results",
      {
        headers: {
          "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(paymentPayload),
        },
      },
    );
    const body = await response.json();
    const paymentResponse = decodePaymentResponseHeader(
      response.headers.get("PAYMENT-RESPONSE"),
    );

    expect(response.status).to.equal(200);
    expect(body).to.include.keys("summary", "paymentId", "requestHash");
    expect(body.paymentId).to.equal(PAYMENT_ID);
    expect(body.validationSubmitted).to.equal(true);
    expect(body.validationTransaction).to.equal(`0x${"55".repeat(32)}`);
    expect(paymentResponse.success).to.equal(true);
    expect(calls.map((call) => call.url)).to.deep.equal([
      "http://facilitator.test/verify",
      "http://facilitator.test/settle",
    ]);
    expect(calls[0].body.paymentRequirements).to.deep.equal(
      required.accepts[0],
    );
  });

  it("delivers the paid result when validation submission is temporarily unavailable", async function () {
    const { app } = createFixture({
      submitValidation: async () => {
        throw new Error("validator RPC unavailable");
      },
    });
    const { required } = await getQuote(app);
    const paymentPayload = createPaymentPayload(required);

    const response = await app.request("/api/summarize", {
      headers: {
        "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(paymentPayload),
      },
    });
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body.validationSubmitted).to.equal(false);
    expect(body.validationError).to.equal("validator RPC unavailable");
  });

  it("rejects requirements modified by the buyer", async function () {
    const { app, calls } = createFixture();
    const { required } = await getQuote(app);
    const paymentPayload = createPaymentPayload(required);
    paymentPayload.accepted.amount = "1";

    const response = await app.request("/api/summarize", {
      headers: {
        "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(paymentPayload),
      },
    });

    expect(response.status).to.equal(402);
    expect(await response.json()).to.deep.equal({
      error: "payment_requirements_mismatch",
    });
    expect(calls).to.be.empty;
  });

  it("does not settle when facilitator verification fails", async function () {
    const { app, calls } = createFixture({
      verifyResponse: {
        isValid: false,
        invalidReason: "invalid_signature",
        invalidMessage: "signature mismatch",
      },
    });
    const { required } = await getQuote(app);
    const paymentPayload = createPaymentPayload(required);

    const response = await app.request("/api/summarize", {
      headers: {
        "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(paymentPayload),
      },
    });

    expect(response.status).to.equal(402);
    expect(await response.json()).to.deep.include({
      error: "payment_verification_failed",
      reason: "invalid_signature",
    });
    expect(calls).to.have.length(1);
  });
});
