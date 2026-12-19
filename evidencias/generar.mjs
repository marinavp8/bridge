// Ejecuta cada situación del puente de verdad y escribe ../evidencias.html.
// Puertos propios (no toca el despliegue de desplegar.sh): anvil A 8731, anvil B 8732, web 5731.
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Contract, Interface, JsonRpcProvider, parseEther } from 'ethers'
import { ejecutar, espera, hasta, proceso } from './entorno.mjs'
import { comprobar, escena, escribir, grupo, imagen, resumen, salida } from './informe.mjs'

const TITULO = 'Evidencias · Bridge A ⇄ B (lock/mint · burn/unlock)'
const raiz = fileURLToPath(new URL('..', import.meta.url))
const dir = (r) => join(raiz, r)

const RPC_A = 'http://127.0.0.1:8731'
const RPC_B = 'http://127.0.0.1:8732'
const WEB = 'http://127.0.0.1:5731'
const EPOCH = 20 // segundos de vigencia del comité en las evidencias
const TRABAJO = dir('evidencias/.work')
const CONFIG = join(TRABAJO, 'web/config.json')
const E = (n) => parseEther(String(n))

const abi = (n) => JSON.parse(readFileSync(dir(`out/${n}.sol/${n}.json`), 'utf8')).abi
const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)']

/** Ejecuta, guarda la salida en el informe y comprueba el código de salida. */
async function comando(titulo, cmd, args, cwd = '.', env) {
  const r = await ejecutar(cmd, args, { cwd: dir(cwd), env })
  salida(`${cwd}$ ${cmd} ${args.join(' ')}`, r.texto.split('\n').slice(-90).join('\n'))
  comprobar(`${titulo} termina sin errores`, r.codigo === 0, r.texto.slice(-400))
  return r
}

const IFACE = new Interface(abi('BridgeMint'))

/** Envía una transacción y devuelve { ok } o { ok:false, error } con el nombre del error del contrato. */
async function intentar(fn) {
  try {
    const tx = await fn()
    await tx.wait()
    return { ok: true }
  } catch (e) {
    let nombre = e.revert?.name
    if (!nombre && typeof e.data === 'string' && e.data.length >= 10) nombre = IFACE.parseError(e.data)?.name // ethers no decodifica al enviar
    return { ok: false, error: nombre ?? e.shortMessage ?? e.message }
  }
}

const procesos = []
let navegador
const erroresJS = []

try {
  // ───────────────────────────────────────────────────────── compilación y tests
  grupo('Compilación y pruebas')
  escena('Compilación', 'Los contratos compilan con solc 0.8.28 sin errores.')
  const b = await comando('forge build', 'forge', ['build'])
  comprobar('Sin errores de compilación', !/Error/.test(b.texto))

  escena('Tests de contratos', 'Tests de Foundry: viaje de ida y vuelta, umbral, repetición, límites, pausa, roles y comité aleatorio.')
  const t = await comando('forge test', 'forge', ['test'])
  const pasan = Number(/(\d+) passed/.exec(t.texto.split('Ran ').slice(-1)[0] ?? '')?.[1] ?? 0)
  comprobar('Ningún test falla', /0 failed/.test(t.texto) && !/FAIL/.test(t.texto))
  comprobar('Se ejecutan 15 tests (9 del puente + 6 del comité)', [...t.texto.matchAll(/(\d+) passed/g)].reduce((s, m) => s + Number(m[1]), 0) === 15, `último bloque: ${pasan}`)

  escena('Cobertura', 'Cobertura de líneas de los contratos propios (src/).')
  const c = await ejecutar('forge', ['coverage', '--report', 'summary'], { cwd: raiz })
  salida('forge coverage --report summary', c.texto.split('\n').filter((l) => /src\/|File|Total/.test(l)).join('\n'))
  for (const f of ['BridgeBase', 'BridgeLock', 'BridgeMint', 'WrappedToken', 'TestToken']) {
    const m = new RegExp(`src/${f}\\.sol\\s*\\|\\s*([\\d.]+)%`).exec(c.texto)
    comprobar(`${f}.sol con cobertura de líneas ≥ 90 % (${m?.[1] ?? '?'} %)`, Number(m?.[1]) >= 90)
  }

  // ───────────────────────────────────────────────────────── despliegue
  grupo('Despliegue desde cero')
  escena('Dos anvil, contratos, validadores y web', `Se levantan dos anvil nuevas (A :8731 chainId 31337, B :8732 chainId 31338), se despliega con validator/deploy.js, se arrancan 7 validadores y se sirve la web en :5731. Época del comité: ${EPOCH} s.`)
  rmSync(TRABAJO, { recursive: true, force: true })
  mkdirSync(TRABAJO, { recursive: true })
  cpSync(dir('web'), join(TRABAJO, 'web'), { recursive: true })
  rmSync(CONFIG, { force: true })

  procesos.push(proceso('anvil', ['--port', '8731', '--chain-id', '31337', '--block-time', '1', '--silent']))
  procesos.push(proceso('anvil', ['--port', '8732', '--chain-id', '31338', '--block-time', '1', '--silent']))
  const pA = new JsonRpcProvider(RPC_A, undefined, { staticNetwork: true })
  const pB = new JsonRpcProvider(RPC_B, undefined, { staticNetwork: true })
  await hasta(async () => (await pA.getBlockNumber(), await pB.getBlockNumber(), true))
  comprobar('Anvil A responde con chainId 31337', Number((await pA.getNetwork()).chainId) === 31337)
  comprobar('Anvil B responde con chainId 31338', Number((await pB.getNetwork()).chainId) === 31338)

  const envDeploy = { RPC_A, RPC_B, CONFIG_PATH: CONFIG, EPOCH: String(EPOCH) }
  const d = await ejecutar('node', ['validator/deploy.js'], { cwd: raiz, env: envDeploy })
  salida('node validator/deploy.js', d.texto.split('\n').slice(0, 60).join('\n'))
  comprobar('El despliegue termina sin errores', d.codigo === 0, d.texto.slice(-300))
  const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'))

  const cuentas = await pA.send('eth_accounts', [])
  const admin = cuentas[0]
  const usuario = cuentas[4]
  const ajeno = cuentas[9] // no es validador
  const logsVal = []
  cfg.validators.forEach((_, n) => {
    const idx = [1, 2, 3, 5, 6, 7, 8][n]
    const p = proceso('node', ['validator/validator.js'], { cwd: raiz, env: { ...envDeploy, VALIDATOR_INDEX: String(idx) } })
    procesos.push(p)
    logsVal.push({ n: n + 1, p, texto: '' })
  })
  const recoger = () => logsVal.forEach((v) => (v.texto += v.p.nuevo()))
  procesos.push(proceso('python3', ['-m', 'http.server', '5731', '--bind', '127.0.0.1', '--directory', join(TRABAJO, 'web')]))
  await hasta(async () => (await fetch(`${WEB}/config.json`)).ok)

  const lock = new Contract(cfg.chains.A.bridge, abi('BridgeLock'), pA)
  const tka = new Contract(cfg.chains.A.token, ERC20, pA)
  const mint = new Contract(cfg.chains.B.bridge, abi('BridgeMint'), pB)
  const wtka = new Contract(cfg.chains.B.token, ERC20, pB)
  const puentes = { A: lock, B: mint }
  const como = (prov, addr) => prov.getSigner(addr)

  comprobar('Hay código en BridgeLock (red A) y en BridgeMint (red B)', (await pA.getCode(cfg.chains.A.bridge)).length > 4 && (await pB.getCode(cfg.chains.B.bridge)).length > 4)
  comprobar('Las dos redes tienen chainId distinto y cada puente apunta a la otra', (await lock.peerChainId()) === 31338n && (await mint.peerChainId()) === 31337n)
  for (const [k, br] of Object.entries(puentes)) {
    comprobar(`Red ${k}: pool de 7 validadores, comité de 3, umbral 2`, (await br.validators()).length === 7 && (await br.committeeSize()) === 3n && (await br.threshold()) === 2n)
    comprobar(`Red ${k}: comité inicial de 3 miembros distintos del pool`, new Set(await br.committeeMembers()).size === 3 && (await br.committeeMembers()).every((m) => cfg.validators.includes(m)))
    comprobar(`Red ${k}: límites 1 / 1000 / 5000 y sin pausa`, (await br.minAmount()) === E(1) && (await br.maxAmountPerTx()) === E(1000) && (await br.dailyLimit()) === E(5000) && !(await br.paused()))
  }
  comprobar('El wTKA solo lo puede acuñar el puente de la red B', (await new Contract(cfg.chains.B.token, ['function bridge() view returns (address)'], pB).bridge()) === cfg.chains.B.bridge)
  await espera(2500)
  recoger()
  salida('Arranque de los 7 validadores', logsVal.map((v) => `[v${v.n}] ${v.texto.trim().split('\n')[0] ?? ''}`).join('\n'))
  comprobar('Los 7 validadores arrancan y se reconocen como validadores en A y B', logsVal.every((v) => /Validador en A: true, en B: true/.test(v.texto)))

  // ───────────────────────────────────────────────────────── web
  const { chromium } = await import('playwright')
  navegador = await chromium.launch()
  const wallet = ({ rpcs, cuenta }) => {
    let actual = '0x7a69'
    const nodo = async (method, params) => {
      const r = await fetch(rpcs[actual], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
      const j = await r.json()
      if (j.error) throw Object.assign(new Error(j.error.message), j.error)
      return j.result
    }
    window.ethereum = {
      on() {},
      removeListener() {},
      async request({ method, params }) {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [cuenta]
        if (method === 'wallet_switchEthereumChain') { actual = params[0].chainId; return null }
        return nodo(method, params ?? [])
      },
    }
  }
  const rpcs = { '0x7a69': RPC_A, '0x7a6a': RPC_B }
  const nuevaPagina = async (cuenta, viewport = { width: 1000, height: 1000 }) => {
    const ctx = await navegador.newContext({ viewport, locale: 'es-ES' })
    await ctx.addInitScript(wallet, { rpcs, cuenta })
    const p = await ctx.newPage()
    p.on('pageerror', (e) => erroresJS.push(e.message))
    p.on('console', (m) => m.type() === 'error' && !/favicon/.test(m.text()) && erroresJS.push(m.text()))
    await p.goto(WEB)
    await p.waitForFunction(() => document.getElementById('limits').innerText.includes('Mínimo'))
    return p
  }
  const pu = await nuevaPagina(usuario)
  const pa = await nuevaPagina(admin)
  const foto = async (p, titulo, estrecha) => imagen(titulo, await p.screenshot({ type: 'jpeg', quality: 70 }), estrecha)
  const boton = (p) => p.evaluate(() => ({ texto: document.getElementById('go').innerText, desactivado: document.getElementById('go').disabled }))
  // Pulsa el botón y espera a que la web termine su envío («Enviado…»), para no pisar el formulario después
  const enviar = async (p) => {
    await p.evaluate(() => { document.getElementById('msg').textContent = '' })
    await p.click('#go')
    await p.waitForFunction(() => /Enviado|rechaz|revert|Error/i.test(document.getElementById('msg').innerText), null, { timeout: 40000 })
  }
  const escribirCantidad = async (p, v) => { await p.fill('#amount', v); await espera(300) }
  const filasCompletadas = (p) => p.evaluate(() => (document.querySelector('#history tbody').innerText.match(/Completada/g) ?? []).length)
  const esperarFilas = async (p, n) => {
    try {
      await p.waitForFunction((n) => (document.querySelector('#history tbody').innerText.match(/Completada/g) ?? []).length >= n, n, { timeout: 40000 })
    } catch {
      salida('Historial en pantalla al agotar la espera', await p.evaluate(() => document.querySelector('#history tbody').innerText + '\n--\n' + document.getElementById('msg').innerText))
      comprobar(`La web muestra ${n} transferencias completadas`, false)
    }
  }

  grupo('Camino correcto')
  escena('A → B: lock y mint', 'El usuario pide tokens al faucet de la red A, bloquea 100 TKA y los validadores del comité acuñan 100 wTKA en la red B. Se comprueba en la cadena, no solo en pantalla.')
  await pu.click('#faucet')
  await hasta(async () => (await tka.balanceOf(usuario)) === E(1000))
  comprobar('El faucet da 1000 TKA al usuario en la red A', (await tka.balanceOf(usuario)) === E(1000))
  await escribirCantidad(pu, '100')
  await pu.waitForFunction(() => /Bloquear TKA/.test(document.getElementById('go').innerText), null, { timeout: 15000 }) // espera a que la web lea el saldo nuevo
  const antes = await boton(pu)
  comprobar('El botón ofrece «Bloquear TKA y recibir wTKA»', /Bloquear TKA/.test(antes.texto) && !antes.desactivado, antes.texto)
  await foto(pu, 'Formulario A → B antes de enviar')
  await enviar(pu)
  await hasta(async () => (await wtka.balanceOf(usuario)) === E(100), 40000)
  await esperarFilas(pu, 1)
  comprobar('En la red B el usuario tiene 100 wTKA', (await wtka.balanceOf(usuario)) === E(100))
  comprobar('En la red A hay 100 TKA bloqueados en BridgeLock', (await tka.balanceOf(cfg.chains.A.bridge)) === E(100))
  comprobar('El usuario conserva 900 TKA en la red A', (await tka.balanceOf(usuario)) === E(900))
  comprobar('El supply de wTKA es 100 (igual a lo bloqueado)', (await wtka.totalSupply()) === E(100))
  comprobar('La web marca la transferencia como «Completada»', (await pu.evaluate(() => document.querySelector('#history tbody').innerText)).includes('Completada'))
  await foto(pu, 'Tras completarse A → B')

  escena('B → A: burn y unlock', 'El usuario invierte la dirección, quema 40 wTKA en la red B y los validadores desbloquean 40 TKA en la red A.')
  await pu.click('#flip')
  await escribirCantidad(pu, '40')
  const antes2 = await boton(pu)
  comprobar('El botón ofrece «Quemar wTKA y recibir TKA»', /Quemar wTKA/.test(antes2.texto) && !antes2.desactivado, antes2.texto)
  await enviar(pu)
  await hasta(async () => (await tka.balanceOf(usuario)) === E(940), 40000)
  await esperarFilas(pu, 2)
  comprobar('En la red B el usuario tiene 60 wTKA (40 quemados)', (await wtka.balanceOf(usuario)) === E(60))
  comprobar('El supply de wTKA baja a 60', (await wtka.totalSupply()) === E(60))
  comprobar('En la red A quedan 60 TKA bloqueados', (await tka.balanceOf(cfg.chains.A.bridge)) === E(60))
  comprobar('El usuario recupera 40 TKA en la red A (940)', (await tka.balanceOf(usuario)) === E(940))
  comprobar('Invariante: wTKA en circulación = TKA bloqueado', (await wtka.totalSupply()) === (await tka.balanceOf(cfg.chains.A.bridge)))
  comprobar('La web muestra 2 transferencias completadas', (await filasCompletadas(pu)) >= 2)
  await foto(pu, 'Tras completarse B → A')

  // ───────────────────────────────────────────────────────── comité
  grupo('Validadores y comité aleatorio')
  escena('Solo confirman los miembros del comité', 'Se leen los eventos `Confirmed` de la red B y `CommitteeRotated` para ver quién confirmó la transferencia A → B y si estaba en el comité de esa época.')
  const rotadosB = await mint.queryFilter(mint.filters.CommitteeRotated())
  const confirmadosB = await mint.queryFilter(mint.filters.Confirmed())
  const comiteEn = (bloque) => [...rotadosB].reverse().find((r) => r.blockNumber <= bloque).args.members
  const quienes = confirmadosB.map((e) => ({ nonce: e.args.nonce, validador: e.args.validator, bloque: e.blockNumber, comite: comiteEn(e.blockNumber) }))
  salida('Confirmed de la red B (nonce · validador · ¿en el comité?)', quienes.map((q) => `nonce ${q.nonce}  ${q.validador}  ${q.comite.includes(q.validador) ? 'en comité' : 'FUERA'}`).join('\n'))
  const delPrimero = quienes.filter((q) => q.nonce === 0n)
  comprobar('La transferencia #0 recibió exactamente 2 confirmaciones (el umbral)', delPrimero.length === 2, String(delPrimero.length))
  comprobar('Todos los que confirmaron estaban en el comité de su época', quienes.every((q) => q.comite.includes(q.validador)))
  comprobar('Los 4 validadores del pool fuera del comité no confirmaron', new Set(quienes.map((q) => q.validador)).size <= 3)
  recoger()
  salida('Logs de validadores (pertenencia al comité)', logsVal.map((v) => v.texto.split('\n').filter((l) => /comité|confirmado/.test(l)).slice(0, 4).map((l) => `[v${v.n}] ${l}`).join('\n')).filter(Boolean).join('\n'))
  comprobar('Hay validadores que se declaran fuera del comité y esperan', logsVal.some((v) => /no estoy en el comité/.test(v.texto)))

  escena('Un intruso o un solo validador no puede mover fondos', 'Se intentan confirmaciones directas al contrato desde cuentas que no deberían poder: un validador del pool fuera del comité, una cuenta que no es validadora y un único miembro del comité con una transferencia inventada.')
  // Deja un comité con al menos 12 s de vida (la época de las evidencias es corta) para que las pruebas no caduquen a mitad
  const asegurarComite = async (br, prov) => {
    const restante = async () => Number(await br.committeeEndsAt()) - (await prov.getBlock('latest')).timestamp
    if ((await restante()) < 12) {
      await hasta(() => br.committeeExpired(), (EPOCH + 5) * 1000)
      await intentar(async () => br.connect(await como(prov, admin)).rotate())
    }
  }
  await asegurarComite(mint, pB)
  const comite = await mint.committeeMembers()
  const fuera = cfg.validators.find((v) => !comite.includes(v))
  const r1 = await intentar(async () => mint.connect(await como(pB, fuera)).confirm(999, usuario, E(500)))
  comprobar(`Un validador del pool fuera del comité es rechazado (${r1.error})`, !r1.ok && r1.error === 'NotInCommittee')
  const r2 = await intentar(async () => mint.connect(await como(pB, ajeno)).confirm(999, usuario, E(500)))
  comprobar(`Una cuenta que no es validadora es rechazada (${r2.error})`, !r2.ok && r2.error === 'NotValidator')
  const supplyAntes = await wtka.totalSupply()
  const r3 = await intentar(async () => mint.connect(await como(pB, comite[0])).confirm(999, usuario, E(500)))
  const idFalso = await mint.transferId(999, usuario, E(500))
  const [confFalsa, ejecFalsa] = await mint.status(idFalso)
  comprobar('Un miembro del comité sí puede confirmar, pero solo suma 1 de 2', r3.ok && confFalsa === 1n && !ejecFalsa, `${r3.error} conf=${confFalsa}`)
  comprobar('Con 1 confirmación no se acuña nada: el supply no cambia', (await wtka.totalSupply()) === supplyAntes)
  const r4 = await intentar(async () => mint.connect(await como(pB, comite[0])).confirm(999, usuario, E(500)))
  comprobar(`El mismo validador no puede confirmar dos veces (${r4.error})`, !r4.ok && r4.error === 'AlreadyConfirmed')
  salida('Resultados', [r1, r2, r3, r4].map((r, i) => `intento ${i + 1}: ${r.ok ? 'aceptado' : 'rechazado → ' + r.error}`).join('\n'))

  escena('Rotación del comité por época', `El comité caduca a los ${EPOCH} s. Con una transferencia pendiente, un validador llama a rotate() y el comité nuevo (otra época) completa la entrega.`)
  const epocaAntes = await mint.currentEpoch()
  const comiteAntes = await mint.committeeMembers()
  await hasta(() => mint.committeeExpired(), (EPOCH + 5) * 1000)
  comprobar('Pasada la época, el comité está caducado', await mint.committeeExpired(), `epoch ${await mint.currentEpoch()} termina ${await mint.committeeEndsAt()}`)
  const rr = await intentar(async () => mint.connect(await como(pB, comite[0])).confirm(1000, usuario, E(1)))
  comprobar(`Un comité caducado no puede confirmar (${rr.error})`, !rr.ok && rr.error === 'CommitteeExpired')
  // Transferencia nueva A → B lanzada directamente al contrato; la entrega la hace el comité nuevo
  const s = await como(pA, usuario)
  await intentar(() => tka.connect(s).approve(cfg.chains.A.bridge, E(5)))
  const rl = await intentar(() => lock.connect(s).lock(E(5), usuario))
  comprobar('Se lanza una transferencia de 5 TKA mientras el comité está caducado', rl.ok, rl.error)
  const nonceNuevo = (await lock.nonce()) - 1n
  await hasta(async () => (await wtka.balanceOf(usuario)) === E(65), 40000)
  recoger()
  salida('Logs de validadores (rotación)', logsVal.map((v) => v.texto.split('\n').filter((l) => /renovado|época [2-9]|reintenta|error|nonce 1/.test(l)).map((l) => `[v${v.n}] ${l}`).join('\n')).filter(Boolean).join('\n'))
  comprobar('La transferencia se completa: 65 wTKA en B', (await wtka.balanceOf(usuario)) === E(65), `saldo ${await wtka.balanceOf(usuario)}`)
  const epocaDespues = await mint.currentEpoch()
  const comiteDespues = await mint.committeeMembers()
  salida('Épocas', `época ${epocaAntes}: ${comiteAntes.join(', ')}\népoca ${epocaDespues}: ${comiteDespues.join(', ')}`)
  comprobar(`La época avanza (${epocaAntes} → ${epocaDespues})`, epocaDespues > epocaAntes)
  comprobar('El comité nuevo son 3 miembros distintos del pool', new Set(comiteDespues).size === 3 && comiteDespues.every((m) => cfg.validators.includes(m)))
  const rotadosB2 = await mint.queryFilter(mint.filters.CommitteeRotated())
  const conf5 = (await mint.queryFilter(mint.filters.Confirmed())).filter((e) => e.args.nonce === nonceNuevo)
  const comiteDeEntrega = [...rotadosB2].reverse().find((r) => r.blockNumber <= conf5[0].blockNumber).args.members
  comprobar('Quienes confirmaron la entrega eran del comité vigente en ese momento', conf5.length === 2 && conf5.every((e) => comiteDeEntrega.includes(e.args.validator)), `confirmaciones ${conf5.length}: ${conf5.map((e) => e.args.validator + '@' + e.blockNumber).join(',')} comité ${comiteDeEntrega}`)

  // ───────────────────────────────────────────────────────── límites
  grupo('Límites configurables')
  escena('El admin cambia los límites desde la web', 'Con la wallet de la cuenta admin, desde la pestaña Administración se fijan en la red A: mínimo 1, máximo por envío 100, diario 150. Se lee en la cadena.')
  await pa.click('[data-tab=admin]')
  await pa.waitForSelector('#admin .card[data-k="A"] [data-f="daily"]')
  const cardA = '#admin .card[data-k="A"]'
  await pa.fill(`${cardA} [data-f="max"]`, '100')
  await pa.fill(`${cardA} [data-f="daily"]`, '150')
  await foto(pa, 'Panel de administración con los límites nuevos')
  await pa.click(`${cardA} [data-act="limits"]`)
  await hasta(async () => (await lock.dailyLimit()) === E(150), 20000)
  comprobar('BridgeLock tiene máximo 100 y diario 150', (await lock.maxAmountPerTx()) === E(100) && (await lock.dailyLimit()) === E(150))
  const rAdm = await intentar(async () => lock.connect(await como(pA, usuario)).setLimits(E(1), E(2), E(3)))
  comprobar(`Un usuario sin rol no puede cambiar los límites (${rAdm.error})`, !rAdm.ok)

  escena('Errores que provoca el usuario: la web bloquea y no se envía nada', 'En dirección A → B se prueban cantidad inferior al mínimo, superior al máximo, saldo insuficiente y destinatario inválido. El nonce del puente no cambia.')
  await pu.click('#flip')
  await pu.waitForFunction(() => document.getElementById('from-sym').innerText === 'TKA')
  const nonce0 = await lock.nonce()
  const casos = [
    ['0.5', '', /Mínimo/, 'cantidad menor que el mínimo'],
    ['101', '', /Máximo por envío/, 'cantidad mayor que el máximo por envío'],
    ['5', 'hola', /Destinatario no válido/, 'destinatario inválido'],
  ]
  for (const [cant, dest, patron, que] of casos) {
    await pu.fill('#recipient', dest)
    await escribirCantidad(pu, cant)
    const r = await boton(pu)
    comprobar(`${que}: el botón queda desactivado con «${r.texto}»`, r.desactivado && patron.test(r.texto))
  }
  await pu.fill('#recipient', '')
  await foto(pu, 'Botón desactivado por destinatario inválido o límite')
  comprobar('El nonce de BridgeLock no cambia: no se envió nada', (await lock.nonce()) === nonce0)
  const rDirecto = await intentar(async () => lock.connect(await como(pA, usuario)).lock(E(101), usuario))
  comprobar(`Saltándose la web, el contrato también rechaza 101 (${rDirecto.error})`, !rDirecto.ok && rDirecto.error === 'AboveMaxPerTx')
  const rMin = await intentar(async () => lock.connect(await como(pA, usuario)).lock(E(0.5), usuario))
  comprobar(`El contrato rechaza 0.5 por debajo del mínimo (${rMin.error})`, !rMin.ok && rMin.error === 'BelowMin')

  escena('Límite diario', 'Con diario 150: la ventana ya lleva 105 consumidos; se adelanta el reloj de la anvil 24 h y se libera. Después se envían 100 por la web (quedan 50), el siguiente envío de 100 se bloquea y, pasadas otras 24 h, vuelve a haber 150.')
  comprobar('Los envíos anteriores (100 + 5) ya consumen 105 de la ventana: quedan 45 de 150', (await lock.remainingOut()) === E(45), `quedan ${await lock.remainingOut()}`)
  await pA.send('evm_increaseTime', [86401])
  await pA.send('evm_mine', [])
  comprobar('Tras 24 h la ventana se libera y vuelven a estar disponibles los 150', (await lock.remainingOut()) === E(150))
  const wtkaAntes = await wtka.balanceOf(usuario)
  await escribirCantidad(pu, '100')
  await enviar(pu)
  await hasta(async () => (await wtka.balanceOf(usuario)) === wtkaAntes + E(100), 40000)
  comprobar('Se completan 100 TKA más; wTKA del usuario = 165', (await wtka.balanceOf(usuario)) === E(165), `saldo ${await wtka.balanceOf(usuario)}`)
  comprobar('Quedan 50 de límite diario de salida en A', (await lock.remainingOut()) === E(50))
  await escribirCantidad(pu, '100')
  await pu.waitForFunction(() => /Supera el límite diario/.test(document.getElementById('go').innerText), null, { timeout: 15000 })
  const rd = await boton(pu)
  comprobar(`La web bloquea el siguiente envío: «${rd.texto}»`, rd.desactivado && /Supera el límite diario/.test(rd.texto))
  await foto(pu, 'Límite diario superado')
  const rDia = await intentar(async () => lock.connect(await como(pA, usuario)).lock(E(100), usuario))
  comprobar(`El contrato también lo rechaza (${rDia.error})`, !rDia.ok && rDia.error === 'DailyLimitExceeded')
  await pA.send('evm_increaseTime', [86401])
  await pA.send('evm_mine', [])
  comprobar('Pasadas 24 h la ventana se libera: disponible = 150', (await lock.remainingOut()) === E(150))

  escena('El admin restaura los límites', 'Desde la web se vuelven a fijar 1 / 1000 / 5000.')
  await pa.fill(`${cardA} [data-f="max"]`, '1000')
  await pa.fill(`${cardA} [data-f="daily"]`, '5000')
  await pa.click(`${cardA} [data-act="limits"]`)
  await hasta(async () => (await lock.dailyLimit()) === E(5000), 20000)
  comprobar('Límites restaurados: 1 / 1000 / 5000', (await lock.minAmount()) === E(1) && (await lock.maxAmountPerTx()) === E(1000) && (await lock.dailyLimit()) === E(5000))

  // ───────────────────────────────────────────────────────── pausa
  grupo('Pausa')
  escena('Pausar la red B desde la web', 'El admin pausa BridgeMint. Con la red B pausada la web bloquea envíos, una transferencia ya iniciada en A queda pendiente y los validadores no pueden entregarla. Al reanudar, se completa.')
  const cardB = '#admin .card[data-k="B"]'
  await pa.waitForSelector(`${cardB} [data-act="pause"]`)
  await pa.click(`${cardB} [data-act="pause"]`)
  await hasta(() => mint.paused(), 20000)
  comprobar('BridgeMint queda pausado (paused() = true)', await mint.paused())
  await escribirCantidad(pu, '10')
  await pu.waitForFunction(() => /Puente en pausa/.test(document.getElementById('go').innerText), null, { timeout: 15000 }).catch(() => {})
  const rp = await boton(pu)
  salida('Estado de la web con B pausada', await pu.evaluate(() => `cantidad=${document.getElementById('amount').value} banner=${document.getElementById('paused-banner').innerText} boton=${document.getElementById('go').innerText}`))
  comprobar(`La web avisa y desactiva el botón: «${rp.texto}»`, rp.desactivado && /Puente en pausa/.test(rp.texto))
  await foto(pu, 'Aviso de puente en pausa')
  const rb = await intentar(async () => mint.connect(await como(pB, usuario)).burn(E(1), usuario))
  comprobar(`burn() directo en la red pausada se rechaza (${rb.error})`, !rb.ok && rb.error === 'EnforcedPause')
  const wAntes = await wtka.balanceOf(usuario)
  await intentar(() => tka.connect(s).approve(cfg.chains.A.bridge, E(10)))
  const rl2 = await intentar(() => lock.connect(s).lock(E(10), usuario))
  comprobar('Se inicia en A una transferencia de 10 TKA mientras B está pausada', rl2.ok, rl2.error)
  await espera(6000)
  comprobar('Pausada la red B, no se acuña nada en 6 s: el saldo no cambia', (await wtka.balanceOf(usuario)) === wAntes)
  recoger()
  const reint = logsVal.map((v) => v.texto).join('\n').split('\n').filter((l) => /se reintenta/.test(l))
  salida('Logs de validadores mientras B está pausada', reint.slice(-6).join('\n') || '(sin reintentos registrados)')
  comprobar('Los validadores del comité lo intentan y fallan por la pausa (se reintenta)', reint.length > 0)
  await pa.click(`${cardB} [data-act="unpause"]`)
  await hasta(async () => !(await mint.paused()), 20000)
  await hasta(async () => (await wtka.balanceOf(usuario)) === wAntes + E(10), 40000)
  comprobar('Al reanudar, la transferencia pendiente se completa (+10 wTKA)', (await wtka.balanceOf(usuario)) === wAntes + E(10))
  comprobar('Invariante final: wTKA en circulación = TKA bloqueado', (await wtka.totalSupply()) === (await tka.balanceOf(cfg.chains.A.bridge)))
  await foto(pa, 'Panel de administración tras reanudar')

  // ───────────────────────────────────────────────────────── móvil y errores
  grupo('Web: móvil, errores y secretos')
  escena('Móvil sin desplazamiento horizontal', 'La web a 390 px de ancho no desborda, ni en Puente ni en Administración.')
  const pm = await nuevaPagina(usuario, { width: 390, height: 800 })
  const ancho = () => pm.evaluate(() => ({ cuerpo: document.documentElement.scrollWidth, ventana: window.innerWidth }))
  const w1 = await ancho()
  comprobar(`Pestaña Puente: ${w1.cuerpo} px ≤ ${w1.ventana} px`, w1.cuerpo <= w1.ventana)
  await foto(pm, 'Puente en móvil', true)
  await pm.click('[data-tab=admin]')
  await pm.waitForSelector('#admin .card')
  const w2 = await ancho()
  comprobar(`Pestaña Administración: ${w2.cuerpo} px ≤ ${w2.ventana} px`, w2.cuerpo <= w2.ventana, 'si falla, el panel desborda en móvil')
  await foto(pm, 'Administración en móvil', true)

  escena('Errores de JavaScript', 'Ninguna de las páginas abiertas durante las pruebas ha registrado errores de JavaScript.')
  comprobar('Sin errores de JavaScript ni de consola', erroresJS.length === 0, erroresJS.join(' | '))

  escena('Secretos', 'El código del proyecto no contiene claves privadas ni ficheros .env. La frase de anvil es pública y solo aparece como valor por defecto de desarrollo.')
  const g1 = await ejecutar('grep', ['-rIlE', '0x[0-9a-fA-F]{64}|BEGIN [A-Z ]*PRIVATE KEY', 'src', 'test', 'validator', 'web', '--exclude=ethers.umd.min.js', '--exclude=config.json'], { cwd: raiz })
  comprobar('Sin claves privadas (0x + 64 hex) ni bloques PRIVATE KEY en src, test, validator y web', g1.stdout === '', g1.stdout)
  const g2 = await ejecutar('find', ['.', '-name', '.env*', '-not', '-path', './node_modules/*', '-not', '-path', './lib/*'], { cwd: raiz })
  comprobar('No hay ficheros .env', g2.stdout === '', g2.stdout)
  const g3 = await ejecutar('grep', ['-rIl', 'test test test test test test test test test test test junk', '.', '--exclude-dir=node_modules', '--exclude-dir=.run', '--exclude-dir=out', '--exclude-dir=cache', '--exclude-dir=lib', '--exclude-dir=evidencias', '--exclude=evidencias.html'], { cwd: raiz })
  salida('Dónde aparece la frase pública de anvil', g3.stdout || '(en ningún sitio)')
  comprobar('La frase pública de anvil solo está en validator/common.js (valor por defecto de desarrollo)', g3.stdout.split('\n').filter(Boolean).every((f) => /validator\/common\.js$/.test(f)))
} catch (e) {
  escena('El generador se ha interrumpido', 'Las situaciones siguientes no se han probado.')
  salida('Error', e.stack ?? e)
  comprobar('El generador llega hasta el final', false, e.message)
} finally {
  await navegador?.close()
  for (const p of procesos.reverse()) await p.parar()
  escribir(dir('evidencias.html'), {
    titulo: TITULO,
    nota: `Generado el ${new Date().toLocaleString('es-ES')} con evidencias/generar.mjs, Node ${process.version}. Las salidas y capturas son de esa ejecución. La wallet del navegador es simulada: reenvía a anvil, que firma con sus cuentas desbloqueadas (no se usan claves privadas). Puertos propios: anvil 8731 y 8732, web 5731.`,
  })
  const r = resumen()
  console.log(`\n${r.total - r.fallos}/${r.total} comprobaciones superadas en ${r.escenas} situaciones`)
  process.exit(r.fallos ? 1 : 0)
}
