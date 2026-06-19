import { readFile } from "node:fs/promises";
import path from "node:path";

import hardhat from "hardhat";

const { ethers, network } = hardhat;

function assertEqual(actual, expected, label) {
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`${label}: expected ${expected}, received ${actual}`);
  }
}

async function main() {
  const manifestPath = path.resolve(
    "deployments",
    `${network.name}.json`,
  );
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const chain = await ethers.provider.getNetwork();

  if (manifest.chainId !== chain.chainId.toString()) {
    throw new Error(
      `Chain ID mismatch: manifest=${manifest.chainId}, RPC=${chain.chainId}`,
    );
  }

  for (const [name, deployment] of Object.entries(manifest.contracts)) {
    const code = await ethers.provider.getCode(deployment.address);
    if (code === "0x") {
      throw new Error(`${name} has no bytecode at ${deployment.address}`);
    }
  }

  const identityAddress = manifest.contracts.identityRegistry.address;
  const reputationAddress = manifest.contracts.reputationRegistry.address;
  const validationAddress = manifest.contracts.validationRegistry.address;
  const tierLensAddress = manifest.contracts.reputationTierLens.address;
  const usdcAddress = manifest.contracts.usdc.address;
  const escrowAddress = manifest.contracts.assuredEscrow.address;

  const reputation = await ethers.getContractAt(
    "ReputationRegistry",
    reputationAddress,
  );
  const validation = await ethers.getContractAt(
    "ValidationRegistry",
    validationAddress,
  );
  const tierLens = await ethers.getContractAt(
    "ReputationTierLens",
    tierLensAddress,
  );
  const escrow = await ethers.getContractAt("AssuredEscrow", escrowAddress);
  const identity = await ethers.getContractAt(
    "IdentityRegistry",
    identityAddress,
  );

  assertEqual(
    await reputation.getIdentityRegistry(),
    identityAddress,
    "ReputationRegistry identity",
  );
  assertEqual(
    await validation.getIdentityRegistry(),
    identityAddress,
    "ValidationRegistry identity",
  );
  assertEqual(
    await tierLens.reputation(),
    reputationAddress,
    "ReputationTierLens reputation",
  );
  assertEqual(await escrow.usdc(), usdcAddress, "AssuredEscrow USDC");
  assertEqual(
    await escrow.identity(),
    identityAddress,
    "AssuredEscrow identity",
  );
  assertEqual(
    await escrow.validation(),
    validationAddress,
    "AssuredEscrow validation",
  );
  assertEqual(
    await escrow.tierLens(),
    tierLensAddress,
    "AssuredEscrow tier lens",
  );
  assertEqual(
    await escrow.feeReceiver(),
    manifest.feeReceiver,
    "AssuredEscrow fee receiver",
  );

  const onChainFeeBps = await escrow.feeBps();
  if (onChainFeeBps !== BigInt(manifest.feeBps)) {
    throw new Error(
      `Fee mismatch: manifest=${manifest.feeBps}, contract=${onChainFeeBps}`,
    );
  }

  if (manifest.buyer && manifest.contracts.usdc.contract === "MockUSDC") {
    const token = await ethers.getContractAt("MockUSDC", usdcAddress);
    const buyerBalance = await token.balanceOf(manifest.buyer);
    const expectedBalance = 1_000n * 10n ** 6n;

    if (buyerBalance !== expectedBalance) {
      throw new Error(
        `Buyer balance mismatch: expected ${expectedBalance}, received ${buyerBalance}`,
      );
    }

    console.log(
      `Buyer balance: ${ethers.formatUnits(buyerBalance, 6)} USDC`,
    );
  }

  if (manifest.provider) {
    assertEqual(
      await identity.getAgentWallet(manifest.provider.agentId),
      manifest.provider.wallet,
      "Local provider wallet",
    );
  }

  console.log(`Smoke test passed for ${network.name} (${chain.chainId})`);
  console.log(`Escrow: ${escrowAddress}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
