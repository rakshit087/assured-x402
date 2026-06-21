import { payForResource, submitFeedback } from "@/lib/buyer";
import {
  STATUS,
  advanceTime,
  fmtUsdc,
  getConsole,
  getProviderById,
  readWallet,
  sleep,
  watcherPayment,
} from "@/lib/console";
import { sseResponse } from "@/lib/sse";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Hire a provider — drives the full x402 purchase and streams every step
// (402 → sign → settle → escrow → release / rug) over SSE.
export async function GET(_request, { params }) {
  const { id } = await params;
  const ctx = await getConsole();
  const p = await getProviderById(ctx, id);

  return sseResponse(async (out) => {
    if (!p) {
      await out.step({ key: "error", label: "Unknown provider", status: "fail" });
      return out.result({ ok: false, error: "unknown provider" });
    }

    await out.step({
      key: "discover",
      label: `Scout selected ${p.name} (agent #${p.agentId})`,
      status: "done",
      detail: p.blurb,
    });

    // Wrap fetch so we can narrate the two HTTP phases the x402 client makes:
    // (1) the unpaid GET that returns the 402 quote, then (2) the retry that
    // carries the signed authorization and triggers on-chain settlement.
    let phase = 0;
    const fetchImpl = async (url, init) => {
      if (phase === 0) {
        await out.step({
          key: "quote",
          label: "Requesting service — expecting HTTP 402",
          status: "active",
        });
        const res = await fetch(url, init);
        await out.step({
          key: "quote",
          label: "Received 402 Payment Required — price quoted in USDC",
          status: "done",
        });
        await out.step({
          key: "sign",
          label: "Signing EIP-3009 authorization (funds → escrow, not the seller)",
          status: "active",
        });
        phase = 1;
        return res;
      }
      await out.step({
        key: "sign",
        label: "Authorization signed by Scout's wallet",
        status: "done",
      });
      await out.step({
        key: "settle",
        label: "Facilitator settling on-chain via AssuredEscrow…",
        status: "active",
      });
      const res = await fetch(url, init);
      phase = 2;
      return res;
    };

    const result = await payForResource({
      url: p.url,
      signer: ctx.signer,
      chainId: ctx.chainId,
      tokenAddress: ctx.manifest.contracts.usdc.address,
      expectedNetwork: `eip155:${ctx.manifest.chainId}`,
      expectedEscrow: ctx.manifest.contracts.assuredEscrow.address,
      tokenName: process.env.USDC_EIP712_NAME ?? "USD Coin",
      tokenVersion: process.env.USDC_EIP712_VERSION ?? "2",
      fetchImpl,
    });

    if (!result.paid) {
      await out.step({
        key: "settle",
        label: "Provider did not require payment",
        status: "fail",
      });
      return out.result({ ok: false, error: "no payment required" });
    }

    const paymentId = result.body.paymentId;
    const settleTx = result.paymentResponse.transaction;
    const payment = await ctx.escrow.payments(paymentId);
    const agentId = payment.providerAgentId.toString();
    const amount = fmtUsdc(payment.amount, ctx.usdcDecimals);
    const deadline = Number(payment.deadline);

    await out.step({
      key: "settle",
      label: `Settled — ${amount} USDC locked in escrow`,
      status: "done",
      tx: settleTx,
      paymentId,
    });
    await out.step({
      key: "wallet",
      label: "wallet",
      status: "done",
      wallet: await readWallet(ctx),
    });

    // Delivery + validation. The honest seller submits a 100/100 ERC-8004
    // validation; the rug seller delivers a result but no validation.
    if (result.body.validationSubmitted) {
      await out.step({
        key: "deliver",
        label: "Result delivered and validated on-chain (ERC-8004)",
        status: "done",
        delivered: result.body.summary ?? null,
      });

      if (ctx.autoAdvance) {
        await out.step({
          key: "window",
          label: "⏩ Fast-forwarding the dispute window (local demo)",
          status: "active",
        });
        await advanceTime(ctx, 3601);
      } else {
        await out.step({
          key: "window",
          label: "Dispute window open — watcher will release when it elapses",
          status: "active",
        });
      }

      // Poll escrow until the settlement watcher releases the funds.
      let released = false;
      for (let i = 0; i < 60; i += 1) {
        const status = STATUS[Number((await ctx.escrow.payments(paymentId)).status)];
        if (status === "RELEASED") {
          released = true;
          break;
        }
        if (status === "REFUNDED") break;
        await sleep(1000);
      }
      if (!released) {
        await out.step({
          key: "window",
          label: "Release did not occur in time",
          status: "fail",
        });
        return out.result({ ok: false, paymentId, error: "not released" });
      }

      const wp = await watcherPayment(paymentId);
      await out.step({
        key: "release",
        label: `Escrow released ${amount} USDC to the provider`,
        status: "done",
        tx: wp?.releaseTransaction ?? null,
        paymentId,
      });

      // Leave positive reputation so the provider's tier can climb.
      try {
        const fb = await submitFeedback({
          reputation: ctx.reputation,
          signer: ctx.signer,
          agentId,
          score: 100,
        });
        await out.step({
          key: "feedback",
          label: "Scout left positive reputation feedback (100/100)",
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

      return out.result({ ok: true, outcome: "RELEASED", paymentId, amount, agentId });
    }

    // Rug path — funds delivered, no validation; payment is stuck until the
    // delivery deadline, after which the buyer can reclaim its USDC.
    await out.step({
      key: "deliver",
      label: "⚠ Provider took payment but submitted NO validation — Scout was rugged",
      status: "warn",
      delivered: result.body.summary ?? null,
    });
    await out.step({
      key: "refundable",
      label: "Funds are safe in escrow. Refund unlocks at the delivery deadline.",
      status: "active",
      paymentId,
      deadline,
      canRefundNow: ctx.autoAdvance,
    });

    return out.result({
      ok: true,
      outcome: "RUGGED",
      paymentId,
      amount,
      agentId,
      deadline,
      canRefundNow: ctx.autoAdvance,
    });
  });
}
