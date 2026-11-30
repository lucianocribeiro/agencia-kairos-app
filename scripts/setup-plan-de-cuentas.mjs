#!/usr/bin/env node
/**
 * Crea (o verifica) la tabla "Plan de cuentas" y carga scripts/data/plan-de-cuentas.csv (CC-F6-01).
 * La lógica está en scripts/lib/setup-plan-de-cuentas.mjs (testeada en test/setup-plan-de-cuentas.test.ts).
 *
 * Uso: npm run setup:plan-de-cuentas [-- --verify]   (lee .env.local)
 * `--verify`: solo lee (GET); nunca crea ni escribe.
 */
import process from "node:process";

import nextEnv from "@next/env";

import { setupPlanDeCuentas } from "./lib/setup-plan-de-cuentas.mjs";

nextEnv.loadEnvConfig(process.cwd(), true, { info: () => {}, error: console.error });

process.exitCode = await setupPlanDeCuentas({
  token: process.env.AIRTABLE_TOKEN,
  baseId: process.env.AIRTABLE_BASE_ID,
  verifyOnly: process.argv.includes("--verify"),
});
