import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import type { VentaReparable } from "@/lib/ventas-compras/types";

import type { CuentaContable } from "../asientos";
import { ventasConAsientoVigente } from "../integridad";
import { cuentasCategoriaVentas, type AsientoVenta } from "../ventas";
import type { ContextoContableVentas, CuentaOpcion } from "../ventas-importacion";
import { leerPorIds, type Actor, type Deps, type FalloAsiento } from "./asientos";
import { asientosQueQuedanDe, borrarNuevosDe, conAsientoVigenteDe, guardarAsientosDe, revertirAsientosPropiosDe } from "./importacion-asientos";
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

/** Un asiento que ESTE pedido creó y el motor confirmó (ID devuelto por `guardarAsiento`). */
export interface AsientoPropio {
  ventaId: string;
  asientoId: string;
}

export type ResultadoAsientosVentas =
  /** `yaTenian`: Ventas que ya tenían un asiento Vigente de otro pedido (409 `yaTieneAsiento`): no se tocan. */
  | { ok: true; propios: AsientoPropio[]; yaTenian: string[] }
  /** `propios`: los confirmados antes de la falla (los únicos que se pueden revertir); `fallida`: la Venta del asiento que falló. */
  | { ok: false; indice: number; fallo: FalloAsiento | { error: string }; propios: AsientoPropio[]; yaTenian: string[]; fallida: string };

/**
 * Guarda el asiento de cada Venta, EN SECUENCIA (cada uno pasa por el protocolo completo del motor:
 * borrador, verificación línea por línea, activación, relectura). Corta en el primero que falla.
 * `antes(i)` corre justo antes del asiento i (puntos de falla «import:ventas:asiento:<i>»).
 *
 * CC-F6-04b-FIX2: se anota el ID de cada asiento propio. Un 409 `yaTieneAsiento` (otro pedido le
 * registró el asiento a esa Venta, p. ej. dos reparaciones a la vez) NO es una falla: esa Venta ya está
 * completa, va a `yaTenian`, no se toca y se sigue con la siguiente. CC-F6-05b: el protocolo es el de
 * `importacion-asientos.ts`, compartido con Compras.
 */
export async function guardarAsientosDeVentas(
  items: readonly { ventaId: string; asiento: AsientoVenta }[],
  actor: Actor,
  opciones: { antes?: (indice: number) => void; deps?: Deps } = {},
): Promise<ResultadoAsientosVentas> {
  const r = await guardarAsientosDe("ventas", items.map((x) => ({ origenId: x.ventaId, asiento: x.asiento })), actor, opciones);
  const propios = r.propios.map((p) => ({ ventaId: p.origenId, asientoId: p.asientoId }));
  return r.ok ? { ok: true, propios, yaTenian: r.yaTenian } : { ok: false, indice: r.indice, fallo: r.fallo, propios, yaTenian: r.yaTenian, fallida: r.fallida };
}

/**
 * Revierte SOLO asientos propios, POR ID (CC-F6-04b-FIX3), en orden inverso: `borrarAsientoPorId` del
 * motor con el ID que devolvió `guardarAsiento` (mismo protocolo, mismo candado del origen). Los demás
 * asientos de la Venta (de otro pedido, Vigentes o no) nunca se tocan. Un propio que otra operación dejó
 * Anulado también se borra por ID (el motor lo permite). Si el motor no responde OK se relee el asiento:
 * si ya no existe, quedó revertido igual; si sigue, la Venta va a `fallidas` (no se borra, se informa).
 * Nunca lanza.
 */
export async function revertirAsientosPropios(propios: readonly AsientoPropio[], deps?: Deps): Promise<{ fallidas: string[]; revertidos: string[] }> {
  return revertirAsientosPropiosDe(
    "ventas",
    propios.map((p) => ({ origenId: p.ventaId, asientoId: p.asientoId })),
    deps,
  );
}

/**
 * Borra las Ventas creadas por este pedido en un rollback (CC-F6-04b-FIX3). Cada una, bajo el candado
 * del origen del motor (`enExclusivaDeOrigen`, el mismo que usa `guardarAsiento`): se releen sus asientos
 * JUSTO antes del borrado y
 * - si tiene algún asiento que este pedido NO creó (Vigente o no: otro pedido la reparó) → no se borra
 *   (`conAsientoAjeno`: «no revertida, apareció un asiento ajeno»);
 * - si todavía tiene un asiento propio (no se pudo revertir) → no se borra (`conAsientoPropio`);
 * - sin asientos → `borrar(id)` (el llamador borra y verifica por ID): `borradas` o `inciertas`.
 * Una que ya no existe cuenta como borrada; una que no se puede leer, como incierta. El candado es solo
 * de esta instancia: entre dos instancias queda la ventana documentada en AGENTS.md. Nunca lanza.
 */
export async function borrarVentasNuevas(
  ventaIds: readonly string[],
  asientosPropios: ReadonlySet<string>,
  borrar: (ventaId: string) => Promise<boolean>,
): Promise<{ borradas: string[]; conAsientoAjeno: string[]; conAsientoPropio: string[]; inciertas: string[] }> {
  return borrarNuevosDe("ventas", ventaIds, asientosPropios, borrar);
}

/**
 * ¿La Venta tiene un asiento Vigente? null = no se pudo leer (fail-closed: el llamador no sigue).
 * Para las guardas temporales de edición y borrado (CC-F6-04b, se sacan en CC-F6-04c).
 */
export async function ventaConAsientoVigente(id: string): Promise<boolean | null> {
  return conAsientoVigenteDe("ventas", id);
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

/** Los asientos (cualquier Estado) que todavía vinculan a cada Venta, para el log. Nunca lanza. */
export async function asientosQueQuedan(ventaIds: readonly string[]): Promise<Record<string, string[] | "ilegible">> {
  return asientosQueQuedanDe("ventas", ventaIds);
}
