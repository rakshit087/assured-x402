import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import hardhat from "hardhat";

const { ethers, network } = hardhat;

const LOCAL_NETWORKS = new Set(["hardhat", "localhost"]);
const DEFAULT_LOCAL_BUYER_BALANCE = 1_000n * 10n ** 6n;
const TEST_NETWORKS = new Set(["hardhat", "localhost", "fuji"]);
const FUJI_USDC_ADDRESS = "0x5425890298aed601595a70ab815c96711a31bc65";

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

async function resolveUsdc(isLocal, buyerAddress) {
  const useMockUsdc =
    isLocal || process.env.USE_MOCK_USDC?.trim().toLowerCase() === "1";

  if (useMockUsdc) {
    if (!TEST_NETWORKS.has(network.name)) {
      throw new Error("MockUSDC may only be deployed on local networks or Fuji");
    }
    if (!ethers.isAddress(buyerAddress)) {
      throw new Error("A valid buyer address is required when using MockUSDC");
    }

    const deployment = await deploy("MockUSDC");
    const transaction = await deployment.contract.mint(
      buyerAddress,
      DEFAULT_LOCAL_BUYER_BALANCE,
    );
    await transaction.wait();
    console.log(
      `Funded buyer ${buyerAddress} with ${ethers.formatUnits(
        DEFAULT_LOCAL_BUYER_BALANCE,
        6,
      )} USDC`,
    );

    return {
      ...deployment,
      isMock: true,
    };
  }

  const address =
    process.env.USDC_ADDRESS ||
    (network.name === "fuji" ? FUJI_USDC_ADDRESS : null);
  if (!ethers.isAddress(address)) {
    throw new Error(
      "USDC_ADDRESS must be set to a valid token address for non-local deployments",
    );
  }

  const code = await ethers.provider.getCode(address);
  if (code === "0x") {
    throw new Error(`USDC_ADDRESS has no deployed bytecode: ${address}`);
  }

  const token = new ethers.Contract(
    address,
    [
      "function name() view returns (string)",
      "function version() view returns (string)",
      "function decimals() view returns (uint8)",
      "function authorizationState(address,bytes32) view returns (bool)",
    ],
    ethers.provider,
  );
  const [tokenName, tokenVersion, decimals] = await Promise.all([
    token.name(),
    token.version(),
    token.decimals(),
  ]);
  await token.authorizationState(
    "0x0000000000000000000000000000000000000001",
    ethers.ZeroHash,
  );
  const expectedName = process.env.USDC_EIP712_NAME ?? "USD Coin";
  const expectedVersion = process.env.USDC_EIP712_VERSION ?? "2";
  if (tokenName !== expectedName || tokenVersion !== expectedVersion) {
    throw new Error(
      `USDC EIP-712 domain mismatch: expected ${expectedName} v${expectedVersion}, ` +
        `received ${tokenName} v${tokenVersion}`,
    );
  }
  if (decimals !== 6n) {
    throw new Error(`USDC must use 6 decimals; received ${decimals}`);
  }

  console.log(
    `USDC: ${address} (${tokenName}, version ${tokenVersion}, ${decimals} decimals)`,
  );
  return {
    contract: token,
    address,
    transactionHash: null,
    isMock: false,
  };
}

async function provisionProvider(identity, owner, provider, label = "provider") {
  const registerTransaction = await identity.connect(owner)["register()"]();
  await registerTransaction.wait();
  const agentId = await identity.totalAgents();
  const chain = await ethers.provider.getNetwork();
  const latestBlock = await ethers.provider.getBlock("latest");
  const deadline = latestBlock.timestamp + 240;
  const signature = await provider.signTypedData(
    {
      name: "ERC8004 Identity Registry",
      version: "1",
      chainId: chain.chainId,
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
      newWallet: provider.address,
      deadline,
    },
  );
  const bindTransaction = await identity
    .connect(owner)
    .setAgentWallet(agentId, provider.address, deadline, signature);
  await bindTransaction.wait();

  console.log(`${label} agent: ${agentId} (${provider.address})`);
  return { agentId: agentId.toString(), wallet: provider.address };
}

async function persistAgentIds(providerAgentId, rugProviderAgentId) {
  const envPath = path.resolve(".env");
  let contents;
  try {
    contents = await readFile(envPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  const values = {
    PROVIDER_AGENT_ID: providerAgentId,
    RUG_PROVIDER_AGENT_ID: rugProviderAgentId,
  };
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`^${key}=.*$`, "m");
    if (pattern.test(contents)) {
      contents = contents.replace(pattern, `${key}=${value}`);
    } else {
      contents += `${contents.endsWith("\n") ? "" : "\n"}${key}=${value}\n`;
    }
  }

  await writeFile(envPath, contents);
  console.log(`Updated provider agent IDs in ${envPath}`);
}

async function main() {
  const [deployer, buyer, , localProvider, , localRugProvider] =
    await ethers.getSigners();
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

  const buyerSigner = isLocal
    ? buyer
    : process.env.BUYER_PRIVATE_KEY
      ? new ethers.Wallet(process.env.BUYER_PRIVATE_KEY, ethers.provider)
      : null;
  if (!buyerSigner) {
    throw new Error("BUYER_PRIVATE_KEY is required for non-local deployments");
  }

  const providerSigner = isLocal
    ? localProvider
    : process.env.SELLER_PRIVATE_KEY
      ? new ethers.Wallet(process.env.SELLER_PRIVATE_KEY, ethers.provider)
      : null;
  if (!providerSigner) {
    throw new Error("SELLER_PRIVATE_KEY is required for non-local deployments");
  }

  const rugProviderSigner = isLocal
    ? localRugProvider
    : process.env.RUG_SELLER_PRIVATE_KEY
      ? new ethers.Wallet(process.env.RUG_SELLER_PRIVATE_KEY, ethers.provider)
      : providerSigner;

  const usdc = await resolveUsdc(isLocal, buyerSigner.address);
  const identity = await deploy("IdentityRegistry");
  const provider = await provisionProvider(
    identity.contract,
    deployer,
    providerSigner,
    "provider",
  );
  const rugProvider = await provisionProvider(
    identity.contract,
    deployer,
    rugProviderSigner,
    "rug provider",
  );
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
    buyer: buyerSigner.address,
    provider,
    rugProvider,
    feeReceiver,
    feeBps,
    contracts: {
      usdc: {
        address: usdc.address,
        contract: usdc.isMock ? "MockUSDC" : "USDC",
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
  await persistAgentIds(provider.agentId, rugProvider.agentId);

  console.log(`Deployment manifest: ${manifestPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
