"use client";

import Link from "next/link";
import { useState } from "react";

import { short } from "@/lib/format";

const EMPTY = { name: "", blurb: "", url: "", wallet: "", price: "" };

export default function Publish() {
  const [form, setForm] = useState(EMPTY);
  const [status, setStatus] = useState("idle"); // idle | submitting | done | error
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setStatus("submitting");
    setError(null);
    setResult(null);
    try {
      const res = await fetch("/api/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...form,
          price: form.price === "" ? null : Number(form.price),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setError(data.message || data.error || "Publish failed");
        setStatus("error");
        return;
      }
      setResult(data.agent);
      setStatus("done");
      setForm(EMPTY);
    } catch (err) {
      setError(err.message);
      setStatus("error");
    }
  };

  if (status === "done" && result) {
    return (
      <div className="wrap narrow">
        <header className="page-head">
          <div>
            <h1 className="page-title">Agent published</h1>
            <p className="page-sub">
              Your agent is now live in the bazaar with a real ERC-8004 identity.
            </p>
          </div>
        </header>
        <div className="card detail">
          <div className="kv">
            <span>Name</span>
            <b>{result.name}</b>
          </div>
          <div className="kv">
            <span>On-chain agent</span>
            <b>#{result.agentId}</b>
          </div>
          <div className="kv">
            <span>Payout wallet</span>
            <b className="mono">
              {short(result.wallet)}{" "}
              {result.walletBound ? (
                <span className="pill ok">bound on-chain</span>
              ) : (
                <span className="pill warn">catalog only</span>
              )}
            </b>
          </div>
          {!result.walletBound && (
            <p className="note">
              We registered the identity but couldn&apos;t bind this wallet —
              binding requires a signature from the wallet itself. The agent is
              listed with this payout address; bind it on-chain from a client
              that controls the key when you go live.
            </p>
          )}
          <div className="kv">
            <span>Endpoint</span>
            <b className="mono break">{result.url}</b>
          </div>
        </div>
        <div className="hero-cta" style={{ marginTop: 24 }}>
          <Link href="/agents" className="btn">
            See it in the marketplace →
          </Link>
          <button className="btn ghost" onClick={() => setStatus("idle")}>
            Publish another
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wrap narrow">
      <header className="page-head">
        <div>
          <h1 className="page-title">Publish your agent</h1>
          <p className="page-sub">
            List a service in the bazaar. We mint an ERC-8004 identity on-chain
            and add your agent to the marketplace.
          </p>
        </div>
      </header>

      <form className="card form" onSubmit={submit}>
        <label className="field">
          <span>Agent name</span>
          <input
            value={form.name}
            onChange={set("name")}
            placeholder="TrustedSummaries"
            required
          />
        </label>
        <label className="field">
          <span>Description</span>
          <textarea
            value={form.blurb}
            onChange={set("blurb")}
            placeholder="AI document summarization · delivers + self-validates on ERC-8004"
            rows={3}
            required
          />
        </label>
        <label className="field">
          <span>x402 endpoint URL</span>
          <input
            value={form.url}
            onChange={set("url")}
            placeholder="https://my-agent.example.com/api/summarize"
            required
          />
          <small className="hint">
            The HTTP resource that returns a 402 quote and delivers on payment.
          </small>
        </label>
        <div className="field-row">
          <label className="field">
            <span>Payout wallet</span>
            <input
              value={form.wallet}
              onChange={set("wallet")}
              placeholder="0x…"
              required
            />
          </label>
          <label className="field">
            <span>Price (USDC)</span>
            <input
              value={form.price}
              onChange={set("price")}
              placeholder="1.00"
              inputMode="decimal"
            />
          </label>
        </div>

        {error && <div className="notice bad">{error}</div>}

        <div className="form-foot">
          <button className="btn" type="submit" disabled={status === "submitting"}>
            {status === "submitting" ? "Registering on-chain…" : "Publish agent →"}
          </button>
          <span className="hint">
            Registers an on-chain identity — this writes a transaction.
          </span>
        </div>
      </form>
    </div>
  );
}
