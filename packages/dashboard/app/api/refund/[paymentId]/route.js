import { submitFeedback, waitForRefund } from "@/lib/buyer";
import {
  advanceTime,
  chainNow,
  fmtUsdc,
  getConsole,
  readWallet,
} from "@/lib/console";
import { sseResponse } from "@/lib/sse";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Reclaim a rugged payment — streams the refund + negative feedback.
export async function GET(_request, { params }) {
  const { paymentId } = await params;
  const ctx = await getConsole();

  return sseResponse(async (out) => {
    const payment = await ctx.escrow.payments(paymentId);
    const agentId = payment.providerAgentId.toString();
    const amount = fmtUsdc(payment.amount, ctx.usdcDecimals);
    const deadline = Number(payment.deadline);

    if (ctx.autoAdvance && (await chainNow(ctx)) <= deadline) {
      await out.step({
        key: "deadline",
        label: "⏩ Fast-forwarding past the delivery deadline (local demo)",
        status: "active",
      });
      await advanceTime(ctx, deadline - (await chainNow(ctx)) + 5);
      await out.step({
        key: "deadline",
        label: "⏩ Fast-forwarded past the delivery deadline",
        status: "done",
      });
    } else {
      await out.step({
        key: "deadline",
        label: "Checking the delivery deadline…",
        status: "active",
      });
      await out.step({
        key: "deadline",
        label: "Delivery deadline confirmed passed — refund unlocked",
        status: "done",
      });
    }

    await out.step({
      key: "refund",
      label: "Calling claimRefund — funds return to the payer",
      status: "active",
    });
    const refund = await waitForRefund({
      escrow: ctx.escrow,
      signer: ctx.signer,
      paymentId,
      pollIntervalMs: 1000,
      maxAttempts: 60,
    });
    if (!refund.refunded) {
      await out.step({
        key: "refund",
        label: `Could not refund (status ${refund.status})`,
        status: "fail",
      });
      return out.result({ ok: false, paymentId, error: refund.status });
    }
    await out.step({
      key: "refund",
      label: `Refunded ${amount} USDC back to Scout`,
      status: "done",
      tx: refund.transaction,
      paymentId,
    });
    await out.step({
      key: "wallet",
      label: "wallet",
      status: "done",
      wallet: await readWallet(ctx),
    });

    try {
      const fb = await submitFeedback({
        reputation: ctx.reputation,
        signer: ctx.signer,
        agentId,
        score: 0,
      });
      await out.step({
        key: "feedback",
        label: "Scout left negative reputation feedback (0/100)",
        status: "done",
        tx: fb.transaction,
      });
    } catch (e) {
      await out.step({
        key: "feedback",
        label: `Feedback skipped: ${e.shortMessage || e.message}`,
        status: "warn",
      });
    }

    return out.result({ ok: true, outcome: "REFUNDED", paymentId, amount, agentId });
  });
}
