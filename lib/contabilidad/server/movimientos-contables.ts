import "server-only";

import type { Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import { toCents } from "@/lib/ventas-compras/money";

import { CAMPOS_CUENTA, leerPorIds } from "./asientos";
import { idsDe } from "./edicion-asientos";

/**
 * Los movimientos de Tesorería CONTABLES (CC-F6-06c1, C5): los que tienen «Tipo contable», con asiento y
 * sin «Cuenta» vieja. Las pantallas de Tesorería de siempre no nombran campos contables: los leen por acá.
 * No entran en saldos ni en reportes viejos (hasta F6-08), y desde la Tesorería vieja no se editan ni borran.
 */

const T = TABLES.tesoreria;
const P = TABLES.planDeCuentas;

/** Se piden junto con los campos de siempre. */
export const CAMPOS_MOVIMIENTO_CONTABLE: readonly string[] = [T.fields.tipoContable, T.fields.cuentaContable, T.fields.tcAsignado];

export const MOVIMIENTO_CONTABLE_MESSAGES = {
  noSeEdita: "Este movimiento tiene asiento contable: todavía no se puede editar ni borrar.",
} as const;

export const esMovimientoContable = (fields: Fields): boolean => typeof fields[T.fields.tipoContable] === "string" && fields[T.fields.tipoContable] !== "";

export interface MovimientoContable {
  id: string;
  numero: number | null;
  fecha: string | null;
  movimiento: string | null;
  tipoContable: string;
  /** «1.1.1.01 · Banco …». */
  cuenta: string | null;
  moneda: "ARS" | "USD" | null;
  /** Centavos de `moneda`. */
  importe: number | null;
  tcAsignado: number | null;
  cliente: string | null;
  descripcion: string;
}

/** Los registros contables de una lista ya leída (con `CAMPOS_MOVIMIENTO_CONTABLE`); lee solo sus cuentas del Plan. */
export async function movimientosContables(records: readonly { id: string; fields: Fields }[], clientes: ReadonlyMap<string, string>): Promise<MovimientoContable[]> {
  const F = T.fields;
  const propios = records.filter((r) => esMovimientoContable(r.fields));
  if (propios.length === 0) return [];
  const cuentaIds = propios.flatMap((r) => idsDe(r.fields[F.cuentaContable]));
  const cuentas = new Map(cuentaIds.length === 0 ? [] : (await leerPorIds(P.id, cuentaIds, [...CAMPOS_CUENTA, P.fields.nombre])).map((r) => [r.id, r.fields]));
  const texto = (v: unknown) => (typeof v === "string" ? v : null);
  const numero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return propios.map((r) => {
    const f = r.fields;
    const cuenta = cuentas.get(idsDe(f[F.cuentaContable])[0] ?? "");
    const moneda = cuenta?.[P.fields.moneda];
    const importe = numero(f[F.importe]);
    const cliente = idsDe(f[F.cliente])[0];
    return {
      id: r.id,
      numero: numero(f[F.numero]),
      fecha: texto(f[F.fecha]),
      movimiento: texto(f[F.movimiento]),
      tipoContable: String(f[F.tipoContable]),
      cuenta: cuenta ? [texto(cuenta[P.fields.codigo]), texto(cuenta[P.fields.nombre])].filter(Boolean).join(" · ") : null,
      moneda: moneda === "ARS" || moneda === "USD" ? moneda : null,
      importe: importe === null ? null : toCents(importe),
      tcAsignado: numero(f[F.tcAsignado]),
      cliente: cliente ? (clientes.get(cliente) ?? "(no existe)") : null,
      descripcion: texto(f[F.descripcion]) ?? "",
    };
  });
}
