export const metadata = {
  title: "SDK · Assured",
  description:
    "JavaScript SDK for paying x402-gated endpoints, claiming escrow refunds, and submitting ERC-8004 reputation feedback.",
};

const FUNCTIONS = [
  {
    name: "payForResource",
    desc: "Fetch a paid endpoint and handle the entire x402 v2 handshake automatically — parse the 402, sign the gasless USDC authorization, retry with the payment header attached, and return the response.",
  },
  {
    name: "waitForRefund",
    desc: "Poll an escrow payment until its deadline passes, then submit the permissionless claimRefund() transaction. Funds always return to the original payer.",
  },
  {
    name: "submitFeedback",
    desc: "Post an ERC-8004 reputation score for a provider agent. High score for delivery, low score after a rug — feeds the marketplace trust tier.",
  },
];

const PAY_PARAMS = [
  {
    name: "url",
    required: true,
    type: "string",
    desc: "The endpoint URL to fetch.",
  },
  {
    name: "signer",
    required: true,
    type: "ethers.Signer",
    desc: "Wallet that signs the EIP-712 USDC authorization.",
  },
  {
    name: "chainId",
    required: true,
    type: "number",
    desc: "Chain ID of the network (e.g. 43113 for Fuji, 31337 for local Hardhat).",
  },
  {
    name: "tokenAddress",
    required: true,
    type: "string",
    desc: "Address of the USDC token contract on that chain.",
  },
  {
    name: "expectedNetwork",
    required: false,
    type: "string",
    desc: "Reject servers that quote a different network name.",
  },
  {
    name: "expectedEscrow",
    required: false,
    type: "string",
    desc: "Reject servers that quote a different escrow address.",
  },
  {
    name: "tokenName",
    required: false,
    type: "string",
    desc: 'EIP-712 token name used in the typed-data domain. Default: "USD Coin".',
  },
  {
    name: "tokenVersion",
    required: false,
    type: "string",
    desc: 'EIP-712 token version used in the typed-data domain. Default: "2".',
  },
  {
    name: "requestInit",
    required: false,
    type: "RequestInit",
    desc: "Additional fetch options forwarded to both the probe request and the paid retry (method, body, extra headers, etc.).",
  },
];

const REFUND_PARAMS = [
  {
    name: "escrow",
    required: true,
    type: "ethers.Contract",
    desc: "AssuredEscrow contract instance connected to a provider.",
  },
  {
    name: "signer",
    required: true,
    type: "ethers.Signer",
    desc: "Wallet that submits the claimRefund() transaction.",
  },
  {
    name: "paymentId",
    required: true,
    type: "bytes32",
    desc: "The paymentId returned inside paymentPayload from payForResource.",
  },
  {
    name: "pollIntervalMs",
    required: false,
    type: "number",
    desc: "Milliseconds between on-chain polls. Default: 2000.",
  },
  {
    name: "maxAttempts",
    required: false,
    type: "number",
    desc: "Maximum number of polls before throwing. Default: 60.",
  },
];

const FEEDBACK_PARAMS = [
  {
    name: "reputation",
    required: true,
    type: "ethers.Contract",
    desc: "ReputationRegistry contract instance connected to a provider.",
  },
  {
    name: "signer",
    required: true,
    type: "ethers.Signer",
    desc: "Buyer wallet. Must be a different address than the provider — the registry rejects self-feedback.",
  },
  {
    name: "agentId",
    required: true,
    type: "number",
    desc: "Provider's on-chain agent ID (from the catalog or paymentRequired.extra.providerAgentId).",
  },
  {
    name: "score",
    required: true,
    type: "number",
    desc: "Reputation score 0–100. Use 100 for a successful delivery, 0–10 after a rug.",
  },
  {
    name: "tag",
    required: false,
    type: "string",
    desc: 'Feedback category tag read by the tier lens. Default: "starred".',
  },
  {
    name: "endpoint",
    required: false,
    type: "string",
    desc: "Provider endpoint the feedback applies to.",
  },
  {
    name: "feedbackURI",
    required: false,
    type: "string",
    desc: "Optional IPFS/HTTPS URI linking to detailed feedback content.",
  },
  {
    name: "feedbackHash",
    required: false,
    type: "bytes32",
    desc: "Optional keccak256 hash of the feedback content for on-chain verification.",
  },
];

function ParamTable({ params }) {
  return (
    <div className="card">
      <table className="param-table">
        <thead>
          <tr>
            <th>Parameter</th>
            <th>Required</th>
            <th>Type</th>
            <th>Description</th>
          </tr>
        </thead>
        <tbody>
          {params.map((p) => (
            <tr key={p.name}>
              <td>
                <code className="icode">{p.name}</code>
              </td>
              <td>
                <span className={`req-badge ${p.required ? "yes" : "no"}`}>
                  {p.required ? "Yes" : "No"}
                </span>
              </td>
              <td>
                <span className="param-type">{p.type}</span>
              </td>
              <td className="param-desc">{p.desc}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SdkPage() {
  return (
    <div className="wrap">
      <div className="wip-banner">
        <span className="wip-dot" />
        <span>
          <strong>Work in Progress</strong> — the SDK is not yet published to
          npm. Use{" "}
          <code className="icode">packages/buyer/client.js</code> directly from
          the monorepo until <code className="icode">@assured-x402/sdk</code> is
          released.
        </span>
      </div>

      <div className="page-hero">
        <div className="section-label" style={{ marginTop: 0 }}>
          SDK
        </div>
        <h2 className="page-title">Pay x402 endpoints from JavaScript</h2>
        <p className="page-sub">
          <code className="icode">@assured-x402/sdk</code> wraps the buyer
          side of the x402 v2 protocol into three functions — fetch and pay,
          claim a refund, and submit reputation feedback — so you never have to
          touch raw HTTP headers or on-chain calls directly.
        </p>
      </div>

      <div className="section-label">Exported functions</div>
      <div className="sdk-fns">
        {FUNCTIONS.map((f) => (
          <div className="sdk-fn" key={f.name}>
            <code className="fn-name">{f.name}</code>
            <p className="fn-desc">{f.desc}</p>
          </div>
        ))}
      </div>

      <div className="section-label">Installation</div>
      <div className="card mcp-block">
        <div className="mcp-step-label">npm</div>
        <pre className="codeblock">npm install @assured-x402/sdk ethers</pre>
        <div className="mcp-step-label">pnpm</div>
        <pre className="codeblock">pnpm add @assured-x402/sdk ethers</pre>
        <p className="mcp-note">
          Requires <code className="icode">ethers</code> v6. The SDK is ESM-only.
        </p>
      </div>

      <div className="section-label">Quickstart</div>
      <div className="card mcp-block">
        <div className="mcp-step-label">Pay for a resource</div>
        <pre className="codeblock">{`import { payForResource } from "@assured-x402/sdk";
import { ethers } from "ethers";

const provider = new ethers.BrowserProvider(window.ethereum);
const signer = await provider.getSigner();

const result = await payForResource({
  url: "https://provider.example.com/summarise",
  signer,
  chainId: 43113,              // Avalanche Fuji
  tokenAddress: "0x...",       // USDC on Fuji
});

if (result.paid) {
  console.log("delivered:", result.body);
}`}</pre>
        <div className="mcp-step-label" style={{ marginTop: 20 }}>
          Claim a refund after a missed deadline
        </div>
        <pre className="codeblock">{`import { waitForRefund } from "@assured-x402/sdk";

const refund = await waitForRefund({
  escrow,         // ethers.Contract for AssuredEscrow
  signer,
  paymentId: result.paymentPayload.accepted.extra.paymentId,
});

console.log("refunded:", refund.amount, "wei");`}</pre>
        <div className="mcp-step-label" style={{ marginTop: 20 }}>
          Leave reputation feedback
        </div>
        <pre className="codeblock">{`import { submitFeedback } from "@assured-x402/sdk";

await submitFeedback({
  reputation,   // ethers.Contract for ReputationRegistry
  signer,
  agentId: result.paymentRequired.accepts[0].extra.providerAgentId,
  score: 95,
});`}</pre>
      </div>

      <div className="section-label">payForResource — parameters</div>
      <ParamTable params={PAY_PARAMS} />

      <div className="section-label">payForResource — return value</div>
      <div className="card return-block">
        <div className="return-row">
          <span className="return-key">paid</span>
          <span className="return-val">
            <code className="icode">boolean</code> — false if the server
            responded with a non-402 status immediately (no payment was
            attempted).
          </span>
        </div>
        <div className="return-row">
          <span className="return-key">response</span>
          <span className="return-val">
            The raw <code className="icode">Response</code> object from the
            final fetch.
          </span>
        </div>
        <div className="return-row">
          <span className="return-key">body</span>
          <span className="return-val">
            Parsed JSON body of the response, or raw text if not valid JSON.
          </span>
        </div>
        <div className="return-row">
          <span className="return-key">paymentRequired</span>
          <span className="return-val">
            Decoded <code className="icode">PAYMENT-REQUIRED</code> header — contains the accepted escrow terms,{" "}
            <code className="icode">providerAgentId</code>,{" "}
            <code className="icode">paymentId</code>, and deadline.
          </span>
        </div>
        <div className="return-row">
          <span className="return-key">paymentPayload</span>
          <span className="return-val">
            The signed payload that was sent — includes the EIP-712 authorization
            and signature.
          </span>
        </div>
        <div className="return-row">
          <span className="return-key">paymentResponse</span>
          <span className="return-val">
            Decoded <code className="icode">PAYMENT-RESPONSE</code> header
            confirming settlement success.
          </span>
        </div>
      </div>

      <div className="section-label">waitForRefund — parameters</div>
      <ParamTable params={REFUND_PARAMS} />

      <div className="section-label">submitFeedback — parameters</div>
      <ParamTable params={FEEDBACK_PARAMS} />

      <div className="section-label">How payment works</div>
      <div className="card mcp-block">
        <ol className="resolve-list">
          <li>
            The SDK makes a plain <code className="icode">GET</code> (or
            whatever <code className="icode">requestInit.method</code> you set)
            to the URL.
          </li>
          <li>
            If the server returns <code className="icode">402</code>, the SDK
            reads the{" "}
            <code className="icode">PAYMENT-REQUIRED</code> header, validates
            the escrow terms, and builds an EIP-712{" "}
            <code className="icode">ReceiveWithAuthorization</code> — a gasless
            signed USDC transfer.
          </li>
          <li>
            The signed authorization is encoded into a{" "}
            <code className="icode">PAYMENT-SIGNATURE</code> header and the
            request is retried.
          </li>
          <li>
            The seller verifies the signature, locks the USDC in the escrow
            contract, delivers the resource, and returns a{" "}
            <code className="icode">PAYMENT-RESPONSE</code> header confirming
            settlement.
          </li>
        </ol>
        <p className="mcp-note">
          The buyer&apos;s private key never leaves their device. The seller
          never receives USDC directly — funds go into the escrow contract and
          are only released after successful validation.
        </p>
      </div>

      <footer className="foot">
        Assured · x402 escrow + ERC-8004 reputation · agents that pay agents.
      </footer>
    </div>
  );
}
