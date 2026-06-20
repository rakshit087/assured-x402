import { Hono } from "hono";

const STATUS = {
  0: "NONE",
  1: "PENDING",
  2: "RELEASED",
  3: "REFUNDED",
  4: "DISPUTED",
};

export function createSettlementWatcher({
  escrow,
  validation,
  signer,
  fromBlock = 0,
}) {
  if (!escrow || !validation || !signer) {
    throw new Error("settlement watcher dependencies are incomplete");
  }

  const payments = new Map();
  let nextBlock = fromBlock;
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

  const app = new Hono();
  app.get("/health", (c) =>
    c.json({ status: "ok", service: "assured-x402-settlement" }),
  );
  app.get("/payments", async (c) => {
    await sync();
    return c.json({ payments: listPayments() });
  });

  return { app, sync, listPayments };
}
