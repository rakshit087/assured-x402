"use client";

import { useState } from "react";

import {
  STATE_COLOR,
  STATE_LABEL,
  explorerBase,
  short,
  usdc,
  usdcAtomic,
} from "@/lib/format";

function TxLink({ hash, chainId }) {
  if (!hash) return <>—</>;
  const base = explorerBase(chainId);
  return base ? (
    <a className="tx" href={`${base}/tx/${hash}`} target="_blank" rel="noopener noreferrer">
      {short(hash)}
    </a>
  ) : (
    <span className="tx">{short(hash)}</span>
  );
}

export default function Track() {
  const [address, setAddress] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const lookup = async (e) => {
    e?.preventDefault();
    const target = address.trim();
    if (!target) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/track?address=${encodeURIComponent(target)}`,
      ).then((r) => r.json());
      if (res.error) {
        setError(res.message || res.error);
        setData(null);
      } else {
        setData(res);
      }
    } catch (err) {
      setError(err.message);
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  const t = data?.totals;

  return (
    <div className="wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">Track a wallet</h1>
          <p className="page-sub">
            Paste any wallet address to see its escrow activity — what it
            committed, what was released to providers, and what it reclaimed.
          </p>
        </div>
      </header>

      <form className="track-bar" onSubmit={lookup}>
        <input
          className="track-input"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="0x… wallet address"
        />
        <button className="btn" type="submit" disabled={loading}>
          {loading ? "Reading chain…" : "Track →"}
        </button>
      </form>

      {error && <div className="notice bad">{error}</div>}

      {data && (
        <>
          <div className="balances" style={{ marginTop: 28 }}>
            <div className="bal">
              <div className="label">USDC balance</div>
              <div className="num">
                {data.balance != null ? usdc(data.balance) : "—"}
                <small>USDC</small>
              </div>
            </div>
            <div className="bal">
              <div className="label">Committed</div>
              <div className="num">
                {usdc(t.committed)}
                <small>USDC</small>
              </div>
            </div>
            <div className="bal">
              <div className="label">Released</div>
              <div className="num">
                {usdc(t.released)}
                <small>USDC</small>
              </div>
            </div>
            <div className="bal">
              <div className="label">Reclaimed</div>
              <div className="num">
                {usdc(t.refunded)}
                <small>USDC</small>
              </div>
            </div>
            <div className="bal">
              <div className="label">Held in escrow</div>
              <div className="num">
                {usdc(t.held)}
                <small>USDC</small>
              </div>
            </div>
          </div>

          <div className="section-label">Payments by this wallet</div>
          {data.payments.length === 0 ? (
            <div className="empty-block">
              No escrow payments found for {short(data.address)}.
            </div>
          ) : (
            <div className="track-table">
              <div className="tr th">
                <span>Amount</span>
                <span>Provider</span>
                <span>Status</span>
                <span>Deposit</span>
                <span>Settled</span>
              </div>
              {data.payments.map((p) => {
                const life = p.lifecycle || p.status;
                const color = STATE_COLOR[life] || "var(--muted)";
                const settledTx =
                  p.status === "RELEASED"
                    ? p.releaseTransaction
                    : p.status === "REFUNDED"
                      ? p.refundTransaction
                      : null;
                return (
                  <div className="tr" key={p.paymentId}>
                    <span className="mono">
                      {usdcAtomic(p.amount)} <small>USDC</small>
                    </span>
                    <span>agent #{p.providerAgentId}</span>
                    <span>
                      <span className="dot" style={{ background: color }} />
                      {STATE_LABEL[life] || life}
                    </span>
                    <span>
                      <TxLink hash={p.depositTransaction} chainId={data.chainId} />
                    </span>
                    <span>
                      <TxLink hash={settledTx} chainId={data.chainId} />
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
