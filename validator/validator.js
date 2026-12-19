// Validador externo: vigila `Initiated` en una red y llama a `confirm` en la otra.
// Uso: VALIDATOR_INDEX=1 node validator/validator.js   (o KEY=0x... para una clave propia)
const fs = require("fs");
const { JsonRpcProvider, Contract, Wallet } = require("ethers");
const { wallet, artifact, CONFIG_PATH } = require("./common");

const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const idx = Number(process.env.VALIDATOR_INDEX || 1);
const signerBase = process.env.KEY ? new Wallet(process.env.KEY) : wallet(idx);
const POLL_MS = Number(process.env.POLL_MS || 1000);
const CONFIRMATIONS = Number(process.env.CONFIRMATIONS || 0); // bloques de espera antes de firmar (reorgs)
const TAG = `[validador ${signerBase.address.slice(0, 8)}]`;
const abi = artifact("BridgeBase").abi;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), TAG, ...a);

function side(key) {
  const c = cfg.chains[key];
  const provider = new JsonRpcProvider(c.rpc, undefined, { staticNetwork: true });
  return { key, c, provider, contract: new Contract(c.bridge, abi, provider), // Sin NonceManager: si una tx revierte se desincroniza del nodo y las siguientes se cuelgan
    signer: signerBase.connect(provider) };
}

const A = side("A"), B = side("B");
// Cada dirección: origen -> destino
const routes = [{ src: A, dst: B }, { src: B, dst: A }];

const state = routes.map((r) => ({ ...r, cursor: r.src.c.fromBlock || 0, pending: new Map(), lastErr: new Map() }));

async function scan(s) {
  const head = (await s.src.provider.getBlockNumber()) - CONFIRMATIONS;
  if (head < s.cursor) return;
  const logs = await s.src.contract.queryFilter(s.src.contract.filters.Initiated(), s.cursor, head);
  for (const l of logs) {
    const [nonce, , to, amount] = [l.args.nonce, l.args.from, l.args.to, l.args.amount];
    s.pending.set(`${nonce}`, { nonce, to, amount });
  }
  s.cursor = head + 1;
}

// ¿puedo confirmar ahora en el destino? Si el comité caducó, lo rota (lo puede hacer cualquiera).
async function inCommittee(s) {
  const c = s.dst.contract;
  if (await c.committeeExpired()) {
    try { await (await c.connect(s.dst.signer).rotate()).wait(); log(`${s.dst.key}: comité renovado`); } catch { /* otro validador se adelantó */ }
  }
  const epoch = (await c.currentEpoch()).toString();
  const member = await c.isCommitteeMember(signerBase.address);
  if (s.epochLogged !== epoch + member) {
    s.epochLogged = epoch + member;
    log(`${s.dst.key}: época ${epoch} → ${member ? "ESTOY en el comité" : "no estoy en el comité, espero"}`);
  }
  return member;
}

async function relay(s) {
  if (!s.pending.size) return;
  // Descarta lo que ya está ejecutado antes de molestar con la rotación
  for (const [k, t] of [...s.pending]) {
    const [, executed] = await s.dst.contract.proposals(await s.dst.contract.transferId(t.nonce, t.to, t.amount));
    if (executed) s.pending.delete(k);
  }
  if (!s.pending.size || !(await inCommittee(s))) return;
  const dst = s.dst.contract.connect(s.dst.signer);
  for (const [k, t] of [...s.pending]) {
    try {
      const id = await s.dst.contract.transferId(t.nonce, t.to, t.amount);
      const [, executed] = await s.dst.contract.proposals(id);
      if (executed || (await s.dst.contract.hasConfirmed(id, signerBase.address))) { s.pending.delete(k); continue; }
      const tx = await dst.confirm(t.nonce, t.to, t.amount);
      await tx.wait();
      log(`${s.src.key}->${s.dst.key} nonce ${t.nonce}: confirmado (${t.amount} a ${t.to})`);
      s.pending.delete(k);
      s.lastErr.delete(k);
    } catch (e) {
      // Carrera normal: otro validador alcanzó el umbral antes que nosotros
      try {
        const [, done] = await s.dst.contract.proposals(await s.dst.contract.transferId(t.nonce, t.to, t.amount));
        if (done) { s.pending.delete(k); log(`${s.src.key}->${s.dst.key} nonce ${t.nonce}: ya ejecutada por otros validadores`); continue; }
      } catch {}
      const msg = e.shortMessage || e.message;
      if (s.lastErr.get(k) !== msg) { log(`${s.src.key}->${s.dst.key} nonce ${t.nonce}: ${msg} (se reintenta)`); s.lastErr.set(k, msg); }
    }
  }
}

async function main() {
  const dstOk = await Promise.all([A, B].map((x) => x.contract.isValidator(signerBase.address)));
  log(`arrancado. Validador en A: ${dstOk[0]}, en B: ${dstOk[1]}`);
  for (;;) {
    for (const s of state) {
      try { await scan(s); await relay(s); } catch (e) { log("error:", e.shortMessage || e.message); }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
main();
