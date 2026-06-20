import { Hono } from "hono";

const STATUS = {
  0: "NONE",
  1: "PENDING",
  2: "RELEASED",
  3: "REFUNDED",
  4: "DISPUTED",
};

const TIER = { 0: "UNKNOWN", 1: "STANDARD", 2: "TRUSTED" };

const SCORE_TAG = "starred";

export function createSettlementWatcher({
  escrow,
  validation,
  signer,
  identity,
  tierLens,
  reputation,
  network = null,
  chainId = null,
  fromBlock = 0,
}) {
  if (!escrow || !validation || !signer) {
    throw new Error("settlement watcher dependencies are incomplete");
  }

  const payments = new Map();
  let nextBlock = fromBlock;
  let lastSyncedBlock = fromBlock - 1;
  let syncing = false;

  async function refreshPayment(paymentId, deposited) {
    const payment = await escrow.payments(paymentId);
    const latestBlock = await signer.provider.getBlock("latest");
    if (!latestBlock) throw new Error("latest block is unavailable");

    const record = payments.get(paymentId) ?? {
      paymentId,
      depositTransaction: deposited?.transactionHash ?? null,
      depositBlock: deposited?.blockNumber ?? null,
    };
    record.payer = payment.payer;
    record.amount = payment.amount.toString();
    record.providerAgentId = payment.providerAgentId.toString();
    record.providerWallet = payment.providerWallet;
    record.requestHash = payment.requestHash;
    record.deadline = Number(payment.deadline);
    record.disputeWindow = Number(payment.disputeWindow);
    record.status = STATUS[Number(payment.status)] ?? "UNKNOWN";
    record.releaseTransaction ??= null;
    record.lastError = null;

    if (record.status === "PENDING") {
      const complete = await validation.isValidationComplete(payment.requestHash);
      record.validationComplete = complete;

      if (complete) {
        const validationStatus = await validation.getValidationStatus(
          payment.requestHash,
        );
        record.validationAgentId = validationStatus.agentId.toString();
        record.validationScore = Number(validationStatus.response);
        record.validationTimestamp = Number(validationStatus.lastUpdate);
        const releaseAt =
          record.validationTimestamp + Number(payment.disputeWindow);
        record.releaseAt = releaseAt;

        if (
          validationStatus.agentId === payment.providerAgentId &&
          Number(validationStatus.response) === 100 &&
          latestBlock.timestamp >= releaseAt
        ) {
          try {
            const transaction = await escrow.connect(signer).release(paymentId);
            const receipt = await transaction.wait();
            record.releaseTransaction = receipt.hash;
            record.status = "RELEASED";
          } catch (error) {
            record.lastError =
              error.shortMessage || error.reason || error.message;
          }
        } else if (
          validationStatus.agentId === payment.providerAgentId &&
          Number(validationStatus.response) === 100
        ) {
          record.lifecycle = "WAITING_DISPUTE_WINDOW";
        } else {
          record.lifecycle = "VALIDATION_FAILED";
        }
      } else if (latestBlock.timestamp > Number(payment.deadline)) {
        record.lifecycle = "REFUNDABLE";
      } else {
        record.lifecycle = "AWAITING_VALIDATION";
      }
    }

    if (record.status === "RELEASED") record.lifecycle = "RELEASED";
    if (record.status === "REFUNDED") record.lifecycle = "REFUNDED";
    payments.set(paymentId, record);
    return record;
  }

  async function sync() {
    if (syncing) return;
    syncing = true;
    try {
      const latestBlock = await signer.provider.getBlockNumber();
      if (nextBlock <= latestBlock) {
        const events = await escrow.queryFilter(
          escrow.filters.Deposited(),
          nextBlock,
          latestBlock,
        );
        for (const event of events) {
          await refreshPayment(event.args.paymentId, event);
        }
        nextBlock = latestBlock + 1;
      }
      lastSyncedBlock = latestBlock;

      for (const paymentId of payments.keys()) {
        await refreshPayment(paymentId);
      }
    } finally {
      syncing = false;
    }
  }

  function listPayments() {
    return [...payments.values()].sort(
      (left, right) => (right.depositBlock ?? 0) - (left.depositBlock ?? 0),
    );
  }

  async function readReputation(agentId) {
    if (!reputation) return null;
    try {
      // getClients returns a read-only ethers Result; copy before re-passing.
      const clients = [...(await reputation.getClients(agentId))];
      if (clients.length === 0) {
        return { feedbackCount: 0, averageScore: 0, clients: 0 };
      }
      const [count, summaryValue, summaryDecimals] =
        await reputation.getSummary(agentId, clients, SCORE_TAG, "");
      const decimals = Number(summaryDecimals);
      const average =
        Number(count) > 0
          ? Number(summaryValue) / 10 ** decimals
          : 0;
      return {
        feedbackCount: Number(count),
        averageScore: average,
        clients: clients.length,
      };
    } catch {
      return null;
    }
  }

  async function readTier(agentId) {
    if (!tierLens) return null;
    try {
      const tier = await tierLens.getTier(agentId);
      return TIER[Number(tier)] ?? "UNKNOWN";
    } catch {
      return null;
    }
  }

  async function readWallet(agentId, fallback) {
    if (!identity) return fallback ?? null;
    try {
      return await identity.getAgentWallet(agentId);
    } catch {
      return fallback ?? null;
    }
  }

  async function buildAgents() {
    const grouped = new Map();
    for (const record of payments.values()) {
      const agentId = record.providerAgentId;
      if (!grouped.has(agentId)) {
        grouped.set(agentId, {
          providerAgentId: agentId,
          wallet: record.providerWallet,
          totals: { count: 0, amount: 0n, byStatus: {} },
          pendingReleaseAt: [],
          pendingRefundAfter: [],
        });
      }
      const agent = grouped.get(agentId);
      agent.totals.count += 1;
      agent.totals.amount += BigInt(record.amount ?? 0);
      agent.totals.byStatus[record.status] =
        (agent.totals.byStatus[record.status] ?? 0) + 1;
      if (record.status === "PENDING") {
        if (record.releaseAt) agent.pendingReleaseAt.push(record.releaseAt);
        agent.pendingRefundAfter.push(record.deadline);
      }
    }

    const agents = [];
    for (const agent of grouped.values()) {
      const [tier, reputationSummary, wallet] = await Promise.all([
        readTier(agent.providerAgentId),
        readReputation(agent.providerAgentId),
        readWallet(agent.providerAgentId, agent.wallet),
      ]);
      agents.push({
        providerAgentId: agent.providerAgentId,
        wallet,
        tier,
        reputation: reputationSummary,
        totals: {
          count: agent.totals.count,
          amount: agent.totals.amount.toString(),
          byStatus: agent.totals.byStatus,
        },
        nextReleaseAt: agent.pendingReleaseAt.length
          ? Math.min(...agent.pendingReleaseAt)
          : null,
        nextRefundAfter: agent.pendingRefundAfter.length
          ? Math.min(...agent.pendingRefundAfter)
          : null,
      });
    }
    return agents.sort(
      (left, right) =>
        Number(left.providerAgentId) - Number(right.providerAgentId),
    );
  }

  async function syncMetadata() {
    let latest = null;
    let timestamp = null;
    try {
      const block = await signer.provider.getBlock("latest");
      if (block) {
        latest = block.number;
        timestamp = block.timestamp;
      }
    } catch {
      latest = null;
    }
    return {
      network,
      chainId: chainId === null ? null : String(chainId),
      fromBlock,
      nextBlock,
      lastSyncedBlock,
      latestBlock: latest,
      timestamp,
    };
  }

  const app = new Hono();
  app.get("/health", (c) =>
    c.json({ status: "ok", service: "assured-x402-settlement" }),
  );
  app.get("/payments", async (c) => {
    await sync();
    return c.json({
      sync: await syncMetadata(),
      payments: listPayments(),
    });
  });
  app.get("/agents", async (c) => {
    await sync();
    return c.json({
      sync: await syncMetadata(),
      agents: await buildAgents(),
    });
  });

  return { app, sync, listPayments, buildAgents, syncMetadata };
}
