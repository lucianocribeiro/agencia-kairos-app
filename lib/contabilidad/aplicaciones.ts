/**
 * Aplicaciones y saldo pendiente (CC-F6-06a / CC-F6-06b). Puro y client-safe: sin I/O (la lectura y la
 * escritura están en server/aplicaciones.ts).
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
import { toCents } from "@/lib/ventas-compras/money";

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

// ── Filas guardadas en Airtable (CC-F6-06b) ─────────────────────────────────

/** Una fila de Aplicaciones tal como está guardada, ya verificada. */
export interface AplicacionGuardada extends FilaAplicacion {
  id: string;
  /** ID del movimiento de Tesorería. */
  movimiento: string;
}

/** IDs de un link: Airtable omite el vacío (lista vacía); cualquier otra cosa que no sea una lista de textos → null. */
function idsDeLink(v: unknown): string[] | null {
  if (v === undefined) return [];
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "") ? (v as string[]) : null;
}

/** ¿Es un «Importe aplicado» válido? Un número finito, mayor a 0 y en centavos enteros (como mucho 2 decimales). */
export const esImporteGuardado = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && Number(v.toFixed(2)) === v && Number.isSafeInteger(toCents(v));

/**
 * Lectura estricta de una fila (fail closed): exactamente un movimiento de Tesorería, exactamente una Venta
 * o una Compra (nunca las dos ni ninguna) y un importe válido. `campos` = los valores crudos de Airtable.
 * La usan el servicio y `setup:tesoreria-contabilidad --verify`. null = mal formada.
 */
export function leerFilaGuardada(id: string, campos: { importe: unknown; movimiento: unknown; venta: unknown; compra: unknown }): AplicacionGuardada | null {
  const movimiento = idsDeLink(campos.movimiento);
  const venta = idsDeLink(campos.venta);
  const compra = idsDeLink(campos.compra);
  if (!movimiento || !venta || !compra) return null;
  if (movimiento.length !== 1 || venta.length + compra.length !== 1 || !esImporteGuardado(campos.importe)) return null;
  return { id, movimiento: movimiento[0], venta: venta[0] ?? null, compra: compra[0] ?? null, importe: toCents(campos.importe) };
}

/** Las filas de cada comprobante de un tipo (una sola pasada). */
export function agruparPorComprobante<F extends FilaAplicacion>(tipo: TipoComprobante, filas: readonly F[]): Map<string, F[]> {
  const out = new Map<string, F[]>();
  for (const f of filas) {
    const id = f[tipo];
    if (!id) continue;
    const lista = out.get(id);
    if (lista) lista.push(f);
    else out.set(id, [f]);
  }
  return out;
}

// ── Guarda de la edición de un comprobante con aplicaciones (CC-F6-06b) ──────

/** Lo que una aplicación necesita que no cambie en su comprobante. */
export interface DatosProtegidos {
  /** Los importes de ARCA, por clave de columna (impTotal, totalIva, otrosTributos y el resto). */
  importes: Readonly<Record<string, unknown>>;
  moneda: unknown;
  tipoCambio: unknown;
  /** ID del Tipo de comprobante (define el Signo). */
  tipoComprobante: string | null;
  /** Ventas: link Cliente. Compras: link Proveedor. */
  contraparte: string | null;
  /** Solo Compras. */
  formaDePago: string | null;
}

const IMPORTE_LABEL: Readonly<Record<string, string>> = { impTotal: "el Total", totalIva: "el IVA", otrosTributos: "los Otros Tributos" };

const importeCanonico = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? toCents(v) : 0);
const idCanonico = (v: string | null | undefined) => v || null;
/** «$», «PES», vacío → pesos; las grafías de dólar → dólares; otra, su texto. */
function monedaCanonica(v: unknown): string {
  const m = String(v ?? "").trim().toUpperCase();
  if (m === "" || m === "$" || m === "PES") return "ARS";
  return ["DOL", "USD", "U$S", "US$"].includes(m) ? "USD" : m;
}
/** TC ausente en pesos = 1. */
const tcCanonico = (v: unknown, moneda: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : monedaCanonica(moneda) === "ARS" ? 1 : null);

/**
 * Qué datos protegidos cambian entre lo guardado y lo que se va a escribir, comparados por su valor
 * canónico (importes en centavos con vacío = 0, moneda por su significado, TC de pesos vacío = 1, link vacío = null).
 */
export function cambiosProtegidos(tipo: TipoComprobante, antes: DatosProtegidos, despues: DatosProtegidos): string[] {
  const out: string[] = [];
  for (const k of new Set([...Object.keys(antes.importes), ...Object.keys(despues.importes)])) {
    if (importeCanonico(antes.importes[k]) !== importeCanonico(despues.importes[k])) out.push(IMPORTE_LABEL[k] ?? "los importes");
  }
  if (monedaCanonica(antes.moneda) !== monedaCanonica(despues.moneda)) out.push("la Moneda");
  if (tcCanonico(antes.tipoCambio, antes.moneda) !== tcCanonico(despues.tipoCambio, despues.moneda)) out.push("el Tipo de cambio");
  if (idCanonico(antes.tipoComprobante) !== idCanonico(despues.tipoComprobante)) out.push("el Tipo de comprobante (Signo)");
  if (idCanonico(antes.contraparte) !== idCanonico(despues.contraparte)) out.push(tipo === "venta" ? "el Cliente" : "el Proveedor");
  if (tipo === "compra" && idCanonico(antes.formaDePago) !== idCanonico(despues.formaDePago)) out.push("la Forma de pago");
  return [...new Set(out)];
}
