// Acumula las evidencias y las convierte en un HTML autocontenido.
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'

const escenas = []
let actual
let grupoActual = ''

const limpiar = (t) =>
  String(t)
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replaceAll(homedir(), '~')
const html = (t) => limpiar(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const grupo = (nombre) => (grupoActual = nombre)
export function escena(titulo, explica) {
  actual = { grupo: grupoActual, titulo, explica, bloques: [], checks: [] }
  escenas.push(actual)
  console.log(`\n== ${titulo}`)
}
export function salida(titulo, texto) {
  actual.bloques.push(`<figure><figcaption>${html(titulo)}</figcaption><pre>${html(texto).trim()}</pre></figure>`)
}
export function imagen(titulo, buffer, estrecha = false) {
  actual.bloques.push(
    `<figure><figcaption>${html(titulo)}</figcaption><img${estrecha ? ' class="movil"' : ''} alt="${html(titulo)}" src="data:image/jpeg;base64,${buffer.toString('base64')}"></figure>`,
  )
}
export function comprobar(descripcion, ok, detalle = '') {
  actual.checks.push({ descripcion, ok: !!ok })
  console.log(`  ${ok ? 'OK   ' : 'FALLA'} ${descripcion}${ok || !detalle ? '' : ` -> ${limpiar(detalle)}`}`)
}

export const resumen = () => {
  const todas = escenas.flatMap((e) => e.checks)
  return { total: todas.length, fallos: todas.filter((c) => !c.ok).length, escenas: escenas.length }
}

export function escribir(ruta, { titulo, nota }) {
  const { total, fallos } = resumen()
  const grupos = [...new Set(escenas.map((e) => e.grupo))]
  const marca = (ok) => `<b class="${ok ? 'ok' : 'ko'}">${ok ? 'Superada' : 'Fallida'}</b>`
  const estado = (e) => (e.checks.length ? marca(e.checks.every((c) => c.ok)) : '<em>Sin comprobaciones</em>')
  const indice = grupos
    .map(
      (g) =>
        `<h3>${html(g)}</h3><ul>${escenas
          .map((e, i) => (e.grupo !== g ? '' : `<li><a href="#e${i}">${html(e.titulo)}</a> ${estado(e)}</li>`))
          .join('')}</ul>`,
    )
    .join('')
  const cuerpo = grupos
    .map(
      (g) =>
        `<h2>${html(g)}</h2>` +
        escenas
          .map((e, i) =>
            e.grupo !== g
              ? ''
              : `<section id="e${i}"><h3>${html(e.titulo)}</h3><p>${html(e.explica)}</p><ul class="checks">${e.checks
                  .map((c) => `<li>${marca(c.ok)} ${html(c.descripcion)}</li>`)
                  .join('')}</ul>${e.bloques.join('')}</section>`,
          )
          .join(''),
    )
    .join('')
  writeFileSync(
    ruta,
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${html(titulo)}</title><style>
*{box-sizing:border-box}body{margin:0 auto;max-width:62rem;padding:1.5rem;background:#f5f8f7;color:#17211f;font:16px/1.55 'Avenir Next',system-ui,sans-serif}
h1{font-size:1.9rem;line-height:1.2}h2{margin-top:3rem;border-bottom:2px solid #17211f}a{color:#0a6b53}
section,nav{background:#fff;border:1px solid #d5dedb;border-radius:10px;padding:0 1.25rem 1rem;margin:1.25rem 0}
.checks{list-style:none;padding:0}b.ok,b.ko{font-size:.75rem;padding:.1rem .45rem;border-radius:4px;color:#fff;background:#0a6b53}b.ko{background:#a5291f}
.total{font-size:1.2rem}figure{margin:1rem 0}figcaption{font-weight:600;font-size:.9rem;margin-bottom:.3rem}
pre{background:#f0f3f2;border-radius:6px;padding:.8rem;overflow:auto;max-height:26rem;font:12px/1.45 ui-monospace,Menlo,monospace}
img{max-width:100%;border:1px solid #d5dedb;border-radius:6px}img.movil{max-width:22rem}
</style></head><body>
<h1>${html(titulo)}</h1>
<p class="total">${total - fallos} de ${total} comprobaciones superadas${fallos ? `, <b class="ko">${fallos} fallidas</b>` : ''}.</p>
<p>${html(nota)}</p>
<nav>${indice}</nav>${cuerpo}</body></html>`,
  )
}
