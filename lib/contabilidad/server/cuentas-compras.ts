import "server-only";

import { getAirtableClient, type AirtableRecord } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import type { CuentaCompra } from "../compras";
import { CAMPOS_CUENTA, toCuenta } from "./asientos";

/**
 * Lectura del Plan de cuentas para Compras (CC-F6-05a-FIX). Además de lo que necesita el motor, lee la
 * marca **Regularizadora**, obligatoria en `CuentaCompra`. Airtable omite un checkbox desmarcado, así
 * que «ausente» solo significa `false` si el campo se pidió en la lectura: si no se pidió, la lectura
 * se rechaza (fail closed), nunca se toma como `false`. Todavía no la usa ningún flujo (lo cablea 05b).
 */

const P = TABLES.planDeCuentas;

/** Los campos que tiene que pedir toda lectura de cuentas para Compras. */
export const CAMPOS_CUENTA_COMPRA: readonly string[] = [...CAMPOS_CUENTA, P.fields.regularizadora];

export const CUENTAS_COMPRAS_MESSAGES = {
  faltanCampos: (faltan: readonly string[]) =>
    `La lectura del Plan de cuentas para Compras no pidió ${faltan.join(", ")}: no se puede saber si una cuenta es regularizadora.`,
} as const;

/**
 * Una cuenta para Compras desde un registro del Plan leído con `camposLeidos`. Lanza si la lectura no
 * pidió todos los `CAMPOS_CUENTA_COMPRA` (en especial Regularizadora); un checkbox desmarcado → false.
 */
export function toCuentaCompra(r: AirtableRecord, camposLeidos: readonly string[]): CuentaCompra {
  const faltan = CAMPOS_CUENTA_COMPRA.filter((f) => !camposLeidos.includes(f));
  if (faltan.length > 0) throw new Error(CUENTAS_COMPRAS_MESSAGES.faltanCampos(faltan));
  return { ...toCuenta(r), regularizadora: r.fields[P.fields.regularizadora] === true };
}

/** Todas las cuentas del Plan, con la marca Regularizadora (siempre pedida). */
export async function cargarCuentasCompras(): Promise<CuentaCompra[]> {
  const campos = CAMPOS_CUENTA_COMPRA;
  return (await getAirtableClient().list(P.id, { fields: campos })).map((r) => toCuentaCompra(r, campos));
}
