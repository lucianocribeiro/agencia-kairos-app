/**
 * Cobranzas (CC-F6-06c1). Puro y client-safe: los límites, la forma de las respuestas y la lectura de las
 * retenciones desde el asiento. La validación contra la base y la escritura están en server/cobranzas.ts.
 *
 * Importes del PEDIDO: texto en formato argentino («1.234,56»), como el resto de Tesorería. Importes de las
 * RESPUESTAS: centavos enteros.
 */
import { toCents } from "@/lib/ventas-compras/money";

import type { CuentaContable, MonedaLinea } from "./asientos";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import type { Retencion } from "./tesoreria";
import type { LineaGuardada } from "./verificar-ventas";

/** Tope de Ventas por cobranza: mantiene el alta (y su compensación) holgada dentro de `maxDuration`. */
export const MAX_VENTAS_POR_COBRANZA = 50;
export const MAX_RETENCIONES_POR_COBRANZA = 20;
export const MAX_DESCRIPCION = 2000;

export interface VentaCobrable {
  id: string;
  /** «Factura A 00001-00000012». */
  comprobante: string;
  fecha: string | null;
  moneda: MonedaLinea;
  /** TC del comprobante (pesos: 1). */
  tc: number;
  /** Centavos de `moneda`. */
  total: number;
  aplicado: number;
  saldo: number;
}

export interface VentaNoDisponible {
  id: string;
  comprobante: string;
  fecha: string | null;
  motivo: string;
}

export interface CobranzaIncompleta {
  movimientoId: string;
  motivo: string;
}

export interface PendientesDeCobranza {
  tipo: "cobranza";
  cliente: { id: string; nombre: string };
  ventas: VentaCobrable[];
  noDisponibles: VentaNoDisponible[];
  /** Cobranzas del Cliente que quedaron a medias: mientras haya una, no se le puede cobrar de nuevo. */
  cobranzasIncompletas: CobranzaIncompleta[];
}

export interface CobranzaRegistrada {
  movimientoId: string;
  asientoId: string;
  /** La moneda de las Ventas cobradas. */
  moneda: MonedaLinea;
  /** Por Venta, en centavos de `moneda`. */
  ventas: { ventaId: string; aplicado: number; saldo: number; estado: "Pendiente" | "Cancelada" }[];
  /** Centavos de ARS. */
  diferencia: { importe: number; lado: "ganancia" | "perdida" } | null;
}

/**
 * Las retenciones sufridas de un asiento de cobranza, en el orden de sus líneas: las del Debe en una cuenta
 * del conjunto. El asiento es su ÚNICO registro (no hay campo en Tesorería).
 */
export function retencionesDeLineas(lineas: readonly LineaGuardada[], cuentas: readonly Pick<CuentaContable, "id" | "codigo">[]): Retencion[] {
  const permitidas: readonly string[] = CUENTAS_SISTEMA.retencionesSufridasCobranzas;
  const ids = new Set(cuentas.filter((c) => permitidas.includes(c.codigo)).map((c) => c.id));
  return [...lineas]
    .sort((a, b) => (a.orden ?? 0) - (b.orden ?? 0))
    .flatMap((l) => (l.cuenta && ids.has(l.cuenta) && typeof l.debe === "number" && l.debe > 0 ? [{ cuenta: l.cuenta, importe: toCents(l.debe) }] : []));
}

/** «11 - Factura C», 2, 15 → «Factura C 00002-00000015». */
export function etiquetaDeVenta(tipo: unknown, puntoVenta: unknown, numero: unknown): string {
  const nombre = typeof tipo === "string" ? tipo.replace(/^\d+\s*-\s*/, "").trim() : "";
  const pad = (v: unknown, n: number) => (typeof v === "number" && Number.isInteger(v) ? String(v).padStart(n, "0") : "");
  return [nombre || "Comprobante", [pad(puntoVenta, 5), pad(numero, 8)].filter(Boolean).join("-")].filter(Boolean).join(" ");
}

/** El orden canónico de las aplicaciones de un movimiento (el de sus líneas de Deudores): por ID de Venta. */
export const porVenta = <T>(items: readonly T[], id: (x: T) => string): T[] => [...items].sort((a, b) => (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0));
