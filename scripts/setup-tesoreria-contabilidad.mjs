#!/usr/bin/env node
/**
 * Esquema aditivo de la contabilidad de Tesorería (CC-F6-06a): Tesorería › «Tipo contable» (single
 * select), «TC asignado» (number, 4 decimales) y «Cuenta contable» (link a Plan de cuentas, con su
 * inverso); Aplicaciones solo se comprueba. Nunca escribe registros. La lógica está en
 * scripts/lib/setup-tesoreria-contabilidad.mjs (testeada en test/setup-tesoreria-contabilidad.test.ts).
 *
 * Uso: npm run setup:tesoreria-contabilidad [-- --apply | -- --verify]   (lee .env.local)
 * Sin opciones: dry-run (solo GET, muestra lo que se crearía). `--apply`: crea lo que falta.
 * `--verify`: solo lee (GET); nunca crea ni escribe.
 */
import process from "node:process";

import nextEnv from "@next/env";

import { setupTesoreriaContabilidad } from "./lib/setup-tesoreria-contabilidad.mjs";

nextEnv.loadEnvConfig(process.cwd(), true, { info: () => {}, error: console.error });

const apply = process.argv.includes("--apply");
const verify = process.argv.includes("--verify");
if (apply && verify) {
  console.error("✖ Usá --apply o --verify, no los dos.");
  process.exit(1);
}

process.exitCode = await setupTesoreriaContabilidad({
  token: process.env.AIRTABLE_TOKEN,
  baseId: process.env.AIRTABLE_BASE_ID,
  mode: apply ? "apply" : verify ? "verify" : "dry-run",
});
