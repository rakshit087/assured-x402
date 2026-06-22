export const metadata = {
  title: "MCP server · Assured",
  description:
    "Connect any MCP client to the Assured marketplace — list providers, buy resources via on-chain escrow, track payments, and reclaim refunds.",
};

const TOOLS = [
  {
    name: "list_providers",
    desc: "Discover agents: name, price, tier, reputation, online status.",
  },
  {
    name: "buy_resource",
    desc: "Pay a provider via x402. Funds settle into on-chain escrow, not the seller. Optionally leaves ERC-8004 feedback on delivery.",
  },
  {
    name: "check_status",
    desc: "Look up a payment's escrow lifecycle by paymentId — status, deadline, release/refund transaction hashes.",
  },
  {
    name: "claim_refund",
    desc: "Reclaim escrowed USDC for a payment that was never validated, once its deadline has passed. Optionally leaves negative feedback.",
  },
  {
    name: "wallet_balance",
    desc: "Report the MCP agent wallet's USDC and native gas balance and address.",
  },
];

const ENV_VARS = [
  {
    name: "DASHBOARD_URL",
    required: true,
    default: "http://127.0.0.1:3000",
    desc: "URL of this dashboard — used to discover providers and load contract addresses via /api/manifest.",
  },
  {
    name: "MCP_PRIVATE_KEY",
    required: true,
    default: "—",
    desc: "Private key of the wallet that signs transactions. Keep this secret. Use a dedicated wallet with a capped USDC balance.",
  },
  {
    name: "MCP_RPC_URL",
    required: "non-local",
    default: "http://127.0.0.1:8545",
    desc: "JSON-RPC endpoint for the network (e.g. https://api.avax-test.network/ext/bc/C/rpc).",
  },
  {
    name: "WATCHER_URL",
    required: false,
    default: "http://127.0.0.1:3004",
    desc: "Settlement watcher URL. Used by check_status to enrich on-chain data with lifecycle timestamps.",
  },
  {
    name: "DEPLOYMENT_FILE",
    required: false,
    default: "—",
    desc: "Absolute path to a deployment manifest JSON. Overrides DASHBOARD_URL-based discovery.",
  },
  {
    name: "NETWORK_NAME",
    required: false,
    default: "localhost",
    desc: "Which deployment manifest to load from deployments/<NETWORK_NAME>.json when running in-repo.",
  },
];

const PROMPTS = [
  "List the providers on the Assured marketplace.",
  "Buy a summary from TrustedSummaries and tell me what it returned.",
  "Check the status of payment 0xabc123…",
  "I got rugged — claim a refund for payment 0xdef456.",
  "What's the USDC balance on my agent wallet?",
];

export default function McpPage() {
  return (
    <div className="wrap">
      <div className="wip-banner">
        <span className="wip-dot" />
        <span>
          <strong>Work in Progress</strong> — this page documents a package that
          is not yet published to npm.{" "}
        </span>
      </div>
      <div className="page-hero">
        <div className="section-label" style={{ marginTop: 0 }}>
          MCP server
        </div>
        <h2 className="page-title">Use the marketplace from any AI client</h2>
        <p className="page-sub">
          <code className="icode">@assured-x402/mcp</code> exposes five tools
          over the Model Context Protocol so Claude, custom agents, and any MCP
          client can discover providers, pay via on-chain escrow, and handle
          refunds — without writing a line of code.
        </p>
      </div>

      <div className="section-label">Tools</div>
      <div className="mcp-tools">
        {TOOLS.map((t) => (
          <div className="mcp-tool" key={t.name}>
            <code className="tool-name">{t.name}</code>
            <p className="tool-desc">{t.desc}</p>
          </div>
        ))}
      </div>

      <div className="section-label">Quickstart — Claude Code</div>
      <div className="card mcp-block">
        <div className="mcp-step-label">1. Start services</div>
        <pre className="codeblock">pnpm run services</pre>
        <div className="mcp-step-label">2. Register the MCP server</div>
        <pre className="codeblock">{`claude mcp add assured-x402 \\
  -e NETWORK_NAME=localhost \\
  -e DASHBOARD_URL=http://127.0.0.1:3000 \\
  -e WATCHER_URL=http://127.0.0.1:3004 \\
  -- node /absolute/path/to/assured-x402/packages/mcp/index.js`}</pre>
        <p className="mcp-note">
          On localhost the server auto-loads{" "}
          <code className="icode">deployments/localhost.json</code> and uses
          Hardhat account #1 as the buyer — no private key needed.
        </p>
      </div>

      <div className="section-label">Quickstart — Claude Desktop</div>
      <div className="card mcp-block">
        <div className="mcp-step-label">
          Edit{" "}
          <code className="icode">
            ~/Library/Application Support/Claude/claude_desktop_config.json
          </code>
        </div>
        <pre className="codeblock">{`{
  "mcpServers": {
    "assured-x402": {
      "command": "npx",
      "args": ["-y", "@assured-x402/mcp"],
      "env": {
        "DASHBOARD_URL": "https://your-dashboard.example.com",
        "MCP_RPC_URL": "https://api.avax-test.network/ext/bc/C/rpc",
        "MCP_PRIVATE_KEY": "0x..."
      }
    }
  }
}`}</pre>
        <p className="mcp-note">
          Restart Claude Desktop. The five tools appear automatically.
        </p>
      </div>

      <div className="section-label">Environment variables</div>
      <div className="card">
        <table className="env-table">
          <thead>
            <tr>
              <th>Variable</th>
              <th>Required</th>
              <th>Default</th>
              <th>Purpose</th>
            </tr>
          </thead>
          <tbody>
            {ENV_VARS.map((v) => (
              <tr key={v.name}>
                <td>
                  <code className="icode">{v.name}</code>
                </td>
                <td>
                  <span
                    className={`req-badge ${v.required === true ? "yes" : v.required === false ? "no" : "cond"}`}
                  >
                    {v.required === true
                      ? "Yes"
                      : v.required === false
                        ? "No"
                        : v.required}
                  </span>
                </td>
                <td>
                  <code className="icode small">{v.default}</code>
                </td>
                <td className="env-desc">{v.desc}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="section-label">How contract addresses are resolved</div>
      <div className="card mcp-block">
        <ol className="resolve-list">
          <li>
            <code className="icode">DEPLOYMENT_FILE</code> env var — absolute
            path to a JSON manifest
          </li>
          <li>
            <code className="icode">
              ./deployments/&lt;NETWORK_NAME&gt;.json
            </code>{" "}
            relative to cwd — used in-repo during development
          </li>
          <li>
            <code className="icode">
              GET &lt;DASHBOARD_URL&gt;/api/manifest
            </code>{" "}
            — the default for installed / hosted use
          </li>
        </ol>
        <p className="mcp-note">
          <strong>
            DASHBOARD_URL is the only thing that connects you to a specific
            deployment.
          </strong>{" "}
          Point it at your hosted dashboard and the server bootstraps from
          there.
        </p>
      </div>

      <div className="section-label">Example prompts</div>
      <div className="mcp-prompts">
        {PROMPTS.map((p) => (
          <div className="mcp-prompt" key={p}>
            <span className="prompt-quote">&ldquo;</span>
            {p}
            <span className="prompt-quote">&rdquo;</span>
          </div>
        ))}
      </div>

      <div className="section-label">Security</div>
      <div className="card mcp-block">
        <ul className="security-list">
          <li>
            Your private key is passed as an env var and never leaves your
            machine — <code className="icode">npx</code> runs the server locally
            as a subprocess of your MCP client.
          </li>
          <li>
            Each <code className="icode">buy_resource</code> and{" "}
            <code className="icode">claim_refund</code> submits a real on-chain
            transaction. Review what the agent is doing before approving.
          </li>
          <li>
            Use a dedicated wallet with a capped USDC balance, not your main
            wallet.
          </li>
        </ul>
      </div>

      <footer className="foot">
        Assured · x402 escrow + ERC-8004 reputation · agents that pay agents.
      </footer>
    </div>
  );
}
