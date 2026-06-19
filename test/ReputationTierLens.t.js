import { expect } from "chai";
import hardhat from "hardhat";

const { ethers } = hardhat;

describe("ReputationTierLens", function () {
  async function deployFixture() {
    const [deployer, agentOwner, ...clients] = await ethers.getSigners();
    const identity = await ethers.deployContract("IdentityRegistry");
    await identity.waitForDeployment();

    const reputation = await ethers.deployContract("ReputationRegistry", [
      await identity.getAddress(),
    ]);
    await reputation.waitForDeployment();

    const lens = await ethers.deployContract("ReputationTierLens", [
      await reputation.getAddress(),
    ]);
    await lens.waitForDeployment();

    return { identity, reputation, lens, agentOwner, clients };
  }

  async function registerAgent(identity, agentOwner) {
    const agentId = (await identity.totalAgents()) + 1n;
    await identity.connect(agentOwner)["register()"]();
    return agentId;
  }

  async function giveFeedback({
    reputation,
    clients,
    agentId,
    count,
    value,
    valueDecimals = 0,
    tag1 = "starred",
  }) {
    for (let index = 0; index < count; index += 1) {
      const client = clients[index % clients.length];
      await reputation.connect(client).giveFeedback(
        agentId,
        value,
        valueDecimals,
        tag1,
        "",
        "",
        "",
        ethers.ZeroHash,
      );
    }
  }

  it("returns UNKNOWN when the agent has no quality feedback", async function () {
    const { identity, reputation, lens, agentOwner, clients } =
      await deployFixture();
    const agentId = await registerAgent(identity, agentOwner);

    await giveFeedback({
      reputation,
      clients,
      agentId,
      count: 10,
      value: 100,
      tag1: "uptime",
    });

    expect(await lens.getTier(agentId)).to.equal(0);
  });

  it("returns STANDARD with at least 3 ratings averaging 65/100", async function () {
    const { identity, reputation, lens, agentOwner, clients } =
      await deployFixture();
    const agentId = await registerAgent(identity, agentOwner);

    await giveFeedback({
      reputation,
      clients,
      agentId,
      count: 3,
      value: 6500,
      valueDecimals: 2,
    });

    expect(await lens.getTier(agentId)).to.equal(1);
  });

  it("returns TRUSTED with at least 10 ratings averaging 85/100", async function () {
    const { identity, reputation, lens, agentOwner, clients } =
      await deployFixture();
    const agentId = await registerAgent(identity, agentOwner);

    await giveFeedback({
      reputation,
      clients,
      agentId,
      count: 10,
      value: 85,
    });

    expect(await lens.getTier(agentId)).to.equal(2);
  });

  it("requires both the score and feedback-count thresholds", async function () {
    const { identity, reputation, lens, agentOwner, clients } =
      await deployFixture();
    const lowCountAgentId = await registerAgent(identity, agentOwner);
    const lowScoreAgentId = await registerAgent(identity, agentOwner);

    await giveFeedback({
      reputation,
      clients,
      agentId: lowCountAgentId,
      count: 2,
      value: 100,
    });
    await giveFeedback({
      reputation,
      clients,
      agentId: lowScoreAgentId,
      count: 10,
      value: 64,
    });

    expect(await lens.getTier(lowCountAgentId)).to.equal(0);
    expect(await lens.getTier(lowScoreAgentId)).to.equal(0);
  });
});
