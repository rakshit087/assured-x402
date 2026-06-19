import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import hardhat from "hardhat";

const { ethers, network } = hardhat;

const LOCAL_NETWORKS = new Set(["hardhat", "localhost"]);
const DEFAULT_LOCAL_BUYER_BALANCE = 1_000n * 10n ** 6n;

function readFeeBps() {
  const feeBps = Number.parseInt(process.env.FEE_BPS ?? "100", 10);

  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 500) {
    throw new Error("FEE_BPS must be an integer between 0 and 500");
  }

  return feeBps;
}

async function deploy(name, constructorArgs = []) {
  const contract = await ethers.deployContract(name, constructorArgs);
  await contract.waitForDeployment();

  const deploymentTransaction = contract.deploymentTransaction();
  const receipt = await deploymentTransaction.wait();
  const address = await contract.getAddress();

  console.log(`${name}: ${address}`);

  return {
    contract,
    address,
    transactionHash: receipt.hash,
  };
}

async function resolveUsdc(isLocal, buyer) {
  if (isLocal) {
    const deployment = await deploy("MockUSDC");
    const transaction = await deployment.contract.mint(
      buyer.address,
      DEFAULT_LOCAL_BUYER_BALANCE,
    );
    await transaction.wait();
    console.log(
      `Funded local buyer ${buyer.address} with ${ethers.formatUnits(
        DEFAULT_LOCAL_BUYER_BALANCE,
        6,
      )} USDC`,
    );

    return {
      ...deployment,
      isMock: true,
    };
  }

  const address = process.env.USDC_ADDRESS;
  if (!ethers.isAddress(address)) {
    throw new Error(
      "USDC_ADDRESS must be set to a valid token address for non-local deployments",
    );
  }

  const code = await ethers.provider.getCode(address);
  if (code === "0x") {
    throw new Error(`USDC_ADDRESS has no deployed bytecode: ${address}`);
  }

  console.log(`USDC: ${address} (existing contract)`);
  return {
    contract: await ethers.getContractAt("IERC20", address),
    address,
    transactionHash: null,
    isMock: false,
  };
}

async function main() {
  const [deployer, buyer] = await ethers.getSigners();
  const chain = await ethers.provider.getNetwork();
  const isLocal = LOCAL_NETWORKS.has(network.name);
  const feeBps = readFeeBps();
  const feeReceiver = process.env.FEE_RECEIVER || deployer.address;

  if (!ethers.isAddress(feeReceiver)) {
    throw new Error("FEE_RECEIVER must be a valid address");
  }

  console.log(`Network: ${network.name} (${chain.chainId})`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Fee receiver: ${feeReceiver}`);
  console.log(`Fee: ${feeBps} bps`);

  const usdc = await resolveUsdc(isLocal, buyer);
  const identity = await deploy("IdentityRegistry");
  const reputation = await deploy("ReputationRegistry", [identity.address]);
  const validation = await deploy("ValidationRegistry", [identity.address]);
  const tierLens = await deploy("ReputationTierLens", [reputation.address]);
  const escrow = await deploy("AssuredEscrow", [
    usdc.address,
    identity.address,
    validation.address,
    tierLens.address,
    feeReceiver,
    feeBps,
  ]);

  const manifest = {
    network: network.name,
    chainId: chain.chainId.toString(),
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    buyer: isLocal ? buyer.address : null,
    feeReceiver,
    feeBps,
    contracts: {
      usdc: {
        address: usdc.address,
        contract: usdc.isMock ? "MockUSDC" : "IERC20",
        deploymentTransaction: usdc.transactionHash,
      },
      identityRegistry: {
        address: identity.address,
        deploymentTransaction: identity.transactionHash,
      },
      reputationRegistry: {
        address: reputation.address,
        deploymentTransaction: reputation.transactionHash,
      },
      validationRegistry: {
        address: validation.address,
        deploymentTransaction: validation.transactionHash,
      },
      reputationTierLens: {
        address: tierLens.address,
        deploymentTransaction: tierLens.transactionHash,
      },
      assuredEscrow: {
        address: escrow.address,
        deploymentTransaction: escrow.transactionHash,
      },
    },
  };

  const deploymentsDirectory = path.resolve("deployments");
  const manifestPath = path.join(deploymentsDirectory, `${network.name}.json`);
  await mkdir(deploymentsDirectory, { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(`Deployment manifest: ${manifestPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
