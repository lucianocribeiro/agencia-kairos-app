/**
 * Ventas · base contable (CC-F6-04a). Puro y client-safe: qué cuentas puede usar una venta y el
 * armado de su asiento. Sin I/O: no lee Airtable, no llama a guardarAsiento y no lo usa ningún
 * flujo de Ventas todavía (el cableado a importación, sincronización, edición y borrado es F6-04b).
 *
 * Asiento de una venta (Signo = 1), en centavos enteros de ARS:
 *   Debe  1.1.2.01 Deudores por ventas  = Total         (con Cliente)
 *   Haber Categoría (rubro 4)           = Neto          (con UN y Proyecto efectivos)
 *   Haber 2.1.3.01 IVA Débito Fiscal    = IVA
 *   Haber Otros Tributos (2.1.3.xx)     = Otros Tributos (solo si no es 0)
 * Nota de crédito (Signo = −1): las mismas líneas con Debe y Haber invertidos.
 * Neto = Total − IVA − Otros Tributos (lo que ya calcula `calcularImportes`): balancea por construcción.
 * Las líneas en 0 no van. Nunca se recalculan importes: salen de la fila evaluada.
 *
 * MONEDA · DECISIÓN A (CC-F6-04a v2): en una venta en USD SOLO la línea de Deudores va en USD
 * (moneda original USD, importe original = Imp. Total en USD del comprobante, TC = el del
 * comprobante, Debe = el Total en pesos de calcularImportes = ROUND(Total USD × TC; 2), que cumple la
 * regla 7). Categoría, IVA Débito y Otros Tributos van SIEMPRE en ARS (TC 1, original = su importe
 * en pesos). Así el asiento pasa las reglas 3 y 7 con el Plan de cuentas tal como está (rubro 4 y
 * 2.1.3.xx son solo ARS) y sin el centavo de diferencia que daría convertir el Neto en USD por
 * separado. Es lo usual: lo monetario en USD es el crédito; ingreso e IVA se miden en pesos a la
 * fecha de la operación. La diferencia de cambio al cobrar la resuelve `aplicarDinero`.
 * Una venta en pesos: todas las líneas en ARS con TC 1.
 *
 * MONEDA Y TC COHERENTES (CC-F6-04a-FIX): antes de armar una línea, `monedaYTcDeVenta` exige que la
 * Moneda y el Tipo Cambio digan lo mismo (vacía o pesos solo con TC ausente o 1; USD con TC > 0;
 * nunca se toma 1 por defecto en USD). Si no, error y ninguna línea.
 */
import { toCents } from "@/lib/ventas-compras/money";
import type { Evaluacion } from "@/lib/ventas-compras/rules";
import type { FilaBase } from "@/lib/ventas-compras/types";

import { validarAsiento, type CuentaContable, type Linea, type MonedaLinea, type Origen, type ReglaAsiento } from "./asientos";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { monedaDeComprobante, monedaYTcDeComprobante } from "./moneda-comprobante";
import { rubroDe } from "./plan-de-cuentas";

export const VENTAS_CONTABLE_MESSAGES = {
  categoriaRubro: (codigo: string) => `La cuenta ${codigo} no es de ingresos (rubro 4): elegí una cuenta de ingresos.`,
  categoriaNoImputable: (codigo: string) => `La cuenta ${codigo} no es imputable: elegí una subcuenta.`,
  categoriaInactiva: (codigo: string) => `La cuenta ${codigo} está inactiva.`,
  categoriaSoloUsd: (codigo: string) => `La cuenta ${codigo} solo acepta USD: la categoría de una venta va en pesos.`,
  categoriaRegularizadora: (codigo: string) => `La cuenta ${codigo} es regularizadora: no sirve como categoría de una venta.`,
  categoriaSinMarcaRegularizadora: (codigo: string) =>
    `No se sabe si la cuenta ${codigo} es regularizadora (no se leyó la marca del Plan de cuentas): no se puede usar como categoría de una venta.`,
  otrosTributosNoPermitida: (codigo: string) => `La cuenta ${codigo} no es una cuenta de Otros Tributos de Ventas.`,
  otrosTributosInactiva: (codigo: string) => `La cuenta de Otros Tributos ${codigo} no es imputable o está inactiva.`,
  sinCategoria: "Elegí la cuenta de la categoría de la venta.",
  cuentaNoExiste: "La cuenta elegida no existe en el Plan de cuentas.",
  faltaCuentaOtrosTributos: "La venta tiene Otros Tributos: elegí la cuenta de Otros Tributos.",
  cuentaSistemaFalta: (codigo: string) => `Falta la cuenta ${codigo} en el Plan de cuentas.`,
  cuentaSistemaRepetida: (codigo: string) => `El código ${codigo} está repetido en el Plan de cuentas.`,
  tipoNoReconocido: "El tipo de comprobante no se reconoce: no se puede armar el asiento.",
  sinFecha: "La venta no tiene fecha: no se puede armar el asiento.",
  monedaNoSoportada: (moneda: string) => `La moneda «${moneda}» no está soportada: solo pesos y dólares.`,
  importeCero: "La venta tiene Total 0: no hay asiento para armar.",
  importesInconsistentes: "Los importes de la venta no son coherentes (el IVA y los Otros Tributos superan el Total).",
  usdSinImporte: "La venta en USD no tiene Imp. Total en dólares.",
  sinMonedaConTc: (tc: number) =>
    `La venta no tiene Moneda y tiene un Tipo de cambio distinto de 1 (${formatearTc(tc)}): no se puede registrar el asiento. Revisá la moneda del comprobante.`,
  pesosConTc: (moneda: string, tc: number) =>
    `La venta está en pesos («${moneda}») pero tiene un Tipo de cambio distinto de 1 (${formatearTc(tc)}): la moneda y el tipo de cambio no coinciden.`,
  usdSinTc: "La venta en USD no tiene un Tipo de cambio mayor a 0: no se puede registrar el asiento.",
} as const;

/**
 * Una cuenta del Plan con la marca Regularizadora, OBLIGATORIA (CC-F6-06a, como `CuentaCompra`): la lectura
 * del Plan para Ventas tiene que pedir el campo (`cargarCuentasVentas`). Fail closed: una cuenta cuya marca
 * no es exactamente `false` (true, undefined, null) nunca sirve como Categoría.
 */
export type CuentaVenta = CuentaContable & { regularizadora: boolean };

// ── Cuentas que puede usar una venta ─────────────────────────────────────────

/** null si la cuenta sirve como Categoría de una venta (rubro 4, marca Regularizadora leída y en false, Activa, imputable, acepta ARS); si no, el motivo. */
export function motivoCategoriaVenta(c: CuentaVenta): string | null {
  const M = VENTAS_CONTABLE_MESSAGES;
  if (rubroDe(c.codigo) !== 4) return M.categoriaRubro(c.codigo);
  if (c.regularizadora !== true && c.regularizadora !== false) return M.categoriaSinMarcaRegularizadora(c.codigo);
  if (!c.imputable) return M.categoriaNoImputable(c.codigo);
  if (c.estado !== "Activa") return M.categoriaInactiva(c.codigo);
  if (c.moneda === "USD") return M.categoriaSoloUsd(c.codigo);
  if (c.regularizadora !== false) return M.categoriaRegularizadora(c.codigo);
  return null;
}

/** Las cuentas que puede usar la Categoría de una venta. */
export const cuentasCategoriaVentas = <C extends CuentaVenta>(cuentas: readonly C[]): C[] => cuentas.filter((c) => motivoCategoriaVenta(c) === null);

/** null si la cuenta sirve para los Otros Tributos de una venta (una de CUENTAS_SISTEMA.otrosTributosVentas, Activa, imputable, acepta ARS). */
export function motivoOtrosTributosVenta(c: CuentaContable): string | null {
  const M = VENTAS_CONTABLE_MESSAGES;
  if (!(CUENTAS_SISTEMA.otrosTributosVentas as readonly string[]).includes(c.codigo)) return M.otrosTributosNoPermitida(c.codigo);
  if (!c.imputable || c.estado !== "Activa" || c.moneda === "USD") return M.otrosTributosInactiva(c.codigo);
  return null;
}

/** Las cuentas permitidas para los Otros Tributos de una venta. */
export const cuentasOtrosTributosVentas = <C extends CuentaContable>(cuentas: readonly C[]): C[] => cuentas.filter((c) => motivoOtrosTributosVenta(c) === null);

/** Tipo de cambio en es-AR, solo para mensajes (1000.5 → «1000,5»). */
const formatearTc = (tc: number) => String(tc).replace(".", ",");

/** Moneda de la venta para el asiento: pesos («$», «PES» o vacío) → ARS; «DOL», «USD», «U$S», «US$» → USD; otra → null. */
export const monedaDeVenta = (moneda: unknown): MonedaLinea | null => monedaDeComprobante(moneda);

/**
 * Moneda y TC de la venta, coherentes entre sí (CC-F6-04a-FIX, hallazgo F6-04a-01). La importación
 * multiplica por el Tipo Cambio sea cual sea la Moneda (`calcularImportes` con `tcAplicado`), así que
 * acá se exige que los dos digan lo mismo antes de armar una sola línea:
 * - Moneda vacía: pesos solo si el TC falta o es exactamente 1; con otro TC → error (no se sabe si
 *   era USD o pesos con un TC espurio que infló el importe).
 * - «$» / «PES» con un TC presente distinto de 1 → error (nunca se ignora el TC).
 * - USD («DOL», «USD», «U$S», «US$») sin TC o con TC ≤ 0 → error (nunca se toma 1).
 * - Otra moneda → «moneda no soportada».
 * Un TC que no es un número finito cuenta como ausente.
 */
export function monedaYTcDeVenta(moneda: unknown, tipoCambio: unknown): { moneda: MonedaLinea; tc: number } | { error: string } {
  // La lógica es la de `monedaYTcDeComprobante` (compartida con Compras, CC-F6-05a); acá solo los mensajes.
  return monedaYTcDeComprobante(moneda, tipoCambio, VENTAS_CONTABLE_MESSAGES);
}

// ── Armado del asiento ───────────────────────────────────────────────────────

export interface VentaParaAsiento {
  /** La fila ya evaluada: `importes` de calcularImportes (centavos de ARS, con el signo), `signo` y las columnas ARCA. */
  fila: Pick<FilaBase, "datos" | "signo" | "importes">;
  /** UN y Proyecto efectivos y Cliente (de `evaluar`). */
  ev: Pick<Evaluacion, "unidadNegocio" | "proyecto" | "cliente">;
  /** ID (Plan de cuentas) de la cuenta de la Categoría. */
  categoria: string | null;
  /** ID (Plan de cuentas) de la cuenta de Otros Tributos, o null. */
  otrosTributos: string | null;
}

export interface AsientoVenta {
  origen: Origen;
  /** AAAA-MM-DD: la fecha del comprobante. */
  fecha: string;
  concepto: string;
  clase: "Normal";
  lineas: Linea[];
}

export type ResultadoAsientoVenta = { ok: true; asiento: AsientoVenta } | { ok: false; error: string; regla?: ReglaAsiento; linea?: number };

const ORIGEN_VENTA: Origen = { origen: "Venta" };
const pad = (v: unknown, n: number) => (typeof v === "number" && Number.isInteger(v) ? String(v).padStart(n, "0") : "");

function conceptoDe(datos: FilaBase["datos"]): string {
  const tipo = typeof datos.tipo === "string" ? datos.tipo.replace(/^\d+\s*-\s*/, "").trim() : "";
  const numero = [pad(datos.puntoVenta, 5), pad(datos.numeroDesde, 8)].filter(Boolean).join("-");
  const receptor = typeof datos.denominacionReceptor === "string" ? datos.denominacionReceptor.trim() : "";
  return ["Venta", [tipo, numero].filter(Boolean).join(" "), receptor].filter(Boolean).join(" · ");
}

/** La cuenta del sistema por código exacto (fail-closed si falta o está repetida). */
function cuentaSistema(cuentas: readonly CuentaContable[], codigo: string): CuentaContable | string {
  const iguales = cuentas.filter((c) => c.codigo === codigo);
  if (iguales.length === 0) return VENTAS_CONTABLE_MESSAGES.cuentaSistemaFalta(codigo);
  if (iguales.length > 1) return VENTAS_CONTABLE_MESSAGES.cuentaSistemaRepetida(codigo);
  return iguales[0];
}

/**
 * Arma el asiento de una venta ya evaluada (ver el encabezado: líneas, nota de crédito y moneda,
 * decisión A). Devuelve las líneas en el formato de validarAsiento y los datos de origen (Origen
 * Venta, concepto, fecha del comprobante, Clase Normal), o el primer error. El resultado OK siempre
 * pasa validarAsiento con origen Venta (se corre acá). Nunca inventa una cuenta.
 */
export function armarAsientoVenta(venta: VentaParaAsiento, cuentas: readonly CuentaVenta[]): ResultadoAsientoVenta {
  const M = VENTAS_CONTABLE_MESSAGES;
  const fail = (error: string): ResultadoAsientoVenta => ({ ok: false, error });
  const { fila, ev } = venta;
  const { datos, signo, importes } = fila;

  if (signo !== 1 && signo !== -1) return fail(M.tipoNoReconocido);
  const fecha = typeof datos.fecha === "string" ? datos.fecha : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return fail(M.sinFecha);
  const monedaTc = monedaYTcDeVenta(datos.moneda, datos.tipoCambio);
  if ("error" in monedaTc) return fail(monedaTc.error);
  const { moneda } = monedaTc;

  // Importes de calcularImportes (con el signo del comprobante) → valores absolutos.
  const total = importes.total * signo;
  const iva = importes.iva * signo;
  const otros = importes.otros * signo;
  const neto = importes.neto * signo;
  if (total === 0) return fail(M.importeCero);
  if (total < 0 || iva < 0 || otros < 0 || neto < 0) return fail(M.importesInconsistentes);

  // Cuentas: las del sistema por código, la Categoría y Otros Tributos por ID (nunca inventadas).
  const deudores = cuentaSistema(cuentas, CUENTAS_SISTEMA.deudoresPorVentas);
  if (typeof deudores === "string") return fail(deudores);
  const ivaDebito = cuentaSistema(cuentas, CUENTAS_SISTEMA.ivaDebitoFiscal);
  if (typeof ivaDebito === "string") return fail(ivaDebito);
  if (!venta.categoria) return fail(M.sinCategoria);
  const categoria = cuentas.find((c) => c.id === venta.categoria);
  if (!categoria) return fail(M.cuentaNoExiste);
  const motivo = motivoCategoriaVenta(categoria);
  if (motivo) return fail(motivo);
  let cuentaOtros: CuentaContable | null = null;
  if (otros !== 0) {
    if (!venta.otrosTributos) return fail(M.faltaCuentaOtrosTributos);
    cuentaOtros = cuentas.find((c) => c.id === venta.otrosTributos) ?? null;
    if (!cuentaOtros) return fail(M.cuentaNoExiste);
    const m = motivoOtrosTributosVenta(cuentaOtros);
    if (m) return fail(m);
  }

  // Deudores: en USD (decisión A) con el Imp. Total del comprobante y su TC; en pesos, ARS con TC 1.
  let deudoresMoneda: Pick<Linea, "monedaOriginal" | "importeOriginal" | "tc"> = { monedaOriginal: "ARS", importeOriginal: total, tc: 1 };
  if (moneda === "USD") {
    const impTotal = typeof datos.impTotal === "number" && Number.isFinite(datos.impTotal) ? datos.impTotal : null;
    if (impTotal === null || impTotal === 0) return fail(M.usdSinImporte);
    deudoresMoneda = { monedaOriginal: "USD", importeOriginal: Math.abs(toCents(impTotal)), tc: monedaTc.tc };
  }

  const ars = (importe: number) => ({ monedaOriginal: "ARS" as const, importeOriginal: importe, tc: 1 });
  const sinLinks = { unidadNegocio: null, proyecto: null, cliente: null, proveedor: null };
  /** Lado natural de una venta; en una nota de crédito se invierte. */
  const linea = (cuenta: string, importe: number, lado: "debe" | "haber", resto: Omit<Linea, "cuenta" | "debe" | "haber" | "orden">) => {
    const enDebe = (lado === "debe") === (signo === 1);
    return { cuenta, debe: enDebe ? importe : 0, haber: enDebe ? 0 : importe, ...resto };
  };
  const propuestas = [
    linea(deudores.id, total, "debe", { ...sinLinks, ...deudoresMoneda, cliente: ev.cliente?.id ?? null }),
    linea(categoria.id, neto, "haber", { ...sinLinks, ...ars(neto), unidadNegocio: ev.unidadNegocio ?? null, proyecto: ev.proyecto?.id ?? null }),
    linea(ivaDebito.id, iva, "haber", { ...sinLinks, ...ars(iva) }),
    ...(cuentaOtros ? [linea(cuentaOtros.id, otros, "haber", { ...sinLinks, ...ars(otros) })] : []),
  ];
  const lineas: Linea[] = propuestas.filter((l) => l.debe + l.haber > 0).map((l, i) => ({ ...l, orden: i + 1 }));

  const v = validarAsiento(lineas, ORIGEN_VENTA, cuentas);
  if (!v.ok) return { ok: false, error: v.error, regla: v.regla, ...(v.linea ? { linea: v.linea } : {}) };
  return { ok: true, asiento: { origen: ORIGEN_VENTA, fecha, concepto: conceptoDe(datos), clase: "Normal", lineas } };
}
