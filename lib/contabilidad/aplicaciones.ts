/**
 * Aplicaciones y saldo pendiente (CC-F6-06a). Puro y client-safe: sin I/O, nadie lo escribe todavía.
 *
 * Una fila de Aplicaciones vincula un movimiento de Tesorería con UNA Venta o UNA Compra (nunca las dos,
 * nunca ninguna) y guarda «Importe aplicado» en la moneda del comprobante. Acá todos los importes son
 * centavos enteros de esa moneda (en Airtable, number con 2 decimales).
 *
 * Saldo pendiente = Total del comprobante en SU moneda (una nota de crédito, con su signo negativo) menos
 * lo aplicado. Nunca cruza el cero: lo aplicado no puede superar el Total. Un comprobante en USD queda
 * cancelado cuando los dólares aplicados llegan a su Total en USD, sin importar la moneda del dinero.
 * Una cobranza o un pago cancela comprobantes de UNA sola moneda, y solo con saldo mayor que 0 (una nota
 * de crédito no se cobra ni se paga).
 */
import { VINCULO_MESSAGES, type MonedaLinea } from "./asientos";

export type TipoComprobante = "venta" | "compra";

export interface ComprobanteSaldo {
  tipo: TipoComprobante;
  /** ID del registro de Ventas o Compras. */
  id: string;
  moneda: MonedaLinea;
  /** Total en centavos de `moneda`, con el signo del comprobante (nota de crédito: negativo). */
  total: number;
}

export interface FilaAplicacion {
  venta: string | null;
  compra: string | null;
  /** Centavos de la moneda del comprobante, mayor a 0. */
  importe: number;
}

export interface ComprobanteAplicable extends ComprobanteSaldo {
  /** Lo ya aplicado antes de este movimiento (filas de cualquier comprobante: solo cuentan las suyas). */
  aplicaciones: readonly FilaAplicacion[];
}

export const APLICACION_MESSAGES = {
  fila: VINCULO_MESSAGES.aplicacionComprobante,
  importe: "El importe aplicado tiene que ser mayor a 0.",
  total: "El total del comprobante no es válido.",
  excedidas: "Lo aplicado supera el total del comprobante: revisá sus aplicaciones.",
  sinImportes: "Marcá al menos un comprobante y el importe que se le aplica.",
  noEncontrado: "Un importe aplicado apunta a un comprobante que no está en la lista.",
  repetido: "Un comprobante está más de una vez.",
  notaDeCredito: "Una nota de crédito no se puede cobrar ni pagar.",
  sinSaldo: "El comprobante no tiene saldo pendiente.",
  superaSaldo: "El importe aplicado supera el saldo pendiente del comprobante.",
  monedas: "Una cobranza o un pago cancela comprobantes de una sola moneda (todos en pesos o todos en dólares).",
  tipos: "No se mezclan ventas y compras en el mismo movimiento.",
} as const;

const centavosPositivos = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;

/** null si la fila apunta a exactamente una Venta o una Compra y su importe es un entero de centavos mayor a 0. */
export function validarFilaAplicacion(f: FilaAplicacion): string | null {
  if (Boolean(f.venta) === Boolean(f.compra)) return APLICACION_MESSAGES.fila;
  if (!centavosPositivos(f.importe)) return APLICACION_MESSAGES.importe;
  return null;
}

export type ResultadoSaldo =
  /** `aplicado` ≥ 0; `saldo` con el signo del comprobante (0 si está cancelado). */
  { ok: true; aplicado: number; saldo: number } | { ok: false; error: string };

/**
 * El saldo pendiente de un comprobante. Fail closed: una fila mal formada (de este u otro comprobante)
 * o un aplicado que supera el Total son un error, nunca un saldo inventado.
 */
export function saldoPendiente(comprobante: ComprobanteSaldo, aplicaciones: readonly FilaAplicacion[]): ResultadoSaldo {
  const { total, id, tipo } = comprobante;
  if (!Number.isSafeInteger(total)) return { ok: false, error: APLICACION_MESSAGES.total };
  let aplicado = 0;
  for (const f of aplicaciones) {
    const mal = validarFilaAplicacion(f);
    if (mal) return { ok: false, error: mal };
    if (f[tipo] === id) aplicado += f.importe;
  }
  const queda = Math.abs(total) - aplicado;
  if (!Number.isSafeInteger(aplicado) || queda < 0) return { ok: false, error: APLICACION_MESSAGES.excedidas };
  return { ok: true, aplicado, saldo: queda === 0 ? 0 : total < 0 ? -queda : queda };
}

export type ResultadoAplicaciones =
  | {
      ok: true;
      moneda: MonedaLinea;
      tipo: TipoComprobante;
      /** Σ de lo que se aplica, en `moneda`. */
      total: number;
      /** Las filas de Aplicaciones a crear (en el orden de `importes`), con el saldo que queda en cada comprobante. */
      filas: (FilaAplicacion & { id: string; saldoRestante: number })[];
    }
  | { ok: false; error: string; comprobante?: string };

/** Valida lo que un movimiento quiere aplicar: cada importe contra el saldo pendiente de su comprobante. */
export function validarAplicaciones(comprobantes: readonly ComprobanteAplicable[], importes: readonly { id: string; importe: number }[]): ResultadoAplicaciones {
  const M = APLICACION_MESSAGES;
  const fail = (error: string, comprobante?: string): ResultadoAplicaciones => ({ ok: false, error, ...(comprobante ? { comprobante } : {}) });
  if (importes.length === 0) return fail(M.sinImportes);
  const porId = new Map<string, ComprobanteAplicable>();
  for (const c of comprobantes) {
    if (porId.has(c.id)) return fail(M.repetido, c.id);
    porId.set(c.id, c);
  }
  const vistos = new Set<string>();
  const filas: Extract<ResultadoAplicaciones, { ok: true }>["filas"] = [];
  let primero: ComprobanteAplicable | null = null;
  let total = 0;
  for (const { id, importe } of importes) {
    const c = porId.get(id);
    if (!c) return fail(M.noEncontrado, id);
    if (vistos.has(id)) return fail(M.repetido, id);
    vistos.add(id);
    primero ??= c;
    if (c.tipo !== primero.tipo) return fail(M.tipos, id);
    if (c.moneda !== primero.moneda) return fail(M.monedas, id);
    if (!centavosPositivos(importe)) return fail(M.importe, id);
    if (c.total < 0) return fail(M.notaDeCredito, id);
    const s = saldoPendiente(c, c.aplicaciones);
    if (!s.ok) return fail(s.error, id);
    if (s.saldo <= 0) return fail(M.sinSaldo, id);
    if (importe > s.saldo) return fail(M.superaSaldo, id);
    total += importe;
    filas.push({ id, venta: c.tipo === "venta" ? id : null, compra: c.tipo === "compra" ? id : null, importe, saldoRestante: s.saldo - importe });
  }
  if (!Number.isSafeInteger(total)) return fail(M.total);
  return { ok: true, moneda: primero!.moneda, tipo: primero!.tipo, total, filas };
}
