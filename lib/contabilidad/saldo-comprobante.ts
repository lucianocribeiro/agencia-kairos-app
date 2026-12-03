/**
 * Saldo pendiente y estado de una Venta o Compra guardada (CC-F6-06b). Puro y client-safe: lo usan las
 * listas, el servicio de Aplicaciones y `setup:tesoreria-contabilidad --verify`. Nada de esto se guarda.
 *
 * - El saldo va en la moneda del comprobante: Imp. Total (con el signo del Tipo) menos lo aplicado.
 * - Nota de crédito: sin saldo (no se cobra ni se paga, CC-F6-06a).
 * - Compra con Forma de pago de Caja y Bancos: nace cancelada (saldo 0, sin ninguna fila de Aplicaciones).
 * - Comprobante viejo (sin cuenta o sin Forma de pago): Total menos lo aplicado; no se supone nada más.
 * - Lo que no se puede determinar (tipo, moneda, total, forma de pago desconocida, aplicado de más) queda
 *   SIN saldo y con el motivo: nunca un número inventado.
 */
import { toCents } from "@/lib/ventas-compras/money";

import { APLICACION_MESSAGES, saldoPendiente, type FilaAplicacion, type TipoComprobante } from "./aplicaciones";
import type { MonedaLinea } from "./asientos";
import { esDeContado } from "./compras";
import { monedaDeComprobante } from "./moneda-comprobante";

export type EstadoSaldo = "Pendiente" | "Cancelada";
export const ESTADOS_SALDO_FILTRO = [
  { value: "pendiente", label: "Pendiente", estado: "Pendiente" },
  { value: "cancelada", label: "Cancelada", estado: "Cancelada" },
] as const;

export const SALDO_NOTAS = {
  notaDeCredito: "Nota de crédito",
  notaDeCreditoConAplicaciones: "Nota de crédito con aplicaciones: revisar",
  tipo: "Tipo no reconocido",
  moneda: "Moneda sin determinar",
  total: "Sin Total válido",
  contado: "Contado",
  contadoConAplicaciones: "Contado con aplicaciones: revisar",
  formaDePago: "Forma de pago desconocida",
  deMas: "Aplicado de más: revisar",
  mal: "Aplicaciones mal formadas: revisar",
  sinAsiento: "Sin asiento",
  sinFormaDePago: "Sin forma de pago",
} as const;

export interface ComprobanteParaSaldo {
  tipo: TipoComprobante;
  id: string;
  /** Columnas guardadas. */
  moneda: unknown;
  tipoCambio: unknown;
  impTotal: unknown;
  /** Signo del Tipo de comprobante (1, −1; 0 si no se reconoce). */
  signo: number;
  /** ¿Tiene «Categoría cuenta»? (si no, es un comprobante viejo, sin asiento). */
  conCuenta: boolean;
  /** Solo Compras: null = sin Forma de pago; `codigo` null = la cuenta no está en el Plan. */
  formaDePago?: { codigo: string | null } | null;
}

export interface SaldoDeComprobante {
  /** La moneda del comprobante; null si no se puede determinar. */
  moneda: MonedaLinea | null;
  /** Centavos de `moneda`; null = sin saldo (ver `nota`). */
  saldo: number | null;
  estado: EstadoSaldo | null;
  nota: string | null;
  /** Cantidad de filas de Aplicaciones del comprobante. */
  cantidadAplicaciones: number;
  /** Total del comprobante en centavos de `moneda`, con signo; null si no se puede determinar. */
  total: number | null;
  contado: boolean;
}

/** La moneda en la que se lleva el saldo: en pesos el TC tiene que faltar o ser 1 (si no, es ambiguo). */
function monedaDelSaldo(moneda: unknown, tipoCambio: unknown): MonedaLinea | null {
  const m = monedaDeComprobante(moneda);
  if (m !== "ARS") return m;
  return typeof tipoCambio !== "number" || !Number.isFinite(tipoCambio) || tipoCambio === 1 ? "ARS" : null;
}

/** El saldo de un comprobante con SUS filas de Aplicaciones. Nunca lanza ni devuelve un saldo negativo. */
export function saldoDeComprobante(c: ComprobanteParaSaldo, filas: readonly FilaAplicacion[]): SaldoDeComprobante {
  const N = SALDO_NOTAS;
  const moneda = monedaDelSaldo(c.moneda, c.tipoCambio);
  const total = typeof c.impTotal === "number" && Number.isFinite(c.impTotal) && c.impTotal >= 0 && (c.signo === 1 || c.signo === -1) ? toCents(c.impTotal) * c.signo || 0 : null;
  const base = { moneda, total, cantidadAplicaciones: filas.length, contado: false };
  const sin = (nota: string): SaldoDeComprobante => ({ ...base, saldo: null, estado: null, nota });
  if (c.signo === -1) return sin(filas.length > 0 ? N.notaDeCreditoConAplicaciones : N.notaDeCredito);
  if (c.signo !== 1) return sin(N.tipo);
  if (c.tipo === "compra" && c.formaDePago) {
    if (c.formaDePago.codigo === null) return sin(N.formaDePago);
    if (esDeContado({ codigo: c.formaDePago.codigo })) return { ...base, contado: true, saldo: 0, estado: "Cancelada", nota: filas.length > 0 ? N.contadoConAplicaciones : N.contado };
  }
  if (moneda === null) return sin(N.moneda);
  if (total === null) return sin(N.total);
  const r = saldoPendiente({ tipo: c.tipo, id: c.id, moneda, total }, filas);
  if (!r.ok) return sin(r.error === APLICACION_MESSAGES.excedidas ? N.deMas : N.mal);
  const viejo = !c.conCuenta ? N.sinAsiento : c.tipo === "compra" && !c.formaDePago ? N.sinFormaDePago : null;
  return { ...base, saldo: r.saldo, estado: r.saldo === 0 ? "Cancelada" : "Pendiente", nota: viejo };
}
