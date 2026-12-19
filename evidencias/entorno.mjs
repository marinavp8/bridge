// Procesos y utilidades que usa el generador.
import { execFile, spawn } from 'node:child_process'
import net from 'node:net'

export const espera = (ms) => new Promise((r) => setTimeout(r, ms))

/** Ejecuta un comando y devuelve su salida y código, sin lanzar. */
export function ejecutar(cmd, args, opciones = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { maxBuffer: 20e6, ...opciones, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...opciones.env } },
      (error, stdout, stderr) => resolve({ codigo: error ? (error.code ?? 1) : 0, texto: `${stdout}${stderr}`, stdout: stdout.trim() }),
    )
  })
}

export function proceso(cmd, args, opciones = {}) {
  const hijo = spawn(cmd, args, { ...opciones, env: { ...process.env, ...opciones.env } })
  let log = ''
  hijo.stdout.on('data', (d) => (log += d))
  hijo.stderr.on('data', (d) => (log += d))
  let marca = 0
  return {
    /** Lo escrito desde la última llamada. */
    nuevo() {
      const trozo = log.slice(marca)
      marca = log.length
      return trozo
    },
    parar: () =>
      new Promise((r) => {
        if (hijo.exitCode !== null || hijo.signalCode) return r()
        hijo.once('exit', r)
        hijo.kill('SIGTERM')
      }),
  }
}


/** Repite hasta que `fn` devuelve algo verdadero. Devuelve el último valor. */
export async function hasta(fn, ms = 20000) {
  const fin = Date.now() + ms
  let valor
  do {
    try {
      valor = await fn()
      if (valor) return valor
    } catch {}
    await espera(200)
  } while (Date.now() < fin)
  return valor
}

/** Proxy TCP que se puede cortar para simular la caída de un servicio. */
export async function proxy(puerto, destino) {
  const abiertos = new Set()
  let cortado = false
  const servidor = net.createServer((entrada) => {
    if (cortado) return entrada.destroy()
    const salida = net.connect(destino, '127.0.0.1')
    for (const s of [entrada, salida]) {
      abiertos.add(s)
      s.on('error', () => {})
      s.on('close', () => {
        abiertos.delete(s)
        entrada.destroy()
        salida.destroy()
      })
    }
    entrada.pipe(salida).pipe(entrada)
  })
  await new Promise((r) => servidor.listen(puerto, '127.0.0.1', r))
  return {
    cortar() {
      cortado = true
      for (const s of abiertos) s.destroy()
    },
    restaurar: () => (cortado = false),
    cerrar: () => {
      for (const s of abiertos) s.destroy()
      servidor.close()
    },
  }
}

/**
 * Wallet de pruebas para `contexto.addInitScript(walletDePrueba, { rpcUrl, cuenta })`.
 * Reenvía al nodo, que firma con sus cuentas desbloqueadas: no hay claves.
 * `chainId` simula otra red; `rechaza` simula que el usuario no firma.
 */
export function walletDePrueba({ rpcUrl, cuenta, chainId, rechaza }) {
  const nodo = async (method, params) => {
    const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    const j = await r.json()
    if (j.error) throw j.error
    return j.result
  }
  window.ethereum = {
    on() {},
    removeListener() {},
    async request({ method, params }) {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [cuenta]
      if (method === 'eth_chainId' && chainId) return chainId
      if (method === 'wallet_switchEthereumChain') {
        chainId = undefined
        return null
      }
      if (method === 'eth_sendTransaction' && rechaza) throw { code: 4001, message: 'User rejected the request.' }
      return nodo(method, params ?? [])
    },
  }
}
