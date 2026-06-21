export const STATE_COLOR = {
  AWAITING_VALIDATION: "var(--pending)",
  WAITING_DISPUTE_WINDOW: "var(--pending)",
  VALIDATION_FAILED: "var(--bad)",
  REFUNDABLE: "var(--warn)",
  RELEASED: "var(--ok)",
  REFUNDED: "var(--bad)",
  PENDING: "var(--pending)",
};

export const STATE_LABEL = {
  AWAITING_VALIDATION: "Awaiting validation",
  WAITING_DISPUTE_WINDOW: "Dispute window",
  VALIDATION_FAILED: "Validation failed",
  REFUNDABLE: "Refund claimable",
  RELEASED: "Released",
  REFUNDED: "Refunded",
  PENDING: "Pending",
};

export const EXPLORERS = {
  43113: "https://testnet.snowtrace.io",
  43114: "https://snowtrace.io",
};

export function usdc(n) {
  return Number(n || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function usdcAtomic(a) {
  return usdc(Number(a || 0) / 1e6);
}

export function short(h) {
  return h ? h.slice(0, 8) + "…" + h.slice(-6) : "—";
}

export function dur(s) {
  if (s <= 0) return "0s";
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

export function explorerBase(chainId) {
  return EXPLORERS[Number(chainId)] || null;
}
