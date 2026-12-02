import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import type { CuentaContable } from "../asientos";
import { cuentasCategoriaVentas, type AsientoVenta } from "../ventas";
import type { ContextoContableVentas, CuentaOpcion } from "../ventas-importacion";
import { borrarAsientoDeOrigen, guardarAsiento, leerAsientosDeOrigen, type Actor, type Deps, type FalloAsiento } from "./asientos";
import { leerCuentasPorDefecto } from "./parametros-cuentas";

/**
 * Importación de Ventas con asiento (CC-F6-04b), la parte que toca la contabilidad. La usa
 * `lib/ventas-compras/server/service.ts` (confirmParsed), que no nombra campos contables: los links
 * «Categoría cuenta» y «Cuenta Otros Tributos» de Ventas y los asientos se escriben solo desde acá.
 */

const P = TABLES.planDeCuentas;
const V = TABLES.ventas;

export const VENTAS_IMPORTACION_MESSAGES = {
  porDefectoNoSirve: (codigo: string) =>
    `La «Cuenta de ingresos por defecto» (${codigo}) no se puede usar en una venta (tiene que ser de ingresos, imputable, activa y aceptar pesos): elegí la cuenta de cada fila.`,
} as const;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** El Plan de cuentas con nombres (una lectura) y la cuenta de ingresos por defecto, para la vista previa y la confirmación. */
export async function cargarContextoContableVentas(): Promise<ContextoContableVentas> {
  const F = P.fields;
  const registros = await getAirtableClient().list(P.id, { fields: [F.codigo, F.nombre, F.imputable, F.estado, F.moneda, F.requiereUn, F.requiereProyecto] });
  const plan: CuentaOpcion[] = registros
    .map((r) => ({
      id: r.id,
      codigo: text(r.fields[F.codigo]),
      nombre: text(r.fields[F.nombre]),
      imputable: r.fields[F.imputable] === true,
      estado: r.fields[F.estado] === "Activa" ? ("Activa" as const) : ("Inactiva" as const),
      moneda: text(r.fields[F.moneda]) as CuentaContable["moneda"],
      requiereUN: r.fields[F.requiereUn] === true,
      requiereProyecto: r.fields[F.requiereProyecto] === true,
    }))
    .sort((a, b) => a.codigo.localeCompare(b.codigo, "es", { numeric: true }));
  const { ingresos } = await leerCuentasPorDefecto(plan);
  if (!ingresos.cuenta) return { plan, cuentaPorDefecto: null, avisoPorDefecto: ingresos.aviso };
  const sirve = cuentasCategoriaVentas(plan).some((c) => c.id === ingresos.cuenta!.id);
  return sirve
    ? { plan, cuentaPorDefecto: ingresos.cuenta.id, avisoPorDefecto: null }
    : { plan, cuentaPorDefecto: null, avisoPorDefecto: VENTAS_IMPORTACION_MESSAGES.porDefectoNoSirve(ingresos.cuenta.codigo) };
}

/** Los links contables de una Venta nueva (uno o ninguno cada uno). */
export function camposContablesVenta(categoria: string, otrosTributos: string | null): Fields {
  return { [V.fields.categoriaCuenta]: [categoria], ...(otrosTributos ? { [V.fields.cuentaOtrosTributos]: [otrosTributos] } : {}) };
}

export type ResultadoAsientosVentas =
  | { ok: true; asientos: string[] }
  /** `aRevertir`: las Ventas que llegaron a tener asiento (más la que falló en el motor, por si quedó algo). */
  | { ok: false; indice: number; fallo: FalloAsiento | { error: string }; aRevertir: string[] };

/**
 * Guarda el asiento de cada Venta, EN SECUENCIA (cada uno pasa por el protocolo completo del motor:
 * borrador, verificación línea por línea, activación, relectura). Corta en el primero que falla.
 * `antes(i)` corre justo antes del asiento i (puntos de falla «import:ventas:asiento:<i>»).
 */
export async function guardarAsientosDeVentas(
  items: readonly { ventaId: string; asiento: AsientoVenta }[],
  actor: Actor,
  opciones: { antes?: (indice: number) => void; deps?: Deps } = {},
): Promise<ResultadoAsientosVentas> {
  const asientos: string[] = [];
  for (const [i, { ventaId, asiento }] of items.entries()) {
    const anteriores = items.slice(0, i).map((x) => x.ventaId);
    try {
      opciones.antes?.(i);
    } catch {
      return { ok: false, indice: i, fallo: { error: "falla inyectada" }, aRevertir: anteriores };
    }
    let r: Awaited<ReturnType<typeof guardarAsiento>>;
    try {
      r = await guardarAsiento({ ...asiento, vinculos: { venta: [ventaId], compra: [], tesoreria: [] } }, actor, opciones.deps);
    } catch {
      return { ok: false, indice: i, fallo: { error: "error inesperado" }, aRevertir: [...anteriores, ventaId] };
    }
    if (!r.ok) return { ok: false, indice: i, fallo: r, aRevertir: [...anteriores, ventaId] };
    asientos.push(r.data.id);
  }
  return { ok: true, asientos };
}

/**
 * Saca el asiento de cada Venta por el camino del motor (`borrarAsientoDeOrigen`: desvincula, relee y
 * borra solo lo confirmado como Anulado y sin vincular). En orden inverso. Devuelve las Ventas cuyo
 * asiento NO se pudo sacar (no se deben borrar: quedarían asientos colgando). Nunca lanza.
 */
export async function revertirAsientosDeVentas(ventaIds: readonly string[], deps?: Deps): Promise<{ fallidas: string[] }> {
  const fallidas: string[] = [];
  for (const id of [...ventaIds].reverse()) {
    try {
      const r = await borrarAsientoDeOrigen({ tabla: "ventas", id }, deps);
      if (!r.ok) fallidas.push(id);
    } catch {
      fallidas.push(id);
    }
  }
  return { fallidas: fallidas.reverse() };
}

/**
 * ¿La Venta tiene un asiento Vigente? null = no se pudo leer (fail-closed: el llamador no sigue).
 * Para las guardas temporales de edición y borrado (CC-F6-04b, se sacan en CC-F6-04c).
 */
export async function ventaConAsientoVigente(id: string): Promise<boolean | null> {
  try {
    const asientos = await leerAsientosDeOrigen({ tabla: "ventas", id });
    if (asientos === null) return false;
    return asientos.some((a) => a.estado === "Vigente");
  } catch {
    return null;
  }
}
