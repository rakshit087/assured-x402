import { expect } from "chai";
import hardhat from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

import { createFacilitatorApp } from "../packages/facilitator/app.js";
import {
  escrowTermsNonce,
  signReceiveAuthorization,
} from "./helpers.js";

const { ethers } = hardhat;

describe("Assured x402 facilitator", function () {
  async function bindAgentWallet(identity, owner, agentId, wallet) {
    const network = await ethers.provider.getNetwork();
    const deadline = (await time.latest()) + 240;
    const signature = await wallet.signTypedData(
      {
        name: "ERC8004 Identity Registry",
        version: "1",
        chainId: network.chainId,
        verifyingContract: await identity.getAddress(),
      },
      {
        SetAgentWallet: [
          { name: "agentId", type: "uint256" },
          { name: "newWallet", type: "address" },
          { name: "deadline", type: "uint256" },
        ],
      },
      {
        agentId,
        newWallet: wallet.address,
        deadline,
      },
    );

    await identity
      .connect(owner)
      .setAgentWallet(agentId, wallet.address, deadline, signature);
  }

  async function deployFixture() {
    const [deployer, payer, facilitator, provider, agentOwner] =
      await ethers.getSigners();

    const token = await ethers.deployContract("MockUSDC");
    await token.waitForDeployment();
    await token.mint(payer.address, 100_000_000n);

    const identity = await ethers.deployContract("IdentityRegistry");
    await identity.waitForDeployment();
    const reputation = await ethers.deployContract("ReputationRegistry", [
      await identity.getAddress(),
    ]);
    await reputation.waitForDeployment();
    const validation = await ethers.deployContract("ValidationRegistry", [
      await identity.getAddress(),
    ]);
    await validation.waitForDeployment();
    const tierLens = await ethers.deployContract("ReputationTierLens", [
      await reputation.getAddress(),
    ]);
    await tierLens.waitForDeployment();

    await identity.connect(agentOwner)["register()"]();
    const providerAgentId = 1n;
    await bindAgentWallet(identity, agentOwner, providerAgentId, provider);

    const escrow = await ethers.deployContract("AssuredEscrow", [
      await token.getAddress(),
      await identity.getAddress(),
      await validation.getAddress(),
      await tierLens.getAddress(),
      deployer.address,
      100,
    ]);
    await escrow.waitForDeployment();

    const chain = await ethers.provider.getNetwork();
    const network = `eip155:${chain.chainId}`;
    const app = createFacilitatorApp({
      escrow,
      token,
      signer: facilitator,
      network,
      chainId: chain.chainId,
    });

    return {
      app,
      escrow,
      token,
      payer,
      facilitator,
      providerAgentId,
      network,
    };
  }

  async function buildRequest(fixture, overrides = {}) {
    const now = await time.latest();
    const amount = overrides.amount ?? 1_000_000n;
    const paymentId =
      overrides.paymentId ??
      ethers.keccak256(ethers.toUtf8Bytes("facilitator-payment"));
    const requestHash =
      overrides.requestHash ??
      ethers.keccak256(ethers.toUtf8Bytes("facilitator-request"));
    const payTo = overrides.payTo ?? (await fixture.escrow.getAddress());
    const asset = overrides.asset ?? (await fixture.token.getAddress());
    const deadline = overrides.deadline ?? now + 3_600;
    const providerAgentId =
      overrides.providerAgentId ?? fixture.providerAgentId;
    const nonce = escrowTermsNonce({
      paymentId,
      providerAgentId,
      requestHash,
      deadline,
    });
    const { authorization, signature } = await signReceiveAuthorization({
      token: fixture.token,
      signer: fixture.payer,
      to: overrides.authorizationTo ?? payTo,
      value: overrides.authorizationValue ?? amount,
      validAfter: overrides.validAfter ?? now - 1,
      validBefore: overrides.validBefore ?? now + 1_800,
      nonce: overrides.nonce ?? nonce,
    });

    const requirements = {
      scheme: "exact",
      network: fixture.network,
      asset,
      amount: amount.toString(),
      payTo,
      maxTimeoutSeconds: 3_600,
      extra: {
        paymentId,
        providerAgentId: providerAgentId.toString(),
        requestHash,
        deadline: deadline.toString(),
      },
    };

    return {
      x402Version: 2,
      paymentPayload: {
        x402Version: 2,
        accepted: {
          ...requirements,
          extra: { ...requirements.extra },
        },
        payload: {
          signature: signature.serialized,
          authorization: {
            ...authorization,
            value: authorization.value.toString(),
            validAfter: authorization.validAfter.toString(),
            validBefore: authorization.validBefore.toString(),
          },
        },
      },
      paymentRequirements: requirements,
    };
  }

  async function post(app, path, body) {
    const response = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    return { response, body: await response.json() };
  }

  it("reports health and supported payment kind", async function () {
    const fixture = await deployFixture();

    const health = await fixture.app.request("/health");
    expect(health.status).to.equal(200);
    expect(await health.json()).to.deep.include({
      status: "ok",
      network: fixture.network,
    });

    const supported = await fixture.app.request("/supported");
    expect(supported.status).to.equal(200);
    expect(await supported.json()).to.deep.equal({
      kinds: [
        { x402Version: 2, scheme: "exact", network: fixture.network },
      ],
      extensions: [],
      signers: {
        [fixture.network]: [fixture.facilitator.address],
      },
    });
  });

  it("verifies a valid standard x402 v2 EIP-3009 request", async function () {
    const fixture = await deployFixture();
    const request = await buildRequest(fixture);
    const { response, body } = await post(fixture.app, "/verify", request);

    expect(response.status).to.equal(200);
    expect(body).to.deep.include({
      isValid: true,
      payer: fixture.payer.address,
    });
    expect(body.extra.paymentId).to.equal(
      request.paymentRequirements.extra.paymentId,
    );
  });

  it("rejects authorization values that differ from the quoted amount", async function () {
    const fixture = await deployFixture();
    const request = await buildRequest(fixture, {
      authorizationValue: 2_000_000n,
    });
    const { body } = await post(fixture.app, "/verify", request);

    expect(body).to.deep.include({
      isValid: false,
      invalidReason: "invalid_authorization_value",
    });
  });

  it("rejects escrow metadata changed after the payload was created", async function () {
    const fixture = await deployFixture();
    const request = await buildRequest(fixture);
    request.paymentRequirements.extra.requestHash = ethers.keccak256(
      ethers.toUtf8Bytes("substituted-request"),
    );
    const { body } = await post(fixture.app, "/verify", request);

    expect(body).to.deep.include({
      isValid: false,
      invalidReason: "requirements_mismatch",
    });
  });

  it("rejects an authorization nonce not bound to the escrow terms", async function () {
    const fixture = await deployFixture();
    const request = await buildRequest(fixture, {
      nonce: ethers.keccak256(ethers.toUtf8Bytes("unbound-random-nonce")),
    });
    const { body } = await post(fixture.app, "/verify", request);

    expect(body).to.deep.include({
      isValid: false,
      invalidReason: "invalid_authorization_nonce",
    });
  });

  it("settles atomically and rejects replay on subsequent verification", async function () {
    const fixture = await deployFixture();
    const request = await buildRequest(fixture);
    const paymentId = request.paymentRequirements.extra.paymentId;
    const amount = BigInt(request.paymentRequirements.amount);

    const settled = await post(fixture.app, "/settle", request);
    expect(settled.response.status).to.equal(200);
    expect(settled.body).to.deep.include({
      success: true,
      payer: fixture.payer.address,
      network: fixture.network,
      amount: amount.toString(),
    });
    expect(settled.body.transaction).to.match(/^0x[0-9a-f]{64}$/);

    const payment = await fixture.escrow.payments(paymentId);
    expect(payment.payer).to.equal(fixture.payer.address);
    expect(payment.amount).to.equal(amount);
    expect(payment.status).to.equal(1n);
    expect(
      await fixture.token.balanceOf(await fixture.escrow.getAddress()),
    ).to.equal(amount);

    const replay = await post(fixture.app, "/verify", request);
    expect(replay.body).to.deep.include({
      isValid: false,
      invalidReason: "authorization_used",
    });
  });

  it("returns protocol failures instead of throwing on malformed metadata", async function () {
    const fixture = await deployFixture();
    const request = await buildRequest(fixture);
    request.paymentRequirements.extra.paymentId = "not-bytes32";
    request.paymentPayload.accepted.extra.paymentId = "not-bytes32";

    const { response, body } = await post(fixture.app, "/settle", request);
    expect(response.status).to.equal(200);
    expect(body).to.deep.include({
      success: false,
      errorReason: "invalid_payload",
      transaction: "",
      network: fixture.network,
    });
  });
});
