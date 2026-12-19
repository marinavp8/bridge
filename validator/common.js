// Utilidades compartidas por deploy.js y validator.js
const fs = require("fs");
const path = require("path");
const { HDNodeWallet } = require("ethers");

const ROOT = path.join(__dirname, "..");
// Mnemónico público por defecto de anvil (solo desarrollo local)
const MNEMONIC = process.env.MNEMONIC || "test test test test test test test test test test test junk";

const wallet = (i) => HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`);
const artifact = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "out", `${name}.sol`, `${name}.json`), "utf8"));
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(ROOT, "web", "config.json");

module.exports = { wallet, artifact, CONFIG_PATH, ROOT };
