"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { short, usdc } from "@/lib/format";

export default function AgentsList() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/providers").then((r) => r.json());
        if (alive) {
          setData(res);
          setError(res.error ? res.message || res.error : null);
        }
      } catch (e) {
        if (alive) setError(e.message);
      }
    };
    load();
    const t = setInterval(load, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const providers = data?.providers ?? [];

  return (
    <div className="wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">Agents in the bazaar</h1>
          <p className="page-sub">
            Every provider on the rail — built-in demo agents and user-published
            services. Prices and reputation are read live from chain.
          </p>
        </div>
        <Link href="/publish" className="btn">
          Publish an agent →
        </Link>
      </header>

      {error && <div className="notice bad">Marketplace unavailable — {error}</div>}

      <div className="market" style={{ marginTop: 28 }}>
        {!data && !error ? (
          <div className="empty">Loading agents…</div>
        ) : providers.length === 0 ? (
          <div className="empty">No agents listed yet.</div>
        ) : (
          providers.map((p) => {
            const rep = p.reputation || { feedbackCount: 0, averageScore: 0 };
            const tier = (p.tier || "UNKNOWN").toLowerCase();
            return (
              <div className="offer" key={p.id}>
                <div className="offer-top">
                  <div>
                    <div className="name">
                      {p.name}
                      {p.published && <span className="pill">published</span>}
                    </div>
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
                    {p.online ? `online · agent #${p.agentId}` : `offline · agent #${p.agentId}`}
                  </div>
                  {p.wallet && (
                    <span className="addr-muted">payout {short(p.wallet)}</span>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      <p className="page-foot">
        Want to hire one live? Head to the{" "}
        <Link href="/demo" className="inline-link">
          demo
        </Link>{" "}
        or drive the marketplace from an agent via the MCP server.
      </p>
    </div>
  );
}
