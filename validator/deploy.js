// Despliega los contratos en las dos anvil y escribe web/config.json
const fs = require("fs");
const { JsonRpcProvider, ContractFactory, NonceManager, parseEther } = require("ethers");
const { wallet, artifact, CONFIG_PATH } = require("./common");

const RPC_A = process.env.RPC_A || "http://127.0.0.1:8545";
const RPC_B = process.env.RPC_B || "http://127.0.0.1:8546";
const VALIDATORS = [1, 2, 3, 5, 6, 7, 8]; // pool de 7 (cuentas anvil; la 4 es el usuario de pruebas)
const COMMITTEE_SIZE = 3; // elegidos al azar en cada época
const THRESHOLD = 2; // confirmaciones necesarias dentro del comité
const EPOCH = Number(process.env.EPOCH || 45); // segundos de vigencia de un comité
const LIMITS = [parseEther("1"), parseEther("1000"), parseEther("5000")]; // min, max por tx, diario

async function deploy(signer, name, args) {
  const a = artifact(name);
  const c = await new ContractFactory(a.abi, a.bytecode.object, signer).deploy(...args);
  await c.waitForDeployment();
  return c;
}

async function main() {
  const pA = new JsonRpcProvider(RPC_A);
  const pB = new JsonRpcProvider(RPC_B);
  const [nA, nB] = await Promise.all([pA.getNetwork(), pB.getNetwork()]);
  const idA = Number(nA.chainId), idB = Number(nB.chainId);
  if (idA === idB) throw new Error("Las dos redes deben tener chainId distinto");

  const sA = new NonceManager(wallet(0).connect(pA));
  const sB = new NonceManager(wallet(0).connect(pB));
  const admin = wallet(0).address;
  const validators = VALIDATORS.map((i) => wallet(i).address);

  // Red A: token original + BridgeLock
  const tka = await deploy(sA, "TestToken", []);
  const lock = await deploy(sA, "BridgeLock", [await tka.getAddress(), [idB, admin, validators, THRESHOLD, COMMITTEE_SIZE, EPOCH, ...LIMITS]]);
  const blockA = await pA.getBlockNumber();

  // Red B: wrapped + BridgeMint
  const wtka = await deploy(sB, "WrappedToken", ["Wrapped Token A", "wTKA"]);
  const mint = await deploy(sB, "BridgeMint", [await wtka.getAddress(), [idA, admin, validators, THRESHOLD, COMMITTEE_SIZE, EPOCH, ...LIMITS]]);
  await (await wtka.setBridge(await mint.getAddress())).wait();
  const blockB = await pB.getBlockNumber();

  const config = {
    threshold: THRESHOLD,
    committeeSize: COMMITTEE_SIZE,
    epochLength: EPOCH,
    validators,
    chains: {
      A: { id: idA, name: "Red A", rpc: RPC_A, bridge: await lock.getAddress(), token: await tka.getAddress(), symbol: "TKA", kind: "lock", fromBlock: 0 },
      B: { id: idB, name: "Red B", rpc: RPC_B, bridge: await mint.getAddress(), token: await wtka.getAddress(), symbol: "wTKA", kind: "mint", fromBlock: 0 },
    },
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  console.log("Desplegado:", JSON.stringify(config, null, 2));
  console.log("blocks", blockA, blockB);
}

main().catch((e) => { console.error(e); process.exit(1); });
