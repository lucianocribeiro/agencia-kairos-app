import "server-only";

import { getAirtableClient, type AirtableRecord } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import type { CuentaCompra } from "../compras";
import { CAMPOS_CUENTA, toCuenta } from "./asientos";

/**
 * Lectura del Plan de cuentas para Compras (CC-F6-05a-FIX / FIX2). Además de lo que necesita el motor,
 * lee la marca **Regularizadora**, obligatoria en `CuentaCompra`. Airtable omite un checkbox desmarcado,
 * así que «ausente» solo significa `false` si el campo se pidió en la lectura. Por eso **el único
 * constructor de `CuentaCompra` desde registros es `cargarCuentasCompras()`**: pide los campos y los
 * mapea en la misma función. El mapeo es privado; no hay ninguna función exportada que arme una
 * `CuentaCompra` a partir de un registro cualquiera (un registro leído sin Regularizadora pasaría por
 * `false`). Todavía no la usa ningún flujo (lo cablea 05b).
 */

const P = TABLES.planDeCuentas;

/** Los campos que pide `cargarCuentasCompras` (los del motor + Regularizadora). Solo informativo: congelado. */
export const CAMPOS_CUENTA_COMPRA: readonly string[] = Object.freeze([...CAMPOS_CUENTA, P.fields.regularizadora]);

/** Privado: solo es correcto para registros leídos con `CAMPOS_CUENTA_COMPRA` (checkbox desmarcado → false). */
const aCuentaCompra = (r: AirtableRecord): CuentaCompra => ({ ...toCuenta(r), regularizadora: r.fields[P.fields.regularizadora] === true });

/** Todas las cuentas del Plan, con la marca Regularizadora (siempre pedida acá mismo). */
export async function cargarCuentasCompras(): Promise<CuentaCompra[]> {
  const registros = await getAirtableClient().list(P.id, { fields: [...CAMPOS_CUENTA, P.fields.regularizadora] });
  return registros.map(aCuentaCompra);
}
