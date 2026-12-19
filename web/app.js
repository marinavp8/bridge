/* Web del puente A ⇄ B. Lectura por RPC directo; escritura con la wallet del navegador. */
const { ethers } = window;
const $ = (id) => document.getElementById(id);

const BRIDGE_ABI = [
  "function pause()", "function unpause()", "function paused() view returns (bool)",
  "function setLimits(uint256,uint256,uint256)", "function addValidator(address)", "function removeValidator(address)",
  "function setThreshold(uint256)",
  "function minAmount() view returns (uint256)", "function maxAmountPerTx() view returns (uint256)", "function dailyLimit() view returns (uint256)",
  "function remainingOut() view returns (uint256)", "function remainingIn() view returns (uint256)",
  "function threshold() view returns (uint256)", "function validators() view returns (address[])",
  "function hasRole(bytes32,address) view returns (bool)", "function DEFAULT_ADMIN_ROLE() view returns (bytes32)", "function PAUSER_ROLE() view returns (bytes32)",
  "function transferId(uint256,address,uint256) view returns (bytes32)", "function status(bytes32) view returns (uint256 confirmations,bool executed)",
  "function rotate()", "function setCommittee(uint256,uint256)", "function committeeSize() view returns (uint256)", "function epochLength() view returns (uint256)",
  "function currentEpoch() view returns (uint256)", "function committeeMembers() view returns (address[])", "function committeeEndsAt() view returns (uint256)",
  "function committeeExpired() view returns (bool)",
  "function lock(uint256,address)", "function burn(uint256,address)",
  "event Initiated(uint256 indexed nonce,address indexed from,address indexed to,uint256 amount)",
  "error BelowMin(uint256 amount,uint256 min)", "error AboveMaxPerTx(uint256 amount,uint256 max)",
  "error DailyLimitExceeded(uint256 amount,uint256 remaining)", "error InvalidAddress()", "error InvalidLimits()",
  "error InvalidThreshold()", "error InvalidCommittee()", "error EpochNotElapsed()", "error CommitteeExpired()", "error NotInCommittee()", "error ValidatorExists()", "error ValidatorUnknown()", "error EnforcedPause()",
  "error AccessControlUnauthorizedAccount(address account,bytes32 neededRole)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)", "function mint(address,uint256)",
];

let cfg, chains = {}, signer = null, account = null, dir = "AB"; // AB = lock→mint, BA = burn→unlock
const fmt = (v) => Number(ethers.formatUnits(v, 18)).toLocaleString("es-ES", { maximumFractionDigits: 4 });
const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);
const setMsg = (t, cls = "") => { $("msg").textContent = t; $("msg").className = "msg " + cls; };

const BRIDGE_IFACE = new ethers.Interface(BRIDGE_ABI);
function errText(e) {
  // Al enviar una tx, ethers no decodifica los errores personalizados: se hace aquí con el ABI
  let r = e.revert;
  if (!r && typeof e.data === "string" && e.data.length >= 10) {
    try { const pe = BRIDGE_IFACE.parseError(e.data); if (pe) r = { name: pe.name, args: pe.args }; } catch {}
  }
  if (r) {
    const a = r.args ? [...r.args].map((x) => (typeof x === "bigint" ? fmt(x) : x)).join(", ") : "";
    return `${r.name}(${a})`;
  }
  if (e.code === "ACTION_REJECTED") return "Transacción rechazada en la wallet";
  return e.reason || e.shortMessage || e.message;
}

async function init() {
  cfg = await (await fetch("config.json?" + Date.now())).json();
  for (const k of ["A", "B"]) {
    const c = cfg.chains[k];
    const provider = new ethers.JsonRpcProvider(c.rpc, undefined, { staticNetwork: true });
    chains[k] = { ...c, key: k, provider, bridge: new ethers.Contract(c.bridge, BRIDGE_ABI, provider), token: new ethers.Contract(c.token, ERC20_ABI, provider) };
  }
  document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".tabpane").forEach((p) => (p.hidden = p.id !== "tab-" + b.dataset.tab));
    refresh();
  }));
  $("connect").onclick = () => connect();
  $("flip").onclick = () => { dir = dir === "AB" ? "BA" : "AB"; $("amount").value = ""; setMsg(""); refresh(); };
  $("max").onclick = async () => { if (account) { $("amount").value = ethers.formatUnits(await src().token.balanceOf(account), 18); render(); } };
  $("amount").oninput = render;
  $("recipient").oninput = render;
  $("go").onclick = send;
  $("faucet").onclick = faucet;
  if (window.ethereum) {
    window.ethereum.on?.("accountsChanged", () => connect(true));
    const eth = await window.ethereum.request({ method: "eth_accounts" });
    if (eth.length) connect(true);
  }
  refresh();
  setInterval(refresh, 3000);
}

const src = () => chains[dir[0]];
const dst = () => chains[dir[1]];

// ---------------------------------------------------------------- wallet
async function connect(silent) {
  if (!window.ethereum) return setMsg("No se encontró wallet (instala MetaMask)", "err");
  try {
    const bp = new ethers.BrowserProvider(window.ethereum, "any");
    await bp.send("eth_requestAccounts", []);
    signer = await bp.getSigner();
    account = await signer.getAddress();
    $("connect").textContent = short(account);
    refresh();
  } catch (e) { if (silent !== true) setMsg(errText(e), "err"); }
}

async function switchTo(chain) {
  const hex = "0x" + chain.id.toString(16);
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if (e.code === 4902 || e.code === -32603) {
      await window.ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: hex, chainName: `${chain.name} (anvil ${chain.id})`, rpcUrls: [chain.rpc], nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 } }] });
    } else throw e;
  }
  // El signer queda ligado a la red; se recrea tras el cambio
  signer = await new ethers.BrowserProvider(window.ethereum, "any").getSigner();
}

// ---------------------------------------------------------------- puente
async function limitsOf(c) {
  const [min, max, daily, remOut, remIn, paused, th] = await Promise.all([
    c.bridge.minAmount(), c.bridge.maxAmountPerTx(), c.bridge.dailyLimit(), c.bridge.remainingOut(), c.bridge.remainingIn(), c.bridge.paused(), c.bridge.threshold(),
  ]);
  return { min, max, daily, remOut, remIn, paused, th };
}

let view = {};
async function refresh() {
  try {
    const [la, lb] = await Promise.all([limitsOf(chains.A), limitsOf(chains.B)]);
    view = { A: la, B: lb };
    for (const k of ["A", "B"]) {
      const chip = $("net-" + k.toLowerCase()), l = view[k];
      chip.textContent = `${k} · ${chains[k].id} · ${l.paused ? "PAUSADO" : "activo"}`;
      chip.className = "chip " + (l.paused ? "paused" : "ok");
    }
    if (account) {
      view.bal = {};
      for (const k of ["A", "B"]) view.bal[k] = await chains[k].token.balanceOf(account);
    }
  } catch (e) {
    for (const k of ["a", "b"]) { $("net-" + k).textContent = k.toUpperCase() + " sin conexión"; $("net-" + k).className = "chip off"; }
    return;
  }
  render();
  if (!$("tab-admin").hidden) renderAdmin();
  loadHistory();
}

function parseAmount() {
  const v = $("amount").value.trim().replace(",", ".");
  if (!v) return null;
  try { return ethers.parseUnits(v, 18); } catch { return undefined; }
}

function render() {
  if (!view.A) return;
  const s = src(), d = dst(), sk = s.key, dk = d.key;
  $("from-net").textContent = `${s.name} (${s.id})`;
  $("to-net").textContent = `${d.name} (${d.id})`;
  $("from-sym").textContent = s.symbol; $("to-sym").textContent = d.symbol;
  $("from-box").classList.toggle("rev", dir === "BA"); $("to-box").classList.toggle("rev", dir === "BA");
  $("from-bal").textContent = view.bal ? fmt(view.bal[sk]) : "–";
  $("to-bal").textContent = view.bal ? fmt(view.bal[dk]) : "–";
  const amt = parseAmount();
  $("to-amount").textContent = amt ? fmt(amt) : "0.0";
  $("recipient").placeholder = account ? `${account} (tu cuenta)` : "0x… (por defecto, tu cuenta)";

  const ls = view[sk], ld = view[dk];
  $("limits").innerHTML = [
    ["Mínimo por envío", fmt(ls.min)], ["Máximo por envío", fmt(ls.max)],
    ["Límite diario (salida)", fmt(ls.daily)], ["Disponible hoy (salida)", fmt(ls.remOut)],
    ["Disponible hoy (entrada)", fmt(ld.remIn)], ["Validadores necesarios", `${ld.th}`],
  ].map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");

  const pausedNets = [s, d].filter((c) => view[c.key].paused);
  $("paused-banner").hidden = !pausedNets.length;
  $("paused-banner").textContent = pausedNets.length ? `Puente en pausa en ${pausedNets.map((c) => c.name).join(" y ")}: no se pueden enviar transferencias.` : "";

  const go = $("go");
  go.dataset.mode = "send";
  if (!account) { go.textContent = "Conectar wallet"; go.disabled = false; go.dataset.mode = "connect"; return; }
  const why = validate(amt, sk, dk);
  if (why) { go.textContent = why; go.disabled = true; return; }
  go.disabled = false;
  go.textContent = dir === "AB" ? `Bloquear ${s.symbol} y recibir ${d.symbol}` : `Quemar ${s.symbol} y recibir ${d.symbol}`;
}

function validate(amt, sk, dk) {
  const ls = view[sk], ld = view[dk];
  if (amt === undefined) return "Cantidad no válida";
  if (amt === null || amt === 0n) return "Introduce una cantidad";
  const r = $("recipient").value.trim();
  if (r && !ethers.isAddress(r)) return "Destinatario no válido";
  if (ls.paused || ld.paused) return "Puente en pausa";
  if (amt < ls.min) return `Mínimo ${fmt(ls.min)}`;
  if (amt > ls.max) return `Máximo por envío ${fmt(ls.max)}`;
  if (amt > ls.remOut) return `Supera el límite diario (quedan ${fmt(ls.remOut)})`;
  if (view.bal && amt > view.bal[sk]) return "Saldo insuficiente";
  return null;
}

async function send() {
  if ($("go").dataset.mode === "connect") return connect();
  const amt = parseAmount(), s = src(), d = dst();
  const to = $("recipient").value.trim() || account;
  $("go").disabled = true;
  try {
    await switchTo(s);
    const token = s.token.connect(signer), bridge = s.bridge.connect(signer);
    if (dir === "AB") {
      if ((await token.allowance(account, s.bridge.target)) < amt) {
        setMsg("1/2 Aprobando tokens… confirma en la wallet");
        await (await token.approve(s.bridge.target, amt)).wait();
      }
      setMsg("Bloqueando tokens… confirma en la wallet");
      await (await bridge.lock(amt, to)).wait();
    } else {
      setMsg("Quemando tokens… confirma en la wallet");
      await (await bridge.burn(amt, to)).wait();
    }
    setMsg(`Enviado. Los validadores externos están confirmando en ${d.name}; sigue el estado en «Mis transferencias».`, "ok");
    $("amount").value = "";
  } catch (e) { setMsg(errText(e), "err"); }
  refresh();
}

async function faucet() {
  if (!account) return connect();
  try {
    await switchTo(chains.A);
    setMsg("Pidiendo tokens de prueba…");
    await (await chains.A.token.connect(signer).mint(account, ethers.parseUnits("1000", 18))).wait();
    setMsg("Recibidos 1000 TKA en Red A", "ok");
  } catch (e) { setMsg(errText(e), "err"); }
  refresh();
}

// ---------------------------------------------------------------- historial
let historyBusy = false;
async function loadHistory() {
  if (!account || historyBusy) return;
  historyBusy = true;
  try {
    const rows = [];
    for (const [sk, dk] of [["A", "B"], ["B", "A"]]) {
      const s = chains[sk], d = chains[dk];
      const logs = await s.bridge.queryFilter(s.bridge.filters.Initiated(null, account), s.fromBlock || 0, "latest");
      for (const l of logs) {
        const { nonce, to, amount } = l.args;
        const id = await d.bridge.transferId(nonce, to, amount);
        const [conf, executed] = await d.bridge.status(id);
        rows.push({ sk, dk, nonce, to, amount, conf, executed, th: view[dk].th, block: l.blockNumber });
      }
    }
    rows.sort((a, b) => b.block - a.block);
    $("history-empty").hidden = rows.length > 0;
    $("history-empty").textContent = "Aún no has hecho transferencias.";
    $("history").querySelector("tbody").innerHTML = rows.map((r) => `<tr>
      <td>${r.sk} → ${r.dk} <span class="muted">(${r.sk === "A" ? "lock→mint" : "burn→unlock"})</span></td><td>#${r.nonce}</td>
      <td>${fmt(r.amount)} ${chains[r.sk].symbol}</td><td>${short(r.to)}</td>
      <td>${r.executed ? '<span class="tag done">Completada</span>' : `<span class="tag wait">Validando ${r.conf}/${r.th}</span>`}</td></tr>`).join("");
  } catch (e) { console.warn(e); }
  historyBusy = false;
}

// ---------------------------------------------------------------- administración
async function renderAdmin() {
  // No reconstruir el DOM mientras el usuario escribe en un formulario del panel
  if (document.activeElement && $("admin").contains(document.activeElement)) return;
  const html = [];
  for (const k of ["A", "B"]) {
    const c = chains[k], l = view[k];
    const [vals, isAdmin, isPauser, members, epoch, endsAt, size, epochLen, expired] = await Promise.all([
      c.bridge.validators(),
      account ? c.bridge.DEFAULT_ADMIN_ROLE().then((r) => c.bridge.hasRole(r, account)) : false,
      account ? c.bridge.PAUSER_ROLE().then((r) => c.bridge.hasRole(r, account)) : false,
      c.bridge.committeeMembers(), c.bridge.currentEpoch(), c.bridge.committeeEndsAt(), c.bridge.committeeSize(), c.bridge.epochLength(), c.bridge.committeeExpired(),
    ]);
    const left = Math.max(0, Number(endsAt) - Math.floor(Date.now() / 1000));
    html.push(`<div class="card ${k.toLowerCase()}" data-k="${k}">
      <h3>${c.name} · ${c.kind === "lock" ? "BridgeLock (lock/unlock)" : "BridgeMint (mint/burn)"}</h3>
      <div class="kv">
        <span>Puente</span><span>${c.bridge.target}</span><span>Token</span><span>${c.token.target} (${c.symbol})</span>
        <span>Estado</span><span>${l.paused ? "⏸ PAUSADO" : "▶ activo"}</span>
        <span>Tus roles</span><span>${isAdmin ? "admin " : ""}${isPauser ? "pauser" : ""}${!isAdmin && !isPauser ? (account ? "ninguno" : "sin conectar") : ""}</span>
      </div>
      <button class="btn ${l.paused ? "" : "warn"}" data-act="${l.paused ? "unpause" : "pause"}">${l.paused ? "Reanudar puente" : "Pausar puente"}</button>
      <hr class="sep">
      <h3>Límites (${c.symbol})</h3>
      <div class="form">
        <input data-f="min" placeholder="mínimo" value="${ethers.formatUnits(l.min, 18)}">
        <input data-f="max" placeholder="máx. por envío" value="${ethers.formatUnits(l.max, 18)}">
        <input data-f="daily" placeholder="diario" value="${ethers.formatUnits(l.daily, 18)}">
        <button class="btn small" data-act="limits">Guardar</button>
      </div>
      <hr class="sep">
      <h3>Comité aleatorio · época ${epoch}</h3>
      <p class="muted" style="margin:0 0 6px;font-size:13px">${size} elegidos de ${vals.length} · umbral ${l.th} · época de ${epochLen}s · ${expired ? "<b>caducado</b>: se renueva con la siguiente transferencia o a mano" : `caduca en ${left}s`}</p>
      <ul class="vlist">${members.map((m) => `<li>${m}<span class="tag done">en comité</span></li>`).join("")}</ul>
      <div class="form"><button class="btn small" data-act="rotate" ${expired ? "" : "disabled"}>Rotar comité</button>
        <input data-f="csize" placeholder="tamaño" value="${size}"><input data-f="clen" placeholder="época (s)" value="${epochLen}"><button class="btn small" data-act="committee">Guardar comité</button></div>
      <hr class="sep">
      <h3>Pool de validadores (${vals.length})</h3>
      <ul class="vlist">${vals.map((v) => `<li>${v}${members.includes(v) ? ' <span class="tag done">comité</span>' : ""}<button class="btn small" data-act="rmval" data-v="${v}">Quitar</button></li>`).join("")}</ul>
      <div class="form"><input data-f="val" placeholder="0x… nuevo validador"><button class="btn small" data-act="addval">Añadir</button></div>
      <div class="form"><input data-f="th" placeholder="nuevo umbral" value="${l.th}"><button class="btn small" data-act="threshold">Cambiar umbral</button></div>
    </div>`);
  }
  // Las lecturas anteriores son asíncronas: si mientras tanto el usuario ha puesto el foco en un campo, no se pisa
  if (document.activeElement && $("admin").contains(document.activeElement)) return;
  $("admin").innerHTML = html.join("");
  $("admin").querySelectorAll("[data-act]").forEach((b) => (b.onclick = () => adminAction(b)));
}

async function adminAction(btn) {
  if (!account) return connect();
  const card = btn.closest(".card"), c = chains[card.dataset.k];
  const f = (n) => card.querySelector(`[data-f="${n}"]`)?.value.trim();
  const p = (n) => ethers.parseUnits(f(n).replace(",", "."), 18);
  try {
    await switchTo(c);
    const br = c.bridge.connect(signer);
    switch (btn.dataset.act) {
      case "pause": await (await br.pause()).wait(); break;
      case "unpause": await (await br.unpause()).wait(); break;
      case "limits": await (await br.setLimits(p("min"), p("max"), p("daily"))).wait(); break;
      case "addval": await (await br.addValidator(f("val"))).wait(); break;
      case "rmval": await (await br.removeValidator(btn.dataset.v)).wait(); break;
      case "rotate": await (await br.rotate()).wait(); break;
      case "committee": await (await br.setCommittee(f("csize"), f("clen"))).wait(); break;
      case "threshold": await (await br.setThreshold(f("th"))).wait(); break;
    }
  } catch (e) { alert("Error: " + errText(e)); }
  document.activeElement?.blur();
  refresh();
}

init();
