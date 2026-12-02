import "server-only";

import { getAirtableClient } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import type { CuentaContable } from "../asientos";
import { cuentaPorDefectoDeParametros, type CuentaPorDefecto } from "../parametros-cuentas";
import { cargarCuentas } from "./asientos";

/**
 * Cuentas por defecto de Parámetros (CC-F6-04a): «Cuenta de ingresos por defecto» y «Cuenta de egresos
 * por defecto». Vacías o inválidas → sin cuenta por defecto (con aviso si no están vacías); nunca lanza
 * por el Valor. Todavía no la usa ningún flujo (F6-04b/05).
 */
export async function leerCuentasPorDefecto(cuentas?: readonly CuentaContable[]): Promise<{ ingresos: CuentaPorDefecto<CuentaContable>; egresos: CuentaPorDefecto<CuentaContable> }> {
  const P = TABLES.parametros;
  const [registros, plan] = await Promise.all([
    getAirtableClient().list(P.id, { fields: [P.fields.concepto, P.fields.valor] }),
    cuentas ? Promise.resolve(cuentas) : cargarCuentas(),
  ]);
  const parametros = registros.map((r) => ({ concepto: r.fields[P.fields.concepto], valor: r.fields[P.fields.valor] }));
  return {
    ingresos: cuentaPorDefectoDeParametros(parametros, "ingresos", plan),
    egresos: cuentaPorDefectoDeParametros(parametros, "egresos", plan),
  };
}
