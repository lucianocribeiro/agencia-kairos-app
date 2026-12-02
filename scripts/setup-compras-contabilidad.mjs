#!/usr/bin/env node
/**
 * Esquema aditivo de la contabilidad de Compras (CC-F6-05a): Compras › «Categoría cuenta», «Forma de
 * pago» y «Cuenta Otros Tributos» (links a Plan de cuentas, con sus inversos) y «Asignación» (single
 * select). Nunca escribe registros ni Parámetros. La lógica está en
 * scripts/lib/setup-compras-contabilidad.mjs (testeada en test/setup-compras-contabilidad.test.ts).
 *
 * Uso: npm run setup:compras-contabilidad [-- --apply | -- --verify]   (lee .env.local)
 * Sin opciones: dry-run (solo GET, muestra lo que se crearía). `--apply`: crea lo que falta.
 * `--verify`: solo lee (GET); nunca crea ni escribe.
 */
import process from "node:process";

import nextEnv from "@next/env";

import { setupComprasContabilidad } from "./lib/setup-compras-contabilidad.mjs";

nextEnv.loadEnvConfig(process.cwd(), true, { info: () => {}, error: console.error });

const apply = process.argv.includes("--apply");
const verify = process.argv.includes("--verify");
if (apply && verify) {
  console.error("✖ Usá --apply o --verify, no los dos.");
  process.exit(1);
}

process.exitCode = await setupComprasContabilidad({
  token: process.env.AIRTABLE_TOKEN,
  baseId: process.env.AIRTABLE_BASE_ID,
  mode: apply ? "apply" : verify ? "verify" : "dry-run",
});
