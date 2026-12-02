import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import type { VentaReparable } from "@/lib/ventas-compras/types";

import type { CuentaContable } from "../asientos";
import { ventasConAsientoVigente } from "../integridad";
import { cuentasCategoriaVentas, type AsientoVenta } from "../ventas";
import type { ContextoContableVentas, CuentaOpcion } from "../ventas-importacion";
import { borrarAsientoPorId, enExclusivaDeOrigen, guardarAsiento, leerAsientosDeOrigen, leerPorIds, type Actor, type Deps, type FalloAsiento } from "./asientos";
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
 * completa, va a `yaTenian`, no se toca y se sigue con la siguiente.
 */
export async function guardarAsientosDeVentas(
  items: readonly { ventaId: string; asiento: AsientoVenta }[],
  actor: Actor,
  opciones: { antes?: (indice: number) => void; deps?: Deps } = {},
): Promise<ResultadoAsientosVentas> {
  const propios: AsientoPropio[] = [];
  const yaTenian: string[] = [];
  for (const [i, { ventaId, asiento }] of items.entries()) {
    const corte = (fallo: FalloAsiento | { error: string }) => ({ ok: false as const, indice: i, fallo, propios, yaTenian, fallida: ventaId });
    try {
      opciones.antes?.(i);
    } catch {
      return corte({ error: "falla inyectada" });
    }
    let r: Awaited<ReturnType<typeof guardarAsiento>>;
    try {
      r = await guardarAsiento({ ...asiento, vinculos: { venta: [ventaId], compra: [], tesoreria: [] } }, actor, opciones.deps);
    } catch {
      return corte({ error: "error inesperado" });
    }
    if (!r.ok && r.codigo === "yaTieneAsiento") {
      yaTenian.push(ventaId);
      continue;
    }
    if (!r.ok) return corte(r);
    propios.push({ ventaId, asientoId: r.data.id });
  }
  return { ok: true, propios, yaTenian };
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
  const fallidas: string[] = [];
  const revertidos: string[] = [];
  for (const { ventaId, asientoId } of [...propios].reverse()) {
    try {
      const r = await borrarAsientoPorId({ tabla: "ventas", id: ventaId }, asientoId, deps);
      if (r.ok) {
        revertidos.push(asientoId);
        continue;
      }
      const sigue = (await leerPorIds(TABLES.asientos.id, [asientoId], [TABLES.asientos.fields.estado])).length > 0;
      if (!sigue) {
        console.error("[importar] ventas: el motor no respondió OK, pero el asiento propio ya no existe", { venta: ventaId, asiento: asientoId, codigo: r.codigo });
        revertidos.push(asientoId);
        continue;
      }
      console.error("[importar] ventas: no se pudo revertir el asiento propio", { venta: ventaId, asiento: asientoId, codigo: r.codigo });
      fallidas.push(ventaId);
    } catch {
      fallidas.push(ventaId);
    }
  }
  return { fallidas: fallidas.reverse(), revertidos };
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
  const out = { borradas: [] as string[], conAsientoAjeno: [] as string[], conAsientoPropio: [] as string[], inciertas: [] as string[] };
  for (const id of ventaIds) {
    const ref = { tabla: "ventas" as const, id };
    try {
      const destino = await enExclusivaDeOrigen(ref, async () => {
        const asientos = await leerAsientosDeOrigen(ref);
        if (asientos === null) return "borradas" as const; // ya no existe
        const ajenos = asientos.filter((a) => !asientosPropios.has(a.id));
        if (ajenos.length > 0) {
          console.error("[importar] ventas: no se borra una Venta nueva: apareció un asiento ajeno", { venta: id, asientos: ajenos.map((a) => ({ id: a.id, estado: a.estado })) });
          return "conAsientoAjeno" as const;
        }
        if (asientos.length > 0) return "conAsientoPropio" as const;
        return (await borrar(id)) ? ("borradas" as const) : ("inciertas" as const);
      });
      out[destino].push(id);
    } catch {
      out.inciertas.push(id);
    }
  }
  return out;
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
