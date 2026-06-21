import { expect } from "chai";
import hardhat from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

import {
  escrowTermsNonce,
  signReceiveAuthorization,
} from "./helpers.js";

const { ethers } = hardhat;

describe("AssuredEscrow settlement", function () {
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
    const [
      deployer,
      payer,
      provider,
      facilitator,
      attacker,
      agentOwner,
      ...clients
    ] = await ethers.getSigners();

    const token = await ethers.deployContract("MockUSDC");
    await token.waitForDeployment();
    await token.mint(payer.address, 100_000_000n);

    const identity = await ethers.deployContract("IdentityRegistry");
    await identity.waitForDeployment();
    const reputation = await ethers.deployContract("ReputationRegistry", [
      await identity.getAddress(),
    ]);
    await reputation.waitForDeployment();
    const tierLens = await ethers.deployContract("ReputationTierLens", [
      await reputation.getAddress(),
    ]);
    await tierLens.waitForDeployment();
    const validation = await ethers.deployContract("ValidationRegistry", [
      await identity.getAddress(),
    ]);
    await validation.waitForDeployment();

    await identity.connect(agentOwner)["register()"]();
    const providerAgentId = 1n;
    await bindAgentWallet(
      identity,
      agentOwner,
      providerAgentId,
      provider,
    );

    const escrow = await ethers.deployContract("AssuredEscrow", [
      await token.getAddress(),
      await identity.getAddress(),
      await validation.getAddress(),
      await tierLens.getAddress(),
      deployer.address,
      100,
    ]);
    await escrow.waitForDeployment();

    return {
      deployer,
      token,
      identity,
      reputation,
      tierLens,
      validation,
      escrow,
      payer,
      provider,
      facilitator,
      attacker,
      agentOwner,
      clients,
      providerAgentId,
    };
  }

  async function buildSettlement(fixture, overrides = {}) {
    const now = await time.latest();
    const value = overrides.value ?? 1_000_000n;
    const paymentId =
      overrides.paymentId ?? ethers.keccak256(ethers.toUtf8Bytes("payment-1"));
    const requestHash =
      overrides.requestHash ??
      ethers.keccak256(ethers.toUtf8Bytes("request-1"));
    const deadline = overrides.deadline ?? now + 3_600;
    const signingAccount = overrides.signingAccount ?? fixture.payer;
    const from = overrides.from ?? fixture.payer.address;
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
      signer: signingAccount,
      from,
      to: await fixture.escrow.getAddress(),
      value,
      validAfter: now - 1,
      validBefore: now + 1_800,
      nonce,
    });

    return {
      authorization,
      signature,
      paymentId,
      providerAgentId,
      requestHash,
      deadline,
    };
  }

  function settle(escrow, facilitator, settlement) {
    const { authorization, signature } = settlement;

    return escrow.connect(facilitator).settleAndRecord(
      authorization.from,
      authorization.value,
      authorization.validAfter,
      authorization.validBefore,
      authorization.nonce,
      signature.v,
      signature.r,
      signature.s,
      settlement.paymentId,
      settlement.providerAgentId,
      settlement.requestHash,
      settlement.deadline,
    );
  }

  async function validatePayment(
    fixture,
    settlement,
    { response = 100, agentId = fixture.providerAgentId } = {},
  ) {
    await fixture.validation
      .connect(fixture.agentOwner)
      .validationRequest(
        fixture.attacker.address,
        agentId,
        "",
        settlement.requestHash,
      );
    await fixture.validation
      .connect(fixture.attacker)
      .validationResponse(
        settlement.requestHash,
        response,
        "",
        ethers.ZeroHash,
        "",
      );

    const status = await fixture.validation.getValidationStatus(
      settlement.requestHash,
    );
    return status.lastUpdate;
  }

  async function requestValidation(
    fixture,
    settlement,
    { agentId = fixture.providerAgentId } = {},
  ) {
    await fixture.validation
      .connect(fixture.agentOwner)
      .validationRequest(
        fixture.attacker.address,
        agentId,
        "",
        settlement.requestHash,
      );
  }

  it("atomically transfers USDC and records a pending payment", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);

    await expect(settle(fixture.escrow, fixture.facilitator, settlement))
      .to.emit(fixture.escrow, "Deposited")
      .withArgs(
        settlement.paymentId,
        fixture.payer.address,
        fixture.providerAgentId,
        settlement.authorization.value,
        settlement.requestHash,
        settlement.deadline,
      );

    const payment = await fixture.escrow.payments(settlement.paymentId);
    expect(payment.payer).to.equal(fixture.payer.address);
    expect(payment.amount).to.equal(settlement.authorization.value);
    expect(payment.providerAgentId).to.equal(fixture.providerAgentId);
    expect(payment.providerWallet).to.equal(fixture.provider.address);
    expect(payment.requestHash).to.equal(settlement.requestHash);
    expect(payment.deadline).to.equal(settlement.deadline);
    expect(payment.disputeWindow).to.equal(3_600);
    expect(payment.status).to.equal(1);
    expect(
      await fixture.token.balanceOf(await fixture.escrow.getAddress()),
    ).to.equal(settlement.authorization.value);
  });

  it("rejects front-running attempts that substitute escrow terms", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    const substituted = {
      ...settlement,
      requestHash: ethers.keccak256(
        ethers.toUtf8Bytes("attacker-controlled-request"),
      ),
      deadline: settlement.deadline + 86_400,
    };

    await expect(
      settle(fixture.escrow, fixture.attacker, substituted),
    ).to.be.revertedWithCustomError(
      fixture.escrow,
      "InvalidAuthorizationNonce",
    );
    expect(
      await fixture.token.authorizationState(
        fixture.payer.address,
        settlement.authorization.nonce,
      ),
    ).to.equal(false);

    await expect(
      settle(fixture.escrow, fixture.facilitator, settlement),
    ).to.emit(fixture.escrow, "Deposited");
  });

  it("derives the payout wallet from the provider identity", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);

    await settle(fixture.escrow, fixture.facilitator, settlement);

    const payment = await fixture.escrow.payments(settlement.paymentId);
    expect(payment.providerWallet).to.equal(fixture.provider.address);
    expect(await fixture.escrow.identity()).to.equal(
      await fixture.identity.getAddress(),
    );
  });

  it("rejects settlement when the provider has no bound wallet", async function () {
    const fixture = await deployFixture();
    await fixture.identity
      .connect(fixture.agentOwner)
      .unsetAgentWallet(fixture.providerAgentId);
    const settlement = await buildSettlement(fixture);

    await expect(
      settle(fixture.escrow, fixture.facilitator, settlement),
    ).to.be.revertedWithCustomError(fixture.escrow, "AgentWalletNotSet");
    expect(
      await fixture.token.authorizationState(
        fixture.payer.address,
        settlement.authorization.nonce,
      ),
    ).to.equal(false);
  });

  it("snapshots the bound wallet so later identity changes cannot redirect payout", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);

    await bindAgentWallet(
      fixture.identity,
      fixture.agentOwner,
      fixture.providerAgentId,
      fixture.attacker,
    );
    const validationTimestamp = await validatePayment(fixture, settlement);
    await time.increaseTo(validationTimestamp + 3_600n);

    const providerBalanceBefore = await fixture.token.balanceOf(
      fixture.provider.address,
    );
    const attackerBalanceBefore = await fixture.token.balanceOf(
      fixture.attacker.address,
    );
    await fixture.escrow.release(settlement.paymentId);

    expect(await fixture.token.balanceOf(fixture.provider.address)).to.equal(
      providerBalanceBefore + 990_000n,
    );
    expect(await fixture.token.balanceOf(fixture.attacker.address)).to.equal(
      attackerBalanceBefore,
    );
  });

  it("rejects zero amounts and zero identifiers before consuming authorization", async function () {
    const cases = [
      {
        overrides: { value: 0n },
        error: "InvalidAmount",
      },
      {
        overrides: { paymentId: ethers.ZeroHash },
        error: "InvalidPaymentId",
      },
      {
        overrides: { requestHash: ethers.ZeroHash },
        error: "InvalidRequestHash",
      },
    ];

    for (const testCase of cases) {
      const fixture = await deployFixture();
      const settlement = await buildSettlement(
        fixture,
        testCase.overrides,
      );

      await expect(
        settle(fixture.escrow, fixture.facilitator, settlement),
      ).to.be.revertedWithCustomError(fixture.escrow, testCase.error);
      expect(
        await fixture.token.authorizationState(
          fixture.payer.address,
          settlement.authorization.nonce,
        ),
      ).to.equal(false);
    }
  });

  it("rejects zero addresses in constructor dependencies", async function () {
    const fixture = await deployFixture();
    const factory = await ethers.getContractFactory("AssuredEscrow");
    const validArguments = [
      await fixture.token.getAddress(),
      await fixture.identity.getAddress(),
      await fixture.validation.getAddress(),
      await fixture.tierLens.getAddress(),
      fixture.deployer.address,
      100,
    ];

    for (const argumentIndex of [0, 1, 2, 3, 4]) {
      const argumentsWithZero = [...validArguments];
      argumentsWithZero[argumentIndex] = ethers.ZeroAddress;

      await expect(
        factory.deploy(...argumentsWithZero),
      ).to.be.revertedWithCustomError(fixture.escrow, "InvalidAddress");
    }
  });

  it("reverts both transfer and metadata when the signature is invalid", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture, {
      signingAccount: fixture.attacker,
      from: fixture.payer.address,
    });

    await expect(
      settle(fixture.escrow, fixture.facilitator, settlement),
    ).to.be.revertedWithCustomError(fixture.token, "InvalidSignature");

    const payment = await fixture.escrow.payments(settlement.paymentId);
    expect(payment.status).to.equal(0);
    expect(
      await fixture.token.balanceOf(await fixture.escrow.getAddress()),
    ).to.equal(0);
  });

  it("rejects duplicate payment IDs without consuming a second authorization", async function () {
    const fixture = await deployFixture();
    const first = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, first);

    const second = await buildSettlement(fixture, {
      paymentId: first.paymentId,
      requestHash: ethers.keccak256(ethers.toUtf8Bytes("request-2")),
    });

    await expect(
      settle(fixture.escrow, fixture.facilitator, second),
    ).to.be.revertedWithCustomError(fixture.escrow, "InvalidStatus");
    expect(
      await fixture.token.authorizationState(
        fixture.payer.address,
        second.authorization.nonce,
      ),
    ).to.equal(false);
  });

  it("snapshots a zero dispute window for trusted providers", async function () {
    const fixture = await deployFixture();

    for (let index = 0; index < 10; index += 1) {
      await fixture.reputation.connect(fixture.clients[index]).giveFeedback(
        fixture.providerAgentId,
        85,
        0,
        "starred",
        "",
        "",
        "",
        ethers.ZeroHash,
      );
    }

    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);

    const payment = await fixture.escrow.payments(settlement.paymentId);
    expect(payment.disputeWindow).to.equal(0);
  });

  it("requires a completed 100/100 validation", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);

    await expect(
      fixture.escrow.release(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "NoValidation");

    await validatePayment(fixture, settlement, { response: 99 });

    await expect(
      fixture.escrow.release(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "ValidationFailed");
  });

  it("rejects validation issued for a different provider agent", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);
    await fixture.identity.connect(fixture.agentOwner)["register()"]();

    await validatePayment(fixture, settlement, { agentId: 2n });

    await expect(
      fixture.escrow.release(settlement.paymentId),
    ).to.be.revertedWithCustomError(
      fixture.escrow,
      "ValidationAgentMismatch",
    );
  });

  it("releases an unknown provider after its dispute window and pays the fee", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);
    const validationTimestamp = await validatePayment(fixture, settlement);

    await expect(
      fixture.escrow.release(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "DisputeWindowActive");

    await time.increaseTo(validationTimestamp + 3_600n);

    const providerBalanceBefore = await fixture.token.balanceOf(
      fixture.provider.address,
    );
    const feeBalanceBefore = await fixture.token.balanceOf(
      fixture.deployer.address,
    );

    await expect(fixture.escrow.release(settlement.paymentId))
      .to.emit(fixture.escrow, "Released")
      .withArgs(settlement.paymentId, 990_000n, 10_000n);

    const payment = await fixture.escrow.payments(settlement.paymentId);
    expect(payment.status).to.equal(2);
    expect(await fixture.token.balanceOf(fixture.provider.address)).to.equal(
      providerBalanceBefore + 990_000n,
    );
    expect(await fixture.token.balanceOf(fixture.deployer.address)).to.equal(
      feeBalanceBefore + 10_000n,
    );
    expect(
      await fixture.token.balanceOf(await fixture.escrow.getAddress()),
    ).to.equal(0);

    await expect(
      fixture.escrow.release(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "InvalidStatus");
  });

  it("releases a trusted provider immediately after validation", async function () {
    const fixture = await deployFixture();

    for (let index = 0; index < 10; index += 1) {
      await fixture.reputation.connect(fixture.clients[index]).giveFeedback(
        fixture.providerAgentId,
        85,
        0,
        "starred",
        "",
        "",
        "",
        ethers.ZeroHash,
      );
    }

    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);
    await validatePayment(fixture, settlement);

    await expect(fixture.escrow.release(settlement.paymentId)).to.emit(
      fixture.escrow,
      "Released",
    );
  });

  it("enforces the 10-minute window for standard providers", async function () {
    const fixture = await deployFixture();

    for (let index = 0; index < 3; index += 1) {
      await fixture.reputation.connect(fixture.clients[index]).giveFeedback(
        fixture.providerAgentId,
        65,
        0,
        "starred",
        "",
        "",
        "",
        ethers.ZeroHash,
      );
    }

    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);
    const payment = await fixture.escrow.payments(settlement.paymentId);
    expect(payment.disputeWindow).to.equal(600);

    const validationTimestamp = await validatePayment(fixture, settlement);
    await expect(
      fixture.escrow.release(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "DisputeWindowActive");

    await time.increaseTo(validationTimestamp + 600n);
    await expect(fixture.escrow.release(settlement.paymentId)).to.emit(
      fixture.escrow,
      "Released",
    );
  });

  it("rejects refunds until strictly after the payment deadline", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);

    await time.increaseTo(BigInt(settlement.deadline) - 1n);
    await expect(
      fixture.escrow.claimRefund(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "DeadlineNotReached");
  });

  it("lets anyone trigger a refund that always returns funds to the payer", async function () {
    const fixture = await deployFixture();
    const payerBalanceBefore = await fixture.token.balanceOf(
      fixture.payer.address,
    );
    const attackerBalanceBefore = await fixture.token.balanceOf(
      fixture.attacker.address,
    );
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);
    await time.increaseTo(BigInt(settlement.deadline) + 1n);

    await expect(
      fixture.escrow
        .connect(fixture.attacker)
        .claimRefund(settlement.paymentId),
    )
      .to.emit(fixture.escrow, "Refunded")
      .withArgs(settlement.paymentId, settlement.authorization.value);

    const payment = await fixture.escrow.payments(settlement.paymentId);
    expect(payment.status).to.equal(3);
    expect(await fixture.token.balanceOf(fixture.payer.address)).to.equal(
      payerBalanceBefore,
    );
    expect(await fixture.token.balanceOf(fixture.attacker.address)).to.equal(
      attackerBalanceBefore,
    );
    expect(
      await fixture.token.balanceOf(await fixture.escrow.getAddress()),
    ).to.equal(0);
  });

  it("allows refund when validation is missing, incomplete, or failed", async function () {
    for (const validationState of ["missing", "incomplete", "failed"]) {
      const fixture = await deployFixture();
      const settlement = await buildSettlement(fixture);
      await settle(fixture.escrow, fixture.facilitator, settlement);

      if (validationState === "incomplete") {
        await requestValidation(fixture, settlement);
      } else if (validationState === "failed") {
        await validatePayment(fixture, settlement, { response: 0 });
      }

      await time.increaseTo(BigInt(settlement.deadline) + 1n);
      await expect(
        fixture.escrow.claimRefund(settlement.paymentId),
      ).to.emit(fixture.escrow, "Refunded");
    }
  });

  it("blocks refund when the provider has a passing validation", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);
    await validatePayment(fixture, settlement);
    await time.increaseTo(BigInt(settlement.deadline) + 1n);

    await expect(
      fixture.escrow.claimRefund(settlement.paymentId),
    ).to.be.revertedWithCustomError(
      fixture.escrow,
      "PassingValidationExists",
    );
  });

  it("treats refund as terminal even if validation arrives later", async function () {
    const fixture = await deployFixture();
    const settlement = await buildSettlement(fixture);
    await settle(fixture.escrow, fixture.facilitator, settlement);
    await time.increaseTo(BigInt(settlement.deadline) + 1n);
    await fixture.escrow.claimRefund(settlement.paymentId);

    await validatePayment(fixture, settlement);

    await expect(
      fixture.escrow.release(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "InvalidStatus");
    await expect(
      fixture.escrow.claimRefund(settlement.paymentId),
    ).to.be.revertedWithCustomError(fixture.escrow, "InvalidStatus");
  });
});
