import "server-only";

import type { PlannedUpdate } from "@/lib/abm/server/compensation";
import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import type { VentaReparable } from "@/lib/ventas-compras/types";

import type { CuentaContable } from "../asientos";
import { ventasConAsientoVigente } from "../integridad";
import { cuentasCategoriaVentas, type AsientoVenta } from "../ventas";
import type { ContextoContableVentas, CuentaOpcion } from "../ventas-importacion";
import { borrarAsientoDeOrigen, guardarAsiento, leerAsientosDeOrigen, leerPorIds, type Actor, type Deps, type FalloAsiento } from "./asientos";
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

// ── CC-F6-04b-FIX: Ventas ya creadas, con o sin asiento ───────────────────────

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Una Venta existente por Clave ARCA, con lo que la importación necesita saber de su asiento. */
export interface VentaImportada extends VentaReparable {
  clave: string;
  /** Tiene «Categoría cuenta» (la creó la importación con asiento). */
  conCuenta: boolean;
  /** Algún asiento Vigente la vincula. */
  conVigente: boolean;
}

/**
 * Las Ventas cuyas Claves ARCA están en `claves`, con el estado de su asiento (Ventas › «Asientos» y el
 * Estado de cada asiento, que además tiene que vincular a la Venta). LANZA si una lectura falla: quien
 * llama falla cerrado (503) y nunca clasifica a ciegas. Si hay Claves repetidas en la base, la primera.
 */
export async function leerVentasImportadas(claves: ReadonlySet<string>): Promise<Map<string, VentaImportada>> {
  const F = V.fields;
  const out = new Map<string, VentaImportada>();
  if (claves.size === 0) return out;
  const registros = await getAirtableClient().list(V.id, {
    fields: [F.claveArca, F.categoriaCuenta, F.cuentaOtrosTributos, F.asientos, F.proyecto, F.unidadNegocio, F.cliente],
  });
  const delArchivo = registros.filter((r) => claves.has(text(r.fields[F.claveArca])));
  const vinculados = delArchivo.flatMap((r) => ids(r.fields[F.asientos]));
  const A = TABLES.asientos;
  const asientos = vinculados.length === 0 ? [] : await leerPorIds(A.id, vinculados, [A.fields.estado, A.fields.venta]);
  const conVigente = ventasConAsientoVigente(asientos.map((a) => ({ estado: typeof a.fields[A.fields.estado] === "string" ? (a.fields[A.fields.estado] as string) : null, venta: ids(a.fields[A.fields.venta]) })));
  for (const r of delArchivo) {
    const clave = text(r.fields[F.claveArca]);
    if (out.has(clave)) continue;
    const cuenta = ids(r.fields[F.categoriaCuenta])[0] ?? null;
    out.set(clave, {
      id: r.id,
      clave,
      cuenta,
      cuentaOt: ids(r.fields[F.cuentaOtrosTributos])[0] ?? null,
      proyecto: ids(r.fields[F.proyecto])[0] ?? null,
      unidadNegocio: ids(r.fields[F.unidadNegocio])[0] ?? null,
      cliente: ids(r.fields[F.cliente])[0] ?? null,
      conCuenta: cuenta !== null,
      conVigente: conVigente.has(r.id),
    });
  }
  return out;
}

/** Venta incompleta de la importación: «Categoría cuenta» y sin asiento Vigente. */
export const faltaAsiento = (v: Pick<VentaImportada, "conCuenta" | "conVigente">) => v.conCuenta && !v.conVigente;

/**
 * Estado de las Claves de un archivo, desde la base: `conAsiento` = Ventas con asiento Vigente;
 * `pendientes` = Claves que no están en la base o están como «Falta asiento». LANZA si no se puede leer.
 */
export async function estadoDeClavesVentas(claves: ReadonlySet<string>): Promise<{ conAsiento: number; pendientes: number }> {
  const ventas = await leerVentasImportadas(claves);
  let conAsiento = 0;
  let pendientes = 0;
  for (const clave of claves) {
    const v = ventas.get(clave);
    if (!v || faltaAsiento(v)) pendientes++;
    if (v?.conVigente) conAsiento++;
  }
  return { conAsiento, pendientes };
}

/**
 * Reparación de una Venta «Falta asiento»: si el usuario eligió otras cuentas que las guardadas, el cambio
 * de los links (con los valores anteriores, para el rollback). null si no cambia nada.
 */
export function actualizacionCuentasVenta(venta: VentaReparable, categoria: string, otrosTributos: string | null): PlannedUpdate | null {
  if (venta.cuenta === categoria && venta.cuentaOt === otrosTributos) return null;
  const F = V.fields;
  return {
    id: venta.id,
    fields: { [F.categoriaCuenta]: [categoria], [F.cuentaOtrosTributos]: otrosTributos ? [otrosTributos] : [] },
    previous: { [F.categoriaCuenta]: venta.cuenta ? [venta.cuenta] : [], [F.cuentaOtrosTributos]: venta.cuentaOt ? [venta.cuentaOt] : [] },
  };
}

/** Los asientos (cualquier Estado) que todavía vinculan a cada Venta, para el log. Nunca lanza. */
export async function asientosQueQuedan(ventaIds: readonly string[]): Promise<Record<string, string[] | "ilegible">> {
  const out: Record<string, string[] | "ilegible"> = {};
  for (const id of ventaIds) {
    try {
      out[id] = ((await leerAsientosDeOrigen({ tabla: "ventas", id })) ?? []).map((a) => a.id);
    } catch {
      out[id] = "ilegible";
    }
  }
  return out;
}
