/**
 * Motor contable (CC-F6-02b): tipos y reglas puras de un asiento. Client-safe.
 *
 * Importes en centavos enteros: `debe` y `haber` en centavos de ARS, `importeOriginal` en centavos
 * de la moneda original. La conversión es ROUND(importeOriginal × TC; 2) con lib/ventas-compras/money.ts.
 * Las notas de crédito (Signo = −1) las arman los llamadores con Debe y Haber invertidos: acá no
 * se conocen.
 */
import { toCents } from "@/lib/ventas-compras/money";

import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { rubroDe } from "./plan-de-cuentas";
import { esTcValido } from "./tipo-cambio";

export const ORIGENES_ASIENTO = ["Venta", "Compra", "Tesorería", "Migración", "Apertura", "Cierre"] as const;
export type OrigenAsiento = (typeof ORIGENES_ASIENTO)[number];
/** Clasificación del movimiento de Tesorería para el motor (cobranza, pago a un proveedor u otros). */
export const TIPOS_TESORERIA = ["Cobranza", "PagoAProveedores", "Otros"] as const;
export type TipoTesoreria = (typeof TIPOS_TESORERIA)[number];
export type MonedaLinea = "ARS" | "USD";
export type ClaseAsiento = "Normal" | "No documentado";

/** El origen de un asiento: el tipo de Tesorería solo cuando el origen es Tesorería. */
export type Origen = { origen: Exclude<OrigenAsiento, "Tesorería"> } | { origen: "Tesorería"; tipoTesoreria: TipoTesoreria };

export interface Linea {
  /** ID del registro del Plan de cuentas. */
  cuenta: string;
  /** Centavos de ARS. */
  debe: number;
  /** Centavos de ARS. */
  haber: number;
  monedaOriginal: MonedaLinea;
  /** Centavos de la moneda original (ARS: igual a Debe o Haber). */
  importeOriginal: number;
  /** ARS: 1. USD: > 0, hasta 4 decimales. */
  tc: number;
  unidadNegocio: string | null;
  proyecto: string | null;
  cliente: string | null;
  proveedor: string | null;
  /** Posición de la línea dentro del asiento (1, 2, …). */
  orden: number;
}

/** Lo que el motor necesita de una cuenta del Plan de cuentas. */
export interface CuentaContable {
  id: string;
  codigo: string;
  imputable: boolean;
  estado: "Activa" | "Inactiva";
  moneda: "ARS" | "USD" | "Ambas";
  requiereUN: boolean;
  requiereProyecto: boolean;
}

export type ReglaAsiento = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type ResultadoValidacion =
  | { ok: true }
  | {
      ok: false;
      regla: ReglaAsiento;
      error: string;
      /** Posición (desde 1) de la línea que falla, si la regla es de una línea. */
      linea?: number;
    };

const enLinea = (n: number, texto: string) => `Línea ${n}: ${texto}`;

/** Mensajes en es-AR, por regla (el orden de las reglas es el de validarAsiento). */
export const ASIENTO_MESSAGES = {
  // 1
  pocasLineas: "El asiento necesita al menos 2 líneas.",
  importeLinea: (n: number) => enLinea(n, "cargá un importe mayor a 0 en el Debe o en el Haber (en uno solo)."),
  // 2
  desbalanceado: (debe: number, haber: number) =>
    `El asiento no balancea: el Debe suma ${formatearPesos(debe)} y el Haber ${formatearPesos(haber)}.`,
  // 3
  cuentaInexistente: (n: number) => enLinea(n, "la cuenta no existe en el Plan de cuentas."),
  cuentaNoImputable: (n: number, codigo: string) => enLinea(n, `la cuenta ${codigo} no es imputable: elegí una subcuenta.`),
  cuentaInactiva: (n: number, codigo: string) => enLinea(n, `la cuenta ${codigo} está inactiva.`),
  monedaCuenta: (n: number, codigo: string, moneda: string) => enLinea(n, `la cuenta ${codigo} solo acepta líneas en ${moneda}.`),
  // 4
  rubro6Mezclado: "Un asiento con cuentas del rubro 6 (no documentado) solo puede tener cuentas del rubro 6.",
  // 5
  rubro6Origen: "Las cuentas del rubro 6 (no documentado) solo se usan en movimientos de Tesorería «Otros».",
  // 6
  requiereUN: (n: number, codigo: string) => enLinea(n, `la cuenta ${codigo} exige Unidad de negocio.`),
  requiereProyecto: (n: number, codigo: string) => enLinea(n, `la cuenta ${codigo} exige Proyecto.`),
  // 7
  tcInvalido: (n: number) => enLinea(n, "una línea en USD necesita un tipo de cambio mayor a 0 y con hasta 4 decimales."),
  importeOriginalInvalido: (n: number) => enLinea(n, "el importe en moneda original tiene que ser mayor a 0."),
  desborde: (n: number) => enLinea(n, "el importe en pesos (importe original por tipo de cambio) es demasiado grande para registrarse."),
  conversion: (n: number) => enLinea(n, "el importe en pesos no coincide con el importe en moneda original por el tipo de cambio."),
  arsTc: (n: number) => enLinea(n, "una línea en pesos tiene tipo de cambio 1 y el importe original igual al Debe o al Haber."),
  // 8
  requiereCliente: (n: number) => enLinea(n, "las líneas de Deudores por ventas exigen Cliente."),
  requiereProveedor: (n: number) => enLinea(n, "las líneas de Proveedores exigen Proveedor."),
} as const;

/** 123456 → "$ 1.234,56" (solo para mensajes). */
export function formatearPesos(centavos: number): string {
  const signo = centavos < 0 ? "-" : "";
  const abs = Math.abs(centavos);
  const enteros = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${signo}$ ${enteros},${String(abs % 100).padStart(2, "0")}`;
}

const esCentavos = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** ROUND(importeOriginal × TC; 2) en centavos de ARS (importeOriginal en centavos). */
export function convertirAPesos(importeOriginal: number, tc: number): number {
  return toCents((importeOriginal / 100) * tc);
}

/**
 * Como convertirAPesos, pero null si el resultado no es un entero seguro de centavos (producto
 * infinito o más allá de Number.MAX_SAFE_INTEGER): ese importe no se puede registrar sin perder
 * precisión. Lo usan la regla 7 y aplicarDinero.
 */
export function convertirAPesosSeguro(importeOriginal: number, tc: number): number | null {
  const x = (importeOriginal / 100) * tc;
  if (!Number.isFinite(x)) return null;
  const cents = toCents(x);
  return Number.isSafeInteger(cents) ? cents : null;
}

/**
 * Valida un asiento. Devuelve OK o el PRIMER error, en este orden fijo:
 * 1. al menos 2 líneas; cada una con Debe o Haber > 0, nunca los dos;
 * 2. Σ Debe = Σ Haber (centavos de ARS);
 * 3. cuentas imputables y activas, y la moneda de la línea respeta la Moneda de la cuenta;
 * 4. rubro 6 cerrado: si una línea es del rubro 6, todas;
 * 5. rubro 6 solo con origen Tesorería «Otros» (nunca Venta, Compra, Migración, Apertura ni Cierre);
 * 6. Requiere UN / Requiere Proyecto;
 * 7. moneda: USD con TC > 0 y hasta 4 decimales (`esTcValido`), un importe en pesos que sea un entero
 *    seguro de centavos, y Debe/Haber = ROUND(original × TC; 2);
 *    ARS con TC 1 y original = Debe/Haber;
 * 8. Deudores por ventas exige Cliente y Proveedores exige Proveedor.
 */
export function validarAsiento(lineas: readonly Linea[], origen: Origen, cuentas: readonly CuentaContable[]): ResultadoValidacion {
  const fallo = (regla: ReglaAsiento, error: string, linea?: number): ResultadoValidacion => ({ ok: false, regla, error, ...(linea ? { linea } : {}) });

  // 1
  if (lineas.length < 2) return fallo(1, ASIENTO_MESSAGES.pocasLineas);
  for (const [i, l] of lineas.entries()) {
    const n = i + 1;
    if (!esCentavos(l.debe) || !esCentavos(l.haber) || (l.debe > 0) === (l.haber > 0)) return fallo(1, ASIENTO_MESSAGES.importeLinea(n), n);
  }

  // 2
  const debe = lineas.reduce((s, l) => s + l.debe, 0);
  const haber = lineas.reduce((s, l) => s + l.haber, 0);
  if (debe !== haber) return fallo(2, ASIENTO_MESSAGES.desbalanceado(debe, haber));

  // 3 a 6
  const reglasCuentas = validarCuentas(lineas, origen, cuentas);
  if (!reglasCuentas.ok) return reglasCuentas;
  const porId = new Map(cuentas.map((c) => [c.id, c]));
  const cuentaDe = lineas.map((l) => porId.get(l.cuenta)!);

  // 7
  for (const [i, l] of lineas.entries()) {
    const n = i + 1;
    const pesos = l.debe > 0 ? l.debe : l.haber;
    if (l.monedaOriginal === "ARS") {
      if (l.tc !== 1 || l.importeOriginal !== pesos) return fallo(7, ASIENTO_MESSAGES.arsTc(n), n);
      continue;
    }
    if (!esTcValido(l.tc)) return fallo(7, ASIENTO_MESSAGES.tcInvalido(n), n);
    if (!esCentavos(l.importeOriginal) || l.importeOriginal === 0) return fallo(7, ASIENTO_MESSAGES.importeOriginalInvalido(n), n);
    const convertido = convertirAPesosSeguro(l.importeOriginal, l.tc);
    if (convertido === null) return fallo(7, ASIENTO_MESSAGES.desborde(n), n);
    if (convertido !== pesos) return fallo(7, ASIENTO_MESSAGES.conversion(n), n);
  }

  // 8
  for (const [i, l] of lineas.entries()) {
    const n = i + 1;
    if (cuentaDe[i].codigo === CUENTAS_SISTEMA.deudoresPorVentas && !l.cliente) return fallo(8, ASIENTO_MESSAGES.requiereCliente(n), n);
    if (cuentaDe[i].codigo === CUENTAS_SISTEMA.proveedores && !l.proveedor) return fallo(8, ASIENTO_MESSAGES.requiereProveedor(n), n);
  }

  return { ok: true };
}

/**
 * Las reglas de las cuentas (3 a 6 de validarAsiento, en el mismo orden y con los mismos mensajes).
 * El servidor las vuelve a correr con las cuentas releídas justo antes de activar el asiento.
 */
export function validarCuentas(lineas: readonly Linea[], origen: Origen, cuentas: readonly CuentaContable[]): ResultadoValidacion {
  const fallo = (regla: ReglaAsiento, error: string, linea?: number): ResultadoValidacion => ({ ok: false, regla, error, ...(linea ? { linea } : {}) });

  // 3
  const porId = new Map(cuentas.map((c) => [c.id, c]));
  const cuentaDe: CuentaContable[] = [];
  for (const [i, l] of lineas.entries()) {
    const n = i + 1;
    const c = porId.get(l.cuenta);
    if (!c) return fallo(3, ASIENTO_MESSAGES.cuentaInexistente(n), n);
    if (!c.imputable) return fallo(3, ASIENTO_MESSAGES.cuentaNoImputable(n, c.codigo), n);
    if (c.estado !== "Activa") return fallo(3, ASIENTO_MESSAGES.cuentaInactiva(n, c.codigo), n);
    if (c.moneda !== "Ambas" && c.moneda !== l.monedaOriginal) return fallo(3, ASIENTO_MESSAGES.monedaCuenta(n, c.codigo, c.moneda), n);
    cuentaDe.push(c);
  }

  // 4
  const rubro6 = cuentaDe.map((c) => rubroDe(c.codigo) === 6);
  if (rubro6.some(Boolean) && !rubro6.every(Boolean)) return fallo(4, ASIENTO_MESSAGES.rubro6Mezclado);

  // 5
  const otros = origen.origen === "Tesorería" && origen.tipoTesoreria === "Otros";
  if (rubro6.some(Boolean) && !otros) return fallo(5, ASIENTO_MESSAGES.rubro6Origen);

  // 6
  for (const [i, l] of lineas.entries()) {
    const n = i + 1;
    const c = cuentaDe[i];
    if (c.requiereUN && !l.unidadNegocio) return fallo(6, ASIENTO_MESSAGES.requiereUN(n, c.codigo), n);
    if (c.requiereProyecto && !l.proyecto) return fallo(6, ASIENTO_MESSAGES.requiereProyecto(n, c.codigo), n);
  }
  return { ok: true };
}

/** Clase del asiento según sus líneas: «No documentado» si son del rubro 6; si no, «Normal». */
export function claseDeLineas(lineas: readonly Linea[], cuentas: readonly CuentaContable[]): ClaseAsiento {
  const porId = new Map(cuentas.map((c) => [c.id, c]));
  const codigos = lineas.map((l) => porId.get(l.cuenta)?.codigo);
  return codigos.length > 0 && codigos.every((c) => c !== undefined && rubroDe(c) === 6) ? "No documentado" : "Normal";
}

// ── Reglas de links (en Airtable son links múltiples comunes: las hace cumplir la app) ──

export interface VinculosAsiento {
  venta: readonly string[];
  compra: readonly string[];
  tesoreria: readonly string[];
}

export const VINCULO_MESSAGES = {
  masDeUno: "Un asiento se vincula con un solo registro de Ventas, Compras o Tesorería.",
  falta: (origen: string) => `Un asiento con origen ${origen} se vincula con exactamente un registro de ${origen === "Venta" ? "Ventas" : origen === "Compra" ? "Compras" : "Tesorería"}.`,
  aplicacionMovimiento: "Una aplicación se vincula con exactamente un movimiento de Tesorería.",
  aplicacionComprobante: "Una aplicación se vincula con exactamente una Venta o una Compra.",
} as const;

/**
 * Un asiento linkea a lo sumo uno de Venta, Compra o Tesorería (un solo registro); si el
 * origen es Venta, Compra o Tesorería, exactamente uno y del tipo de su origen.
 * Devuelve el mensaje de error o null.
 */
export function validarVinculosAsiento(origen: OrigenAsiento, v: VinculosAsiento): string | null {
  const total = v.venta.length + v.compra.length + v.tesoreria.length;
  if (total > 1) return VINCULO_MESSAGES.masDeUno;
  const propio = origen === "Venta" ? v.venta : origen === "Compra" ? v.compra : origen === "Tesorería" ? v.tesoreria : null;
  if (propio && propio.length !== 1) return VINCULO_MESSAGES.falta(origen);
  return null;
}

/** Una Aplicación linkea exactamente un movimiento de Tesorería y exactamente una Venta o una Compra. */
export function validarVinculosAplicacion(a: { movimientoTesoreria: readonly string[]; venta: readonly string[]; compra: readonly string[] }): string | null {
  if (a.movimientoTesoreria.length !== 1) return VINCULO_MESSAGES.aplicacionMovimiento;
  if (a.venta.length + a.compra.length !== 1) return VINCULO_MESSAGES.aplicacionComprobante;
  return null;
}
