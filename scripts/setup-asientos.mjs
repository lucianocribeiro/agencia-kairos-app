#!/usr/bin/env node
/**
 * Crea (o verifica) las tablas contables de Fase 6 (CC-F6-02a): Asientos, Líneas de asiento,
 * Aplicaciones y Cierres mensuales, y los Parámetros «Fecha de cierre del ejercicio» y
 * «Participación SK». La lógica está en scripts/lib/setup-asientos.mjs (testeada en
 * test/setup-asientos.test.ts).
 *
 * Uso: npm run setup:asientos [-- --verify]   (lee .env.local)
 * `--verify`: solo lee (GET); nunca crea ni escribe.
 */
import process from "node:process";

import nextEnv from "@next/env";

import { setupAsientos } from "./lib/setup-asientos.mjs";

nextEnv.loadEnvConfig(process.cwd(), true, { info: () => {}, error: console.error });

process.exitCode = await setupAsientos({
  token: process.env.AIRTABLE_TOKEN,
  baseId: process.env.AIRTABLE_BASE_ID,
  verifyOnly: process.argv.includes("--verify"),
});
