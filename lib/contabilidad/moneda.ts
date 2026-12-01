/**
 * Bimonetaridad (CC-F6-02b): conversión y aplicación de dinero a un comprobante en otra moneda.
 * Client-safe y puro. Centavos enteros; redondeo ROUND(x; 2) de lib/ventas-compras/money.ts.
 *
 * Una cobranza cancela Deudores por ventas; un pago es su espejo (Debe y Haber invertidos,
 * Proveedores en lugar de Deudores, y ganancia/pérdida al revés). La diferencia de cambio cierra
 * la diferencia entre el valor en pesos de la caja y el valor de libros de lo que se cancela, así
 * que la propuesta SIEMPRE balancea en centavos de ARS. Las retenciones son siempre en ARS y las
 * agrega el llamador (F6-06); acá solo la caja, la contraparte y la diferencia.
 *
 * Devuelve propuestas de líneas (datos), no asientos guardados.
 */
import { toCents } from "@/lib/ventas-compras/money";

import { convertirAPesos, convertirAPesosSeguro, type MonedaLinea } from "./asientos";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { esTcValido } from "./tipo-cambio";

export { convertirAPesos };

export type Operacion = "cobranza" | "pago";

export interface ComprobanteMoneda {
  moneda: MonedaLinea;
  /** TC del comprobante (ARS: 1). */
  tc: number;
}

export interface Dinero {
  moneda: MonedaLinea;
  /** Centavos de `moneda`. */
  importe: number;
  /**
   * TC que carga el usuario. Comprobante USD cobrado en pesos o comprobante ARS cobrado en dólares:
   * el «TC asignado». Comprobante USD cobrado en dólares: el TC del día. ARS cobrado en pesos: no se usa.
   */
  tc: number | null;
}

export interface PropuestaLinea {
  /** caja = la cuenta de Caja y Bancos del movimiento (la elige el llamador). */
  rol: "caja" | "contraparte" | "diferencia";
  /** Código del Plan de cuentas; null en la caja. */
  codigo: string | null;
  debe: number;
  haber: number;
  monedaOriginal: MonedaLinea;
  importeOriginal: number;
  tc: number;
}

export interface Aplicacion {
  /** Lo que se aplica al comprobante, en centavos de SU moneda. */
  aplicado: number;
  /** Valor en pesos del lado de la caja. */
  caja: number;
  /** Valor de libros en pesos de lo que se cancela. */
  cancelado: number;
  /** Diferencia de cambio en centavos de ARS, o null si no hay. */
  diferencia: { importe: number; lado: "ganancia" | "perdida" } | null;
  lineas: PropuestaLinea[];
}

export const MONEDA_MESSAGES = {
  importe: "El importe tiene que ser mayor a 0.",
  tc: "Falta el tipo de cambio o no es válido: tiene que ser mayor a 0 y tener hasta 4 decimales.",
  tcComprobante: "El tipo de cambio del comprobante en USD no es válido: tiene que ser mayor a 0 y tener hasta 4 decimales.",
  muyChico: "El importe es demasiado chico para aplicarlo con ese tipo de cambio.",
  desborde: "El importe convertido a pesos es demasiado grande para registrarse.",
} as const;


/**
 * Aplica `dinero` a un comprobante. Los cuatro casos (cobranza; el pago es el espejo):
 * - USD cobrado en pesos: aplicado USD = ARS ÷ TC asignado; Debe caja = ARS; Haber Deudores = aplicado × TC del comprobante; diferencia.
 * - USD cobrado en dólares: aplicado = USD; Debe caja = USD × TC (del día); Haber Deudores = USD × TC del comprobante; diferencia.
 * - ARS cobrado en dólares: aplicado ARS = USD × TC asignado; Debe caja (USD) = eso; Haber Deudores = lo mismo; sin diferencia.
 * - ARS cobrado en pesos: aplicado = ARS; sin TC; sin diferencia.
 */
export function aplicarDinero(operacion: Operacion, comprobante: ComprobanteMoneda, dinero: Dinero): { ok: true; data: Aplicacion } | { ok: false; error: string } {
  if (!Number.isSafeInteger(dinero.importe) || dinero.importe <= 0) return { ok: false, error: MONEDA_MESSAGES.importe };
  const contraparteCodigo = operacion === "cobranza" ? CUENTAS_SISTEMA.deudoresPorVentas : CUENTAS_SISTEMA.proveedores;

  let aplicado: number;
  let caja: number;
  let cancelado: number;
  let cajaLinea: Pick<PropuestaLinea, "monedaOriginal" | "importeOriginal" | "tc">;
  let contraLinea: Pick<PropuestaLinea, "monedaOriginal" | "importeOriginal" | "tc">;

  if (comprobante.moneda === "USD") {
    if (!esTcValido(comprobante.tc)) return { ok: false, error: MONEDA_MESSAGES.tcComprobante };
    if (!esTcValido(dinero.tc)) return { ok: false, error: MONEDA_MESSAGES.tc };
    if (dinero.moneda === "ARS") {
      aplicado = toCents(dinero.importe / 100 / dinero.tc);
      // La división puede dar un aplicado enorme (TC chico): se rechaza antes de usarlo en una línea.
      if (!Number.isSafeInteger(aplicado)) return { ok: false, error: MONEDA_MESSAGES.desborde };
      caja = dinero.importe;
      cajaLinea = { monedaOriginal: "ARS", importeOriginal: caja, tc: 1 };
    } else {
      aplicado = dinero.importe;
      const c = convertirAPesosSeguro(dinero.importe, dinero.tc);
      if (c === null) return { ok: false, error: MONEDA_MESSAGES.desborde };
      caja = c;
      cajaLinea = { monedaOriginal: "USD", importeOriginal: dinero.importe, tc: dinero.tc };
    }
    if (aplicado <= 0 || caja <= 0) return { ok: false, error: MONEDA_MESSAGES.muyChico };
    const cn = convertirAPesosSeguro(aplicado, comprobante.tc);
    if (cn === null) return { ok: false, error: MONEDA_MESSAGES.desborde };
    cancelado = cn;
    if (cancelado <= 0) return { ok: false, error: MONEDA_MESSAGES.muyChico };
    contraLinea = { monedaOriginal: "USD", importeOriginal: aplicado, tc: comprobante.tc };
  } else if (dinero.moneda === "USD") {
    if (!esTcValido(dinero.tc)) return { ok: false, error: MONEDA_MESSAGES.tc };
    const a = convertirAPesosSeguro(dinero.importe, dinero.tc);
    if (a === null) return { ok: false, error: MONEDA_MESSAGES.desborde };
    aplicado = a;
    if (aplicado <= 0) return { ok: false, error: MONEDA_MESSAGES.muyChico };
    caja = aplicado;
    cancelado = aplicado;
    cajaLinea = { monedaOriginal: "USD", importeOriginal: dinero.importe, tc: dinero.tc };
    contraLinea = { monedaOriginal: "ARS", importeOriginal: aplicado, tc: 1 };
  } else {
    aplicado = dinero.importe;
    caja = aplicado;
    cancelado = aplicado;
    cajaLinea = { monedaOriginal: "ARS", importeOriginal: aplicado, tc: 1 };
    contraLinea = cajaLinea;
  }

  // Cobranza: ganancia si la caja vale más que lo cancelado. Pago: ganancia si se pagó menos.
  const ganancia = operacion === "cobranza" ? caja - cancelado : cancelado - caja;
  const cobranza = operacion === "cobranza";
  const lineas: PropuestaLinea[] = [
    { rol: "caja", codigo: null, debe: cobranza ? caja : 0, haber: cobranza ? 0 : caja, ...cajaLinea },
    { rol: "contraparte", codigo: contraparteCodigo, debe: cobranza ? 0 : cancelado, haber: cobranza ? cancelado : 0, ...contraLinea },
  ];
  let diferencia: Aplicacion["diferencia"] = null;
  if (ganancia > 0) {
    diferencia = { importe: ganancia, lado: "ganancia" };
    lineas.push({ rol: "diferencia", codigo: CUENTAS_SISTEMA.diferenciaDeCambioGanancia, debe: 0, haber: ganancia, monedaOriginal: "ARS", importeOriginal: ganancia, tc: 1 });
  } else if (ganancia < 0) {
    diferencia = { importe: -ganancia, lado: "perdida" };
    lineas.push({ rol: "diferencia", codigo: CUENTAS_SISTEMA.diferenciaDeCambioPerdida, debe: -ganancia, haber: 0, monedaOriginal: "ARS", importeOriginal: -ganancia, tc: 1 });
  }
  return { ok: true, data: { aplicado, caja, cancelado, diferencia, lineas } };
}
