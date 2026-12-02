#!/usr/bin/env node
/**
 * Esquema aditivo de la contabilidad de Ventas (CC-F6-04a): Ventas › «Categoría cuenta» y
 * «Cuenta Otros Tributos» (links a Plan de cuentas, con sus inversos) y los Parámetros vacíos
 * «Cuenta de ingresos por defecto» y «Cuenta de egresos por defecto». La lógica está en
 * scripts/lib/setup-ventas-contabilidad.mjs (testeada en test/setup-ventas-contabilidad.test.ts).
 *
 * Uso: npm run setup:ventas-contabilidad [-- --apply | -- --verify]   (lee .env.local)
 * Sin opciones: dry-run (solo GET, muestra lo que se crearía). `--apply`: crea lo que falta.
 * `--verify`: solo lee (GET); nunca crea ni escribe.
 */
import process from "node:process";

import nextEnv from "@next/env";

import { setupVentasContabilidad } from "./lib/setup-ventas-contabilidad.mjs";

nextEnv.loadEnvConfig(process.cwd(), true, { info: () => {}, error: console.error });

const apply = process.argv.includes("--apply");
const verify = process.argv.includes("--verify");
if (apply && verify) {
  console.error("✖ Usá --apply o --verify, no los dos.");
  process.exit(1);
}

process.exitCode = await setupVentasContabilidad({
  token: process.env.AIRTABLE_TOKEN,
  baseId: process.env.AIRTABLE_BASE_ID,
  mode: apply ? "apply" : verify ? "verify" : "dry-run",
});
