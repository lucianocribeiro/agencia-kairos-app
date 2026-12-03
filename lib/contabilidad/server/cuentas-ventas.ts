import "server-only";

import { getAirtableClient, type AirtableRecord } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import type { CuentaOpcionVenta } from "../ventas-importacion";
import { CAMPOS_CUENTA, toCuenta } from "./asientos";

/**
 * Lectura del Plan de cuentas para Ventas (CC-F6-06a, espejo de `cuentas-compras.ts`). Airtable omite un
 * checkbox desmarcado, así que «Regularizadora ausente» solo significa `false` si el campo se pidió. Por
 * eso **el único constructor de `CuentaVenta` desde registros es `cargarCuentasVentas()`**: pide los campos
 * y los mapea en la misma función. El mapeo es privado.
 */

const P = TABLES.planDeCuentas;

/** Los campos que pide `cargarCuentasVentas` (los del motor + Regularizadora + el Nombre). Solo informativo: congelado. */
export const CAMPOS_CUENTA_VENTA: readonly string[] = Object.freeze([...CAMPOS_CUENTA, P.fields.regularizadora, P.fields.nombre]);

/** Privado: solo es correcto para registros leídos con `CAMPOS_CUENTA_VENTA` (checkbox desmarcado → false). */
const aCuentaVenta = (r: AirtableRecord): CuentaOpcionVenta => ({
  ...toCuenta(r),
  regularizadora: r.fields[P.fields.regularizadora] === true,
  nombre: typeof r.fields[P.fields.nombre] === "string" ? (r.fields[P.fields.nombre] as string).trim() : "",
});

/** Todas las cuentas del Plan, con la marca Regularizadora (siempre pedida acá mismo) y su nombre. */
export async function cargarCuentasVentas(): Promise<CuentaOpcionVenta[]> {
  const registros = await getAirtableClient().list(P.id, { fields: [...CAMPOS_CUENTA, P.fields.regularizadora, P.fields.nombre] });
  return registros.map(aCuentaVenta);
}
