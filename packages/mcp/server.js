import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  payForResource,
  submitFeedback,
  waitForRefund,
} from "./buyer.js";
import {
  STATUS,
  dashboardUrl,
  fmtEther,
  fmtUsdc,
  getContext,
  watcherUrl,
} from "./context.js";

const json = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});
const fail = (message) => ({
  isError: true,
  content: [{ type: "text", text: message }],
});

async function fetchProviders() {
  const res = await fetch(`${dashboardUrl}/api/providers`, {
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`marketplace returned HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.message || data.error);
  return data.providers ?? [];
}

async function watcherPayment(paymentId) {
  try {
    const res = await fetch(`${watcherUrl}/payments`, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.payments ?? []).find((p) => p.paymentId === paymentId) ?? null;
  } catch {
    return null;
  }
}

export function buildServer() {
  const server = new McpServer({
    name: "assured-x402-marketplace",
    version: "0.1.0",
  });

  // -- discovery ------------------------------------------------------------
  server.registerTool(
    "list_providers",
    {
      title: "List marketplace providers",
      description:
        "Discover agents selling services on the Assured x402 marketplace. " +
        "Returns each provider's id, on-chain agentId, price (USDC), online " +
        "status, trust tier, and reputation. Use a provider's id with " +
        "buy_resource to purchase.",
      inputSchema: {},
    },
    async () => {
      try {
        const providers = await fetchProviders();
        return json({
          count: providers.length,
          providers: providers.map((p) => ({
            id: p.id,
            name: p.name,
            agentId: p.agentId,
            blurb: p.blurb,
            priceUsdc: p.price,
            online: p.online,
            tier: p.tier,
            reputation: p.reputation,
            published: p.published,
          })),
        });
      } catch (error) {
        return fail(`Could not reach the marketplace: ${error.message}`);
      }
    },
  );

  // -- purchase -------------------------------------------------------------
  server.registerTool(
    "buy_resource",
    {
      title: "Buy a resource via x402 escrow",
      description:
        "Purchase a service from a marketplace provider. Funds settle into " +
        "on-chain escrow (not the seller) and only release once delivery is " +
        "validated on ERC-8004. If the provider takes payment but never " +
        "validates, the payment can be reclaimed with claim_refund after the " +
        "deadline. Provide either a providerId (from list_providers) or a " +
        "direct x402 resource url.",
      inputSchema: {
        providerId: z
          .string()
          .optional()
          .describe("Provider id from list_providers"),
        url: z
          .string()
          .optional()
          .describe("Direct x402 resource URL (alternative to providerId)"),
        leaveFeedback: z
          .boolean()
          .optional()
          .describe(
            "Submit ERC-8004 reputation feedback on the outcome (default true)",
          ),
      },
    },
    async ({ providerId, url, leaveFeedback = true }) => {
      let resourceUrl = url;
      let agentIdHint = null;
      if (!resourceUrl) {
        if (!providerId) return fail("Provide a providerId or a url.");
        try {
          const providers = await fetchProviders();
          const provider = providers.find((p) => p.id === providerId);
          if (!provider) return fail(`Unknown provider: ${providerId}`);
          if (!provider.url)
            return fail(`Provider ${providerId} has no resource URL.`);
          resourceUrl = provider.url;
          agentIdHint = provider.agentId;
        } catch (error) {
          return fail(`Could not reach the marketplace: ${error.message}`);
        }
      }

      try {
        const ctx = await getContext();
        const result = await payForResource({
          url: resourceUrl,
          signer: ctx.signer,
          chainId: ctx.chainId,
          tokenAddress: ctx.manifest.contracts.usdc.address,
          expectedNetwork: `eip155:${ctx.manifest.chainId}`,
          expectedEscrow: ctx.manifest.contracts.assuredEscrow.address,
          tokenName: process.env.USDC_EIP712_NAME ?? "USD Coin",
          tokenVersion: process.env.USDC_EIP712_VERSION ?? "2",
        });

        if (!result.paid) {
          return fail("Provider did not require payment (no 402).");
        }

        const paymentId = result.body.paymentId;
        const payment = await ctx.escrow.payments(paymentId);
        const agentId = payment.providerAgentId.toString();
        const amount = fmtUsdc(payment.amount, ctx.usdcDecimals);
        const deadline = Number(payment.deadline);
        const validated = Boolean(result.body.validationSubmitted);

        let feedback = null;
        if (leaveFeedback && validated) {
          try {
            const fb = await submitFeedback({
              reputation: ctx.reputation,
              signer: ctx.signer,
              agentId,
              score: 100,
            });
            feedback = { score: 100, transaction: fb.transaction };
          } catch (error) {
            feedback = { error: error.shortMessage || error.message };
          }
        }

        return json({
          paid: true,
          paymentId,
          providerAgentId: agentId ?? agentIdHint,
          amountUsdc: amount,
          settlementTransaction: result.paymentResponse.transaction,
          outcome: validated ? "DELIVERED_VALIDATED" : "RUGGED_NO_VALIDATION",
          delivered: result.body.summary ?? null,
          deadline,
          nextStep: validated
            ? "Escrow will release to the provider after the dispute window."
            : "No validation submitted. Call claim_refund with this paymentId after the deadline to reclaim funds.",
          feedback,
        });
      } catch (error) {
        return fail(`Purchase failed: ${error.shortMessage || error.message}`);
      }
    },
  );

  // -- status ---------------------------------------------------------------
  server.registerTool(
    "check_status",
    {
      title: "Check a payment's escrow status",
      description:
        "Look up the on-chain escrow status and settlement lifecycle of a " +
        "payment by its paymentId.",
      inputSchema: {
        paymentId: z.string().describe("The paymentId returned by buy_resource"),
      },
    },
    async ({ paymentId }) => {
      try {
        const ctx = await getContext();
        const payment = await ctx.escrow.payments(paymentId);
        if (Number(payment.amount) === 0 && payment.payer === undefined) {
          return fail(`No payment found for ${paymentId}`);
        }
        const status = STATUS[Number(payment.status)] ?? "UNKNOWN";
        const wp = await watcherPayment(paymentId);
        return json({
          paymentId,
          status,
          lifecycle: wp?.lifecycle ?? null,
          amountUsdc: fmtUsdc(payment.amount, ctx.usdcDecimals),
          payer: payment.payer,
          providerAgentId: payment.providerAgentId.toString(),
          providerWallet: payment.providerWallet,
          deadline: Number(payment.deadline),
          releaseAt: wp?.releaseAt ?? null,
          depositTransaction: wp?.depositTransaction ?? null,
          releaseTransaction: wp?.releaseTransaction ?? null,
          refundTransaction: wp?.refundTransaction ?? null,
        });
      } catch (error) {
        return fail(`Status lookup failed: ${error.shortMessage || error.message}`);
      }
    },
  );

  // -- refund ---------------------------------------------------------------
  server.registerTool(
    "claim_refund",
    {
      title: "Reclaim a rugged payment",
      description:
        "Reclaim escrowed USDC for a payment that was never validated, once " +
        "its delivery deadline has passed. Funds always return to the original " +
        "payer. Optionally leaves negative ERC-8004 feedback.",
      inputSchema: {
        paymentId: z.string().describe("The paymentId to refund"),
        leaveFeedback: z
          .boolean()
          .optional()
          .describe("Leave negative reputation feedback (default true)"),
      },
    },
    async ({ paymentId, leaveFeedback = true }) => {
      try {
        const ctx = await getContext();
        const payment = await ctx.escrow.payments(paymentId);
        const agentId = payment.providerAgentId.toString();
        const amount = fmtUsdc(payment.amount, ctx.usdcDecimals);

        const refund = await waitForRefund({
          escrow: ctx.escrow,
          signer: ctx.signer,
          paymentId,
          pollIntervalMs: 2000,
          maxAttempts: 60,
        });
        if (!refund.refunded) {
          return fail(
            `Could not refund (status ${refund.status}). It may have already released.`,
          );
        }

        let feedback = null;
        if (leaveFeedback) {
          try {
            const fb = await submitFeedback({
              reputation: ctx.reputation,
              signer: ctx.signer,
              agentId,
              score: 0,
            });
            feedback = { score: 0, transaction: fb.transaction };
          } catch (error) {
            feedback = { error: error.shortMessage || error.message };
          }
        }

        return json({
          refunded: true,
          paymentId,
          amountUsdc: amount,
          transaction: refund.transaction ?? null,
          feedback,
        });
      } catch (error) {
        return fail(`Refund failed: ${error.shortMessage || error.message}`);
      }
    },
  );

  // -- wallet ---------------------------------------------------------------
  server.registerTool(
    "wallet_balance",
    {
      title: "Check the agent wallet balance",
      description:
        "Report the MCP agent wallet's USDC and native gas balance and address.",
      inputSchema: {},
    },
    async () => {
      try {
        const ctx = await getContext();
        const [usdcRaw, gasRaw] = await Promise.all([
          ctx.usdc.balanceOf(ctx.buyerAddress),
          ctx.provider.getBalance(ctx.buyerAddress),
        ]);
        return json({
          address: ctx.buyerAddress,
          usdc: fmtUsdc(usdcRaw, ctx.usdcDecimals),
          gas: fmtEther(gasRaw),
          network: ctx.manifest.network,
          chainId: String(ctx.chainId),
        });
      } catch (error) {
        return fail(`Wallet read failed: ${error.message}`);
      }
    },
  );

  return server;
}
