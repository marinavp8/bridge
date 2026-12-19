# Bridge A ⇄ B (EVM, dos anvil)

- **A → B**: `BridgeLock.lock` (bloquea TKA en A) → validadores → `BridgeMint` acuña wTKA en B.
- **B → A**: `BridgeMint.burn` (quema wTKA) → validadores → `BridgeLock` desbloquea TKA en A.
- **Validadores externos** (`validator/validator.js`, procesos independientes con clave propia): vigilan `Initiated` y llaman a `confirm` en el destino; al llegar al umbral (2 de 3) se ejecuta.
- **Pausa** (`PAUSER_ROLE`) y **límites configurables** (`DEFAULT_ADMIN_ROLE`): mínimo, máximo por envío y límite diario (ventana 24h) en salida y en entrada.

```
./desplegar.sh   # 2 anvil (8545/31337, 8546/31338) + deploy + 7 validadores + web en :8080
./parar.sh
forge test
```
Wallet de prueba: importa en MetaMask la cuenta 4 de anvil (usuario) o la 0 (admin/pauser). Validadores: cuentas 1–3. Mnemónico público de anvil: solo para local.

## Evidencias
`evidencias.html` es un informe autocontenido generado ejecutando el proyecto de verdad (tests, cobertura, despliegue, A→B, B→A, comité aleatorio, límites, pausa, móvil, secretos). La wallet del navegador es simulada: reenvía a anvil, que firma con cuentas desbloqueadas.

```
cd evidencias && npm install && npx playwright install chromium && npm run generar
```
Usa puertos propios (anvil 8731 y 8732, web 5731), así que no choca con `desplegar.sh`. Tarda unos 4 minutos.

Nota: las anvil se arrancan con `--block-time 1`; con automine, anvil resuelve las lecturas contra el último bloque y un comité caducado parecería vigente.
