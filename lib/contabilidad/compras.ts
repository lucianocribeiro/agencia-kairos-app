/**
 * Compras · base contable (CC-F6-05a). Puro y client-safe: qué cuentas puede usar una compra y el
 * armado de su asiento. Sin I/O: no lee Airtable, no llama a guardarAsiento y no lo usa ningún flujo
 * de Compras todavía (importación, edición y lista son F6-05b/05c). Espejo de lib/contabilidad/ventas.ts.
 *
 * Asiento de una compra (Signo = 1), en centavos enteros de ARS:
 *   Debe  Categoría (rubro 5, 1.2.x o 1.1.4.02) = Neto  (con UN y Proyecto efectivos)
 *   Debe  1.1.3.01 IVA Crédito Fiscal           = IVA   (solo si no es 0)
 *   Debe  Cuenta Otros Tributos (1.1.3.xx)      = Otros Tributos (solo si no es 0)
 *   Haber Forma de pago (1.1.1.xx, 2.1.1.01 o 2.1.1.03) = Total (con Proveedor si es 2.1.1.01)
 * Nota de crédito (Signo = −1): las mismas líneas con Debe y Haber invertidos.
 * Neto = Total − IVA − Otros Tributos (lo que ya calcula `calcularImportes`: gravado + no gravado +
 * exento): balancea por construcción. Las líneas en 0 no van (si Otros Tributos = Total, la Categoría
 * no lleva línea, pero se exige igual, como en Ventas). Nunca se recalculan importes.
 * La Asignación (Corporativo / SK / LR) nunca cambia el asiento.
 *
 * MONEDA · DISEÑO A (espejo de Ventas): en una compra en USD SOLO la línea de la Forma de pago va en
 * USD (original = Imp. Total en USD del comprobante, TC = el del comprobante, Haber = el Total en
 * pesos de calcularImportes). Categoría, IVA Crédito y Otros Tributos van SIEMPRE en ARS (TC 1,
 * original = su importe en pesos). La Forma de pago tiene que aceptar la moneda del comprobante
 * (USD: cuenta USD o Ambas; pesos: ARS o Ambas). Moneda y TC: `monedaYTcDeCompra`, la MISMA lógica
 * que Ventas (`monedaYTcDeComprobante`).
 *
 * Contado («nace cancelada») y Saldo pendiente son F6-06: acá solo `esDeContado(cuenta)`.
 */
import { toCents } from "@/lib/ventas-compras/money";
import type { Evaluacion } from "@/lib/ventas-compras/rules";
import type { FilaBase } from "@/lib/ventas-compras/types";

import { validarAsiento, type CuentaContable, type Linea, type MonedaLinea, type Origen, type ReglaAsiento } from "./asientos";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { monedaYTcDeComprobante } from "./moneda-comprobante";
import { rubroDe } from "./plan-de-cuentas";

/** Tipo de cambio en es-AR, solo para mensajes (1000.5 → «1000,5»). */
const formatearTc = (tc: number) => String(tc).replace(".", ",");

export const COMPRAS_CONTABLE_MESSAGES = {
  categoriaRubro: (codigo: string) =>
    `La cuenta ${codigo} no sirve como categoría de una compra: elegí una cuenta de egresos (rubro 5), de bienes de uso o intangibles (1.2) o de gastos pagados por adelantado.`,
  categoriaNoImputable: (codigo: string) => `La cuenta ${codigo} no es imputable: elegí una subcuenta.`,
  categoriaInactiva: (codigo: string) => `La cuenta ${codigo} está inactiva.`,
  categoriaSoloUsd: (codigo: string) => `La cuenta ${codigo} solo acepta USD: la categoría de una compra va en pesos.`,
  categoriaRegularizadora: (codigo: string) => `La cuenta ${codigo} es regularizadora: no sirve como categoría de una compra.`,
  categoriaSinMarcaRegularizadora: (codigo: string) =>
    `No se sabe si la cuenta ${codigo} es regularizadora (no se leyó la marca del Plan de cuentas): no se puede usar como categoría de una compra.`,
  otrosTributosNoPermitida: (codigo: string) => `La cuenta ${codigo} no es una cuenta de Otros Tributos de Compras.`,
  otrosTributosInactiva: (codigo: string) => `La cuenta de Otros Tributos ${codigo} no es imputable o está inactiva.`,
  formaDePagoNoPermitida: (codigo: string) => `La cuenta ${codigo} no sirve como forma de pago: elegí Caja y Bancos, Proveedores o Tarjetas de crédito a pagar.`,
  formaDePagoInactiva: (codigo: string) => `La forma de pago ${codigo} no es imputable o está inactiva.`,
  formaDePagoMoneda: "La forma de pago no acepta la moneda del comprobante.",
  sinCategoria: "Falta cuenta: elegí la cuenta de la categoría de la compra.",
  faltaCuentaOtrosTributos: "Falta cuenta de Otros Tributos: la compra tiene Otros Tributos.",
  sinFormaDePago: "Falta forma de pago: elegí con qué se paga la compra.",
  cuentaNoExiste: "La cuenta elegida no existe en el Plan de cuentas.",
  cuentaSistemaFalta: (codigo: string) => `Falta la cuenta ${codigo} en el Plan de cuentas.`,
  cuentaSistemaRepetida: (codigo: string) => `El código ${codigo} está repetido en el Plan de cuentas.`,
  tipoNoReconocido: "El tipo de comprobante no se reconoce: no se puede armar el asiento.",
  sinFecha: "La compra no tiene fecha: no se puede armar el asiento.",
  monedaNoSoportada: (moneda: string) => `La moneda «${moneda}» no está soportada: solo pesos y dólares.`,
  importeCero: "La compra tiene Total 0: no hay asiento para armar.",
  importesInconsistentes: "Los importes de la compra no son coherentes (el IVA y los Otros Tributos superan el Total).",
  usdSinImporte: "La compra en USD no tiene Imp. Total en dólares.",
  sinMonedaConTc: (tc: number) =>
    `La compra no tiene Moneda y tiene un Tipo de cambio distinto de 1 (${formatearTc(tc)}): no se puede registrar el asiento. Revisá la moneda del comprobante.`,
  pesosConTc: (moneda: string, tc: number) =>
    `La compra está en pesos («${moneda}») pero tiene un Tipo de cambio distinto de 1 (${formatearTc(tc)}): la moneda y el tipo de cambio no coinciden.`,
  usdSinTc: "La compra en USD no tiene un Tipo de cambio mayor a 0: no se puede registrar el asiento.",
} as const;

/**
 * Una cuenta del Plan con la marca Regularizadora, OBLIGATORIA (CC-F6-05a-FIX): la lectura del Plan
 * para Compras tiene que pedir el campo (`cargarCuentasCompras`). Fail closed: una cuenta cuya marca
 * no es exactamente `false` (true, undefined, null) nunca sirve como Categoría.
 */
export type CuentaCompra = CuentaContable & { regularizadora: boolean };

// ── Cuentas que puede usar una compra ────────────────────────────────────────

const esCategoriaPosible = (codigo: string) =>
  rubroDe(codigo) === 5 || codigo.startsWith(CUENTAS_SISTEMA.activoNoCorrientePrefijo) || codigo === CUENTAS_SISTEMA.gastosPagadosPorAdelantado;

/**
 * null si la cuenta sirve como Categoría de una compra: rubro 5, Activo No Corriente (1.2.x) o Gastos
 * pagados por adelantado; con la marca Regularizadora leída y en false; Activa, imputable, acepta ARS. Si no, el motivo.
 */
export function motivoCategoriaCompra(c: CuentaCompra): string | null {
  const M = COMPRAS_CONTABLE_MESSAGES;
  if (!esCategoriaPosible(c.codigo)) return M.categoriaRubro(c.codigo);
  if (c.regularizadora !== true && c.regularizadora !== false) return M.categoriaSinMarcaRegularizadora(c.codigo);
  if (!c.imputable) return M.categoriaNoImputable(c.codigo);
  if (c.estado !== "Activa") return M.categoriaInactiva(c.codigo);
  if (c.moneda === "USD") return M.categoriaSoloUsd(c.codigo);
  if (c.regularizadora !== false) return M.categoriaRegularizadora(c.codigo);
  return null;
}

/** Las cuentas que puede usar la Categoría de una compra. */
export const cuentasCategoriaCompras = <C extends CuentaCompra>(cuentas: readonly C[]): C[] => cuentas.filter((c) => motivoCategoriaCompra(c) === null);

/** null si la cuenta sirve para los Otros Tributos de una compra (una de CUENTAS_SISTEMA.otrosTributosCompras, Activa, imputable, acepta ARS). */
export function motivoOtrosTributosCompra(c: CuentaContable): string | null {
  const M = COMPRAS_CONTABLE_MESSAGES;
  if (!(CUENTAS_SISTEMA.otrosTributosCompras as readonly string[]).includes(c.codigo)) return M.otrosTributosNoPermitida(c.codigo);
  if (!c.imputable || c.estado !== "Activa" || c.moneda === "USD") return M.otrosTributosInactiva(c.codigo);
  return null;
}

/** Las cuentas permitidas para los Otros Tributos de una compra. */
export const cuentasOtrosTributosCompras = <C extends CuentaContable>(cuentas: readonly C[]): C[] => cuentas.filter((c) => motivoOtrosTributosCompra(c) === null);

/** ¿La cuenta es de Caja y Bancos (1.1.1.xx)? Una compra pagada así es de contado (lo usará F6-06). */
export const esDeContado = (c: Pick<CuentaContable, "codigo">): boolean => c.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo);

const esFormaDePagoPosible = (codigo: string) =>
  codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo) || codigo === CUENTAS_SISTEMA.proveedores || codigo === CUENTAS_SISTEMA.tarjetasDeCreditoAPagar;

/**
 * null si la cuenta sirve como Forma de pago de una compra: Caja y Bancos (1.1.1.xx), Proveedores o
 * Tarjetas de crédito a pagar; Activa e imputable. Con `moneda` (la del comprobante), además tiene que
 * aceptarla: USD → cuenta USD o Ambas; ARS → ARS o Ambas.
 */
export function motivoFormaDePago(c: CuentaContable, moneda?: MonedaLinea): string | null {
  const M = COMPRAS_CONTABLE_MESSAGES;
  if (!esFormaDePagoPosible(c.codigo)) return M.formaDePagoNoPermitida(c.codigo);
  if (!c.imputable || c.estado !== "Activa") return M.formaDePagoInactiva(c.codigo);
  if (moneda && c.moneda !== "Ambas" && c.moneda !== moneda) return M.formaDePagoMoneda;
  return null;
}

/** Las cuentas que pueden ser Forma de pago (de un comprobante en `moneda`, si se indica). */
export const cuentasFormaDePago = <C extends CuentaContable>(cuentas: readonly C[], moneda?: MonedaLinea): C[] => cuentas.filter((c) => motivoFormaDePago(c, moneda) === null);

/**
 * La Forma de pago que se propone por defecto (para la vista previa de F6-05b): Proveedores, por
 * código del sistema. null si no existe o no sirve para la moneda.
 */
export function formaDePagoPorDefecto<C extends CuentaContable>(cuentas: readonly C[], moneda?: MonedaLinea): C | null {
  const iguales = cuentas.filter((c) => c.codigo === CUENTAS_SISTEMA.proveedores);
  if (iguales.length !== 1) return null;
  return motivoFormaDePago(iguales[0], moneda) === null ? iguales[0] : null;
}

/** Moneda y TC de la compra, coherentes entre sí: la misma lógica que `monedaYTcDeVenta`, con los mensajes de Compras. */
export function monedaYTcDeCompra(moneda: unknown, tipoCambio: unknown): { moneda: MonedaLinea; tc: number } | { error: string } {
  return monedaYTcDeComprobante(moneda, tipoCambio, COMPRAS_CONTABLE_MESSAGES);
}

// ── Armado del asiento ───────────────────────────────────────────────────────

export interface CompraParaAsiento {
  /** La fila ya evaluada: `importes` de calcularImportes (centavos de ARS, con el signo), `signo` y las columnas ARCA. */
  fila: Pick<FilaBase, "datos" | "signo" | "importes">;
  /** UN y Proyecto efectivos (de `evaluar`). */
  ev: Pick<Evaluacion, "unidadNegocio" | "proyecto">;
  /** ID (Proveedores) del proveedor de la compra (el link «Proveedor»), o null. */
  proveedor: string | null;
  /** ID (Plan de cuentas) de la cuenta de la Categoría. */
  categoria: string | null;
  /** ID (Plan de cuentas) de la cuenta de Otros Tributos, o null. */
  otrosTributos: string | null;
  /** ID (Plan de cuentas) de la Forma de pago. */
  formaDePago: string | null;
}

export interface AsientoCompra {
  origen: Origen;
  /** AAAA-MM-DD: la fecha del comprobante. */
  fecha: string;
  concepto: string;
  clase: "Normal";
  lineas: Linea[];
}

export type ResultadoAsientoCompra = { ok: true; asiento: AsientoCompra } | { ok: false; error: string; regla?: ReglaAsiento; linea?: number };

const ORIGEN_COMPRA: Origen = { origen: "Compra" };
const pad = (v: unknown, n: number) => (typeof v === "number" && Number.isInteger(v) ? String(v).padStart(n, "0") : "");

/** «Compra · <tipo> <PV 5 dígitos>-<número 8 dígitos> · <proveedor>» (como el de Ventas). */
function conceptoDe(datos: FilaBase["datos"]): string {
  const tipo = typeof datos.tipo === "string" ? datos.tipo.replace(/^\d+\s*-\s*/, "").trim() : "";
  const numero = [pad(datos.puntoVenta, 5), pad(datos.numeroDesde, 8)].filter(Boolean).join("-");
  const emisor = typeof datos.denominacionEmisor === "string" ? datos.denominacionEmisor.trim() : "";
  return ["Compra", [tipo, numero].filter(Boolean).join(" "), emisor].filter(Boolean).join(" · ");
}

/** La cuenta del sistema por código exacto (fail-closed si falta o está repetida). */
function cuentaSistema(cuentas: readonly CuentaContable[], codigo: string): CuentaContable | string {
  const iguales = cuentas.filter((c) => c.codigo === codigo);
  if (iguales.length === 0) return COMPRAS_CONTABLE_MESSAGES.cuentaSistemaFalta(codigo);
  if (iguales.length > 1) return COMPRAS_CONTABLE_MESSAGES.cuentaSistemaRepetida(codigo);
  return iguales[0];
}

/**
 * Arma el asiento de una compra ya evaluada (ver el encabezado: líneas, nota de crédito y moneda,
 * diseño A). Devuelve las líneas en el formato de validarAsiento y los datos de origen (Origen Compra,
 * concepto, fecha del comprobante, Clase Normal), o el primer error. El resultado OK siempre pasa
 * validarAsiento con origen Compra (se corre acá). Nunca inventa una cuenta.
 */
export function armarAsientoCompra(compra: CompraParaAsiento, cuentas: readonly CuentaCompra[]): ResultadoAsientoCompra {
  const M = COMPRAS_CONTABLE_MESSAGES;
  const fail = (error: string): ResultadoAsientoCompra => ({ ok: false, error });
  const { fila, ev } = compra;
  const { datos, signo, importes } = fila;

  if (signo !== 1 && signo !== -1) return fail(M.tipoNoReconocido);
  const fecha = typeof datos.fecha === "string" ? datos.fecha : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return fail(M.sinFecha);
  const monedaTc = monedaYTcDeCompra(datos.moneda, datos.tipoCambio);
  if ("error" in monedaTc) return fail(monedaTc.error);
  const { moneda } = monedaTc;

  // Importes de calcularImportes (con el signo del comprobante) → valores absolutos.
  const total = importes.total * signo;
  const iva = importes.iva * signo;
  const otros = importes.otros * signo;
  const neto = importes.neto * signo;
  if (total === 0) return fail(M.importeCero);
  if (total < 0 || iva < 0 || otros < 0 || neto < 0) return fail(M.importesInconsistentes);

  // Cuentas: IVA Crédito por código del sistema; Categoría, Otros Tributos y Forma de pago por ID (nunca inventadas).
  const ivaCredito = cuentaSistema(cuentas, CUENTAS_SISTEMA.ivaCreditoFiscal);
  if (typeof ivaCredito === "string") return fail(ivaCredito);
  if (!compra.categoria) return fail(M.sinCategoria);
  const categoria = cuentas.find((c) => c.id === compra.categoria);
  if (!categoria) return fail(M.cuentaNoExiste);
  const motivo = motivoCategoriaCompra(categoria);
  if (motivo) return fail(motivo);
  let cuentaOtros: CuentaContable | null = null;
  if (otros !== 0) {
    if (!compra.otrosTributos) return fail(M.faltaCuentaOtrosTributos);
    cuentaOtros = cuentas.find((c) => c.id === compra.otrosTributos) ?? null;
    if (!cuentaOtros) return fail(M.cuentaNoExiste);
    const m = motivoOtrosTributosCompra(cuentaOtros);
    if (m) return fail(m);
  }
  if (!compra.formaDePago) return fail(M.sinFormaDePago);
  const formaDePago = cuentas.find((c) => c.id === compra.formaDePago);
  if (!formaDePago) return fail(M.cuentaNoExiste);
  const motivoPago = motivoFormaDePago(formaDePago, moneda);
  if (motivoPago) return fail(motivoPago);

  // Forma de pago: en USD (diseño A) con el Imp. Total del comprobante y su TC; en pesos, ARS con TC 1.
  let pagoMoneda: Pick<Linea, "monedaOriginal" | "importeOriginal" | "tc"> = { monedaOriginal: "ARS", importeOriginal: total, tc: 1 };
  if (moneda === "USD") {
    const impTotal = typeof datos.impTotal === "number" && Number.isFinite(datos.impTotal) ? datos.impTotal : null;
    if (impTotal === null || impTotal === 0) return fail(M.usdSinImporte);
    pagoMoneda = { monedaOriginal: "USD", importeOriginal: Math.abs(toCents(impTotal)), tc: monedaTc.tc };
  }

  const ars = (importe: number) => ({ monedaOriginal: "ARS" as const, importeOriginal: importe, tc: 1 });
  const sinLinks = { unidadNegocio: null, proyecto: null, cliente: null, proveedor: null };
  /** Lado natural de una compra; en una nota de crédito se invierte. */
  const linea = (cuenta: string, importe: number, lado: "debe" | "haber", resto: Omit<Linea, "cuenta" | "debe" | "haber" | "orden">) => {
    const enDebe = (lado === "debe") === (signo === 1);
    return { cuenta, debe: enDebe ? importe : 0, haber: enDebe ? 0 : importe, ...resto };
  };
  // El Proveedor va en la línea de Proveedores (regla 8), como el Cliente en Deudores en Ventas.
  const proveedorPago = formaDePago.codigo === CUENTAS_SISTEMA.proveedores ? compra.proveedor : null;
  const propuestas = [
    linea(categoria.id, neto, "debe", { ...sinLinks, ...ars(neto), unidadNegocio: ev.unidadNegocio ?? null, proyecto: ev.proyecto?.id ?? null }),
    linea(ivaCredito.id, iva, "debe", { ...sinLinks, ...ars(iva) }),
    ...(cuentaOtros ? [linea(cuentaOtros.id, otros, "debe", { ...sinLinks, ...ars(otros) })] : []),
    linea(formaDePago.id, total, "haber", { ...sinLinks, ...pagoMoneda, proveedor: proveedorPago }),
  ];
  const lineas: Linea[] = propuestas.filter((l) => l.debe + l.haber > 0).map((l, i) => ({ ...l, orden: i + 1 }));

  const v = validarAsiento(lineas, ORIGEN_COMPRA, cuentas);
  if (!v.ok) return { ok: false, error: v.error, regla: v.regla, ...(v.linea ? { linea: v.linea } : {}) };
  return { ok: true, asiento: { origen: ORIGEN_COMPRA, fecha, concepto: conceptoDe(datos), clase: "Normal", lineas } };
}
