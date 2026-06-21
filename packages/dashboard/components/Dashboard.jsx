"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  STATE_COLOR,
  STATE_LABEL,
  dur,
  explorerBase,
  short,
  usdc,
  usdcAtomic,
} from "@/lib/format";

// --- small presentational helpers --------------------------------------------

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

function AddrLink({ addr, chainId }) {
  if (!addr) return <>—</>;
  const base = explorerBase(chainId);
  return base ? (
    <a className="addr" href={`${base}/address/${addr}`} target="_blank" rel="noopener noreferrer">
      {short(addr)}
    </a>
  ) : (
    <span className="addr">{short(addr)}</span>
  );
}

const nowHM = () =>
  new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

// --- progress rail model ------------------------------------------------------

function railModel(p) {
  const refunding = p.lifecycle === "REFUNDABLE" || p.lifecycle === "REFUNDED";
  if (refunding) {
    return {
      stops: ["Deposited", "Deadline", "Refunded"],
      active: p.lifecycle === "REFUNDED" ? 2 : 1,
      terminal: p.lifecycle === "REFUNDED",
    };
  }
  const stops = ["Deposited", "Validated", "Window", "Released"];
  let active = 1;
  if (p.lifecycle === "WAITING_DISPUTE_WINDOW") active = 2;
  if (p.lifecycle === "RELEASED") active = 3;
  if (p.lifecycle === "VALIDATION_FAILED") active = 1;
  return { stops, active, terminal: p.lifecycle === "RELEASED" };
}

export default function Dashboard() {
  const [wallet, setWallet] = useState(null);
  const [flash, setFlash] = useState(null); // "up" | "down" | null
  const [market, setMarket] = useState(null);
  const [agents, setAgents] = useState([]);
  const [payments, setPayments] = useState([]);
  const [link, setLink] = useState({ ok: true, network: null, chainId: null, block: null });
  const [foot, setFoot] = useState("awaiting first poll…");
  const [feed, setFeed] = useState([]);
  const [, setTick] = useState(0);

  // transaction theater
  const [theater, setTheater] = useState(null); // { title, sub, steps:[], result, provider }
  const hiringRef = useRef(false);
  const esRef = useRef(null);
  const lastBalRef = useRef({ usdc: null });
  const chainIdRef = useRef(null);
  const chainAnchorRef = useRef(null);
  const flashTimer = useRef(null);

  const chainNow = useCallback(() => {
    const a = chainAnchorRef.current;
    return a ? a.chainTs + Math.floor((Date.now() - a.wallMs) / 1000) : null;
  }, []);

  // ---- activity feed ----
  const log = useCallback((text, kind = "") => {
    setFeed((f) => [{ id: Math.random(), t: nowHM(), text, kind }, ...f].slice(0, 40));
  }, []);

  // ---- wallet ----
  const applyWallet = useCallback((w) => {
    if (!w || !w.usdc) return;
    const prev = lastBalRef.current.usdc;
    if (prev !== null && w.usdc.formatted !== prev) {
      const dir = w.usdc.formatted > prev ? "up" : "down";
      setFlash(dir);
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), 1200);
    }
    lastBalRef.current = { usdc: w.usdc.formatted };
    setWallet(w);
  }, []);

  const pollWallet = useCallback(async () => {
    try {
      applyWallet(await fetch("/api/wallet").then((r) => r.json()));
    } catch {}
  }, [applyWallet]);

  const pollMarket = useCallback(async () => {
    try {
      const data = await fetch("/api/providers").then((r) => r.json());
      if (data.chainId) chainIdRef.current = String(data.chainId);
      setMarket(data);
    } catch {}
  }, []);

  const pollLedger = useCallback(async () => {
    try {
      const [pr, ar] = await Promise.all([
        fetch("/api/payments").then((r) => r.json()),
        fetch("/api/agents").then((r) => r.json()),
      ]);
      const sync = pr.sync || ar.sync;
      if (sync) {
        if (sync.chainId) chainIdRef.current = String(sync.chainId);
        if (sync.timestamp)
          chainAnchorRef.current = { chainTs: sync.timestamp, wallMs: Date.now() };
      }
      setLink({
        ok: true,
        network: sync?.network ?? null,
        chainId: sync?.chainId ?? chainIdRef.current,
        block: sync?.latestBlock ?? null,
      });
      setPayments(pr.payments || []);
      setAgents(ar.agents || []);
      setFoot(
        `${(pr.payments || []).length} payments · ${(ar.agents || []).length} providers · polled ${new Date().toLocaleTimeString()}`,
      );
    } catch (e) {
      setLink((l) => ({ ...l, ok: false }));
      setFoot(`watcher unreachable — ${e.message}`);
    }
  }, []);

  useEffect(() => {
    pollWallet();
    pollMarket();
    pollLedger();
    const a = setInterval(pollWallet, 2500);
    const b = setInterval(pollMarket, 4000);
    const c = setInterval(pollLedger, 2000);
    const d = setInterval(() => setTick((t) => t + 1), 1000);
    return () => {
      clearInterval(a);
      clearInterval(b);
      clearInterval(c);
      clearInterval(d);
      if (esRef.current) esRef.current.close();
    };
  }, [pollWallet, pollMarket, pollLedger]);

  // ---- transaction theater ----
  const upsertStep = useCallback(
    (s) => {
      if (s.key === "wallet") {
        applyWallet(s.wallet);
        return;
      }
      setTheater((t) => {
        if (!t) return t;
        const steps = [...t.steps];
        const idx = steps.findIndex((x) => x.key === s.key);
        if (idx >= 0) steps[idx] = { ...steps[idx], ...s };
        else steps.push(s);
        return { ...t, steps };
      });
    },
    [applyWallet],
  );

  const closeTheater = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    hiringRef.current = false;
    setTheater(null);
    pollMarket();
  }, [pollMarket]);

  const onStreamEvent = useCallback(
    (ev) => {
      const s = JSON.parse(ev.data);
      upsertStep(s);
      if (s.key !== "wallet")
        log(
          s.label,
          s.status === "warn" ? "warn" : s.status === "fail" ? "bad" : s.status === "done" ? "good" : "",
        );
    },
    [log, upsertStep],
  );

  const refund = useCallback(
    (paymentId, provider) => {
      setTheater((t) =>
        t
          ? { ...t, result: { kind: "refunding" } }
          : {
              title: `Claiming refund`,
              sub: `Reclaiming escrowed funds · agent #${provider.agentId ?? provider.name}`,
              steps: [],
              result: { kind: "refunding" },
              provider,
            },
      );
      log(`Reclaiming escrowed funds from ${provider.name}…`);
      const es = new EventSource(`/api/refund/${paymentId}`);
      esRef.current = es;
      es.addEventListener("step", onStreamEvent);
      es.addEventListener("result", (ev) => {
        const r = JSON.parse(ev.data);
        es.close();
        esRef.current = null;
        pollWallet();
        pollMarket();
        if (r.ok) {
          setTheater((t) => (t ? { ...t, result: { kind: "refunded", amount: r.amount } } : t));
          log(`Refund complete — ${usdc(r.amount)} USDC back in Scout's wallet.`, "good");
        } else {
          setTheater((t) => (t ? { ...t, result: { kind: "fail", error: r.error } } : t));
        }
      });
      es.onerror = () => {
        if (esRef.current) {
          esRef.current.close();
          esRef.current = null;
        }
      };
    },
    [log, onStreamEvent, pollMarket, pollWallet],
  );

  const finishHire = useCallback(
    (r, provider) => {
      hiringRef.current = false;
      pollMarket();
      pollWallet();
      if (r.outcome === "RELEASED") {
        setTheater((t) => (t ? { ...t, result: { kind: "released", amount: r.amount } } : t));
        log(`${provider.name} delivered. ${usdc(r.amount)} USDC released.`, "good");
      } else if (r.outcome === "RUGGED") {
        setTheater((t) =>
          t ? { ...t, result: { kind: "rugged", paymentId: r.paymentId, provider } } : t,
        );
        log(`${provider.name} took payment but never delivered validation.`, "warn");
      } else {
        setTheater((t) => (t ? { ...t, result: { kind: "fail", error: r.error } } : t));
      }
    },
    [log, pollMarket, pollWallet],
  );

  const hire = useCallback(
    (provider) => {
      if (hiringRef.current) return;
      hiringRef.current = true;
      setTheater({
        title: `Hiring ${provider.name}`,
        sub: `Scout is buying summarization · agent #${provider.agentId}`,
        steps: [],
        result: null,
        provider,
      });
      log(
        `Hiring ${provider.name} for ${provider.price != null ? usdc(provider.price) + " USDC" : "a fee"}…`,
      );
      const es = new EventSource(`/api/hire/${provider.id}`);
      esRef.current = es;
      es.addEventListener("step", onStreamEvent);
      es.addEventListener("result", (ev) => {
        const r = JSON.parse(ev.data);
        es.close();
        esRef.current = null;
        finishHire(r, provider);
      });
      es.onerror = () => {
        if (esRef.current) {
          esRef.current.close();
          esRef.current = null;
        }
      };
      pollMarket();
    },
    [finishHire, log, onStreamEvent, pollMarket],
  );

  const chainId = chainIdRef.current;

  return (
    <div className="wrap">
      <header className="top">
        <div>
          <div className="brand">
            <span className="glyph" />
            Assured
            <span className="tag">agent bazaar</span>
          </div>
          <div style={{ color: "var(--faint)", fontSize: 12, marginTop: 6 }}>
            x402 × ERC-8004 escrow · Avalanche
          </div>
        </div>
        <div className="statusbar">
          <div className="item">
            <div className="k">Link</div>
            <div className="v">
              <span className={`live-dot ${link.ok ? "" : "down"}`} />
              {link.ok ? "live" : "watcher offline"}
            </div>
          </div>
          <div className="item">
            <div className="k">Chain</div>
            <div className="v">
              {link.network ? `${link.network} · ${link.chainId}` : link.chainId || "—"}
            </div>
          </div>
          <div className="item">
            <div className="k">Block</div>
            <div className="v">{link.block != null ? `#${link.block}` : "—"}</div>
          </div>
        </div>
      </header>

      {/* Stage: buyer wallet + marketplace */}
      <div className="stage">
        <div className="card wallet">
          <div className="who">
            <span className="avatar">S</span>
            <div>
              <div className="name">Scout</div>
            </div>
          </div>
          <div className="role">autonomous research agent · spends from its own wallet</div>
          <div className="balances">
            <div className={`bal ${flash === "down" ? "down" : flash === "up" ? "up" : ""}`}>
              <div className="label">USDC</div>
              <div className="num">
                {wallet ? usdc(wallet.usdc.formatted) : "—"}
                <small>USDC</small>
              </div>
            </div>
            <div className="bal">
              <div className="label">AVAX · gas</div>
              <div className="num">
                {wallet ? Number(wallet.avax.formatted).toFixed(3) : "—"}
                <small>AVAX</small>
              </div>
            </div>
          </div>
          <div className="waddr">{wallet ? `wallet ${wallet.address}` : "wallet …"}</div>
          <div className="activity">
            <div className="label">Activity</div>
            <div className="feed">
              {feed.length === 0 ? (
                <div className="empty">Idle. Hire a provider to begin.</div>
              ) : (
                feed.map((l) => (
                  <div key={l.id} className={`line ${l.kind}`}>
                    <span className="t">{l.t}</span>
                    <span>{l.text}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div>
          <div className="section-label" style={{ margin: "0 0 18px" }}>
            Marketplace · summarization agents
          </div>
          <div className="market">
            {!market ? (
              <div className="empty">Loading providers…</div>
            ) : !market.providers?.length ? (
              <div className="empty">No providers online.</div>
            ) : (
              market.providers.map((p) => {
                const rep = p.reputation || { feedbackCount: 0, averageScore: 0 };
                const tier = (p.tier || "UNKNOWN").toLowerCase();
                return (
                  <div className="offer" key={p.id}>
                    <div className="offer-top">
                      <div>
                        <div className="name">{p.name}</div>
                        <div className="blurb">{p.blurb}</div>
                      </div>
                      <span className={`tier ${tier === "trusted" ? "trusted" : ""}`}>
                        {p.tier || "UNKNOWN"}
                      </span>
                    </div>
                    <div className="metarow">
                      <div className="m">
                        <div className="label">Price</div>
                        <div className="v">
                          {p.price != null ? usdc(p.price) : "—"}
                          <small> USDC</small>
                        </div>
                      </div>
                      <div className="m">
                        <div className="label">Rating</div>
                        <div className="v">
                          {rep.averageScore ? rep.averageScore.toFixed(0) : "—"}
                          <small> /100</small>
                        </div>
                      </div>
                      <div className="m">
                        <div className="label">Jobs</div>
                        <div className="v">{rep.feedbackCount}</div>
                      </div>
                    </div>
                    <div className="offer-foot">
                      <div className={`online ${p.online ? "" : "off"}`}>
                        <i />
                        {p.online ? `online · agent #${p.agentId}` : "offline"}
                      </div>
                      <button
                        className="btn"
                        disabled={!p.online || hiringRef.current}
                        onClick={() => hire(p)}
                      >
                        Hire agent →
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* On-chain reputation */}
      <div className="section-label">Providers · on-chain reputation</div>
      <div className="agents">
        {agents.length === 0 ? (
          <div className="empty-block">
            No on-chain history yet. Hire a provider to create some.
          </div>
        ) : (
          agents.map((a) => {
            const rep = a.reputation || { feedbackCount: 0, averageScore: 0 };
            const by = a.totals?.byStatus || {};
            const tallies = Object.entries(by);
            return (
              <div className="agent" key={a.providerAgentId}>
                <div className="agent-top">
                  <div className="aid">
                    Agent #{a.providerAgentId}
                    <small>erc-8004</small>
                  </div>
                  <span
                    className={`tier ${(a.tier || "UNKNOWN").toLowerCase() === "trusted" ? "trusted" : ""}`}
                  >
                    {a.tier || "UNKNOWN"}
                  </span>
                </div>
                <div className="payout">
                  payout → <AddrLink addr={a.wallet} chainId={chainId} />
                </div>
                <div className="meters">
                  <div className="meter">
                    <div className="label">Avg score</div>
                    <div className="num">{rep.averageScore ? rep.averageScore.toFixed(0) : "—"}</div>
                  </div>
                  <div className="meter">
                    <div className="label">Ratings</div>
                    <div className="num">{rep.feedbackCount}</div>
                  </div>
                  <div className="meter">
                    <div className="label">Volume</div>
                    <div className="num">
                      {usdcAtomic(a.totals?.amount)}
                      <small style={{ fontSize: 11, color: "var(--faint)" }}> USDC</small>
                    </div>
                  </div>
                </div>
                <div className="tallies">
                  {tallies.length ? (
                    tallies.map(([s, n]) => (
                      <span className="tally" key={s}>
                        <b>{n}</b> {s.toLowerCase()}
                      </span>
                    ))
                  ) : (
                    <span className="tally">no payments</span>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Ledger */}
      <div className="section-label">Payment lifecycle · live escrow</div>
      <div className="ledger">
        {payments.length === 0 ? (
          <div className="empty-block">
            No payments yet. Hire a provider above to settle one.
          </div>
        ) : (
          payments.map((p) => {
            const life = p.lifecycle || p.status;
            const color = STATE_COLOR[life] || "var(--muted)";
            const r = railModel(p);
            const fillPct = Math.min(100, (r.active / (r.stops.length - 1)) * 100);
            const terminalTx =
              life === "RELEASED"
                ? p.releaseTransaction
                : life === "REFUNDED"
                  ? p.refundTransaction
                  : null;
            const now = chainNow();
            let countdown = null;
            if (now !== null) {
              if (life === "WAITING_DISPUTE_WINDOW" && p.releaseAt) {
                const left = p.releaseAt - now;
                countdown =
                  left > 0 ? (
                    <span className="countdown">
                      Releases in <span className="num">{dur(left)}</span>
                    </span>
                  ) : (
                    <span className="countdown">Release condition met — settling…</span>
                  );
              } else if (life === "AWAITING_VALIDATION" && p.deadline) {
                const left = p.deadline - now;
                countdown =
                  left > 0 ? (
                    <span className="countdown">
                      Delivery deadline in <span className="num">{dur(left)}</span>
                    </span>
                  ) : (
                    <span className="countdown">Deadline passed — refund opening…</span>
                  );
              } else if (life === "VALIDATION_FAILED") {
                countdown = (
                  <span className="countdown err">
                    Validation did not pass — payment will refund
                  </span>
                );
              }
            }
            return (
              <div className="pay" key={p.paymentId} style={{ "--st": color }}>
                <div className="pay-head">
                  <div>
                    <div className="amount">
                      {usdcAtomic(p.amount)}
                      <small>USDC</small>
                    </div>
                    <div className="pay-meta">
                      <span>
                        payer <b>{short(p.payer)}</b>
                      </span>
                      <span>
                        agent <b>#{p.providerAgentId}</b>
                      </span>
                      <span>
                        deposit <TxLink hash={p.depositTransaction} chainId={chainId} />
                      </span>
                      {terminalTx && (
                        <span>
                          {life.toLowerCase()} <TxLink hash={terminalTx} chainId={chainId} />
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="state">{STATE_LABEL[life] || life}</div>
                </div>
                <div className="rail">
                  <div className="track">
                    <div className="fill" style={{ width: `${fillPct}%` }} />
                    <div className="stops">
                      {r.stops.map((s, i) => {
                        const cls = r.terminal || i < r.active ? "done" : i === r.active ? "active" : "";
                        return (
                          <div className={`stop ${cls}`} key={s}>
                            <i />
                            <b>{s}</b>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                  {countdown}
                </div>
                {life === "REFUNDABLE" && (
                  <div className="pay-actions">
                    <button
                      className="btn warn"
                      onClick={() => {
                        const agent = agents.find((a) => a.providerAgentId === p.providerAgentId);
                        const provider = {
                          name: agent?.name ?? `Agent #${p.providerAgentId}`,
                          agentId: p.providerAgentId,
                        };
                        refund(p.paymentId, provider);
                      }}
                    >
                      Claim refund →
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <footer className="foot">{foot}</footer>

      {theater && (
        <Theater
          theater={theater}
          chainId={chainId}
          chainNow={chainNow}
          onClose={closeTheater}
          onRefund={refund}
        />
      )}
    </div>
  );
}

// --- transaction theater ------------------------------------------------------

function stepIcon(status) {
  return status === "done" ? "✓" : status === "warn" ? "!" : status === "fail" ? "✕" : "";
}

function Theater({ theater, chainId, chainNow, onClose, onRefund }) {
  const { title, sub, steps, result } = theater;
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="theater">
        <div className="theater-head">
          <div>
            <div className="theater-title">{title}</div>
            <div className="theater-sub">{sub}</div>
          </div>
          <button className="x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="steps">
          {steps.map((s) => {
            const bits = [];
            if (s.tx) bits.push(<span key="tx">tx <TxLink hash={s.tx} chainId={chainId} /></span>);
            if (s.paymentId) bits.push(<span key="pid">payment {short(s.paymentId)}</span>);
            if (s.deadline && chainNow()) {
              const left = s.deadline - chainNow();
              bits.push(<span key="dl">{left > 0 ? `deadline in ${dur(left)}` : "deadline passed"}</span>);
            }
            return (
              <div className={`step ${s.status}`} key={s.key}>
                <div className="ic">{stepIcon(s.status)}</div>
                <div style={{ flex: 1 }}>
                  <div className="lab">{s.label}</div>
                  {bits.length > 0 && (
                    <div className="sub">
                      {bits.map((b, i) => (
                        <span key={i}>
                          {i > 0 && " · "}
                          {b}
                        </span>
                      ))}
                    </div>
                  )}
                  {s.delivered && <div className="delivered">“{s.delivered}”</div>}
                </div>
              </div>
            );
          })}
        </div>

        <div className="theater-foot">
          {result?.kind === "released" && (
            <>
              <div className="verdict good">✓ Delivered &amp; paid</div>
              <button className="btn ghost" onClick={onClose}>
                Close
              </button>
            </>
          )}
          {result?.kind === "rugged" && (
            <>
              <div className="verdict rug">⚠ Rugged — funds recoverable</div>
              <button className="btn warn" onClick={() => onRefund(result.paymentId, result.provider)}>
                Claim refund
              </button>
            </>
          )}
          {result?.kind === "refunding" && <div className="verdict rug">Reclaiming…</div>}
          {result?.kind === "refunded" && (
            <>
              <div className="verdict good">✓ {usdc(result.amount)} USDC reclaimed</div>
              <button className="btn ghost" onClick={onClose}>
                Close
              </button>
            </>
          )}
          {result?.kind === "fail" && (
            <>
              <div className="verdict bad">✕ {result.error || "Failed"}</div>
              <button className="btn ghost" onClick={onClose}>
                Close
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
