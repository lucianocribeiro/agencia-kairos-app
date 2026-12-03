/**
 * Bimonetaridad (CC-F6-02b): conversión y aplicación de dinero a un comprobante en otra moneda.
 * Client-safe y puro. Centavos enteros; redondeo ROUND(x; 2) de lib/ventas-compras/money.ts.
 *
 * Una cobranza cancela Deudores por ventas; un pago es su espejo (Debe y Haber invertidos,
 * Proveedores en lugar de Deudores, y ganancia/pérdida al revés). La diferencia de cambio cierra
 * la diferencia entre el valor en pesos de la caja y el valor de libros de lo que se cancela, así
 * que la propuesta SIEMPRE balancea en centavos de ARS. Las retenciones son siempre en ARS y las
 * agrega `cancelarComprobantes` (CC-F6-06a); `aplicarDinero` solo arma la caja, la contraparte y la diferencia.
 *
 * ÚNICA fuente de la tabla «Cancelación en la otra moneda»: `valuarDinero` (el lado del dinero),
 * `dineroEnMonedaDelComprobante` (cuánto se aplica), `valuarCancelado` (valor de libros de lo que se
 * cancela) y `lineaDeDiferencia`. `aplicarDinero` (un comprobante, a partir del dinero) y
 * `cancelarComprobantes` (varios, con retenciones, a partir de los importes aplicados) usan las cuatro.
 *
 * Devuelve propuestas de líneas (datos), no asientos guardados.
 */
import { toCents } from "@/lib/ventas-compras/money";

import { convertirAPesos, convertirAPesosSeguro, formatearPesos, type MonedaLinea } from "./asientos";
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


type LineaMoneda = Pick<PropuestaLinea, "monedaOriginal" | "importeOriginal" | "tc">;
type Falla = { ok: false; error: string };
const falla = (error: string): Falla => ({ ok: false, error });

/** El lado del dinero (la caja): su valor en pesos y los campos de moneda de su línea. En USD exige el TC. */
function valuarDinero(dinero: Dinero): { ok: true; ars: number; linea: LineaMoneda } | Falla {
  if (dinero.moneda === "ARS") return { ok: true, ars: dinero.importe, linea: { monedaOriginal: "ARS", importeOriginal: dinero.importe, tc: 1 } };
  if (!esTcValido(dinero.tc)) return falla(MONEDA_MESSAGES.tc);
  const ars = convertirAPesosSeguro(dinero.importe, dinero.tc);
  if (ars === null) return falla(MONEDA_MESSAGES.desborde);
  return { ok: true, ars, linea: { monedaOriginal: "USD", importeOriginal: dinero.importe, tc: dinero.tc } };
}

/**
 * Cuánto representa el dinero (más las retenciones, en pesos) en la moneda del comprobante: la columna
 * «Qué se aplica al comprobante» de la tabla. Comprobante en pesos: el valor en pesos. Comprobante en
 * USD: dinero en pesos ÷ TC asignado, o los dólares más las retenciones ÷ TC. Exige el TC en USD.
 */
function dineroEnMonedaDelComprobante(moneda: MonedaLinea, dinero: Dinero, dineroArs: number, retencionesArs: number): { ok: true; importe: number } | Falla {
  let importe: number;
  if (moneda === "ARS") importe = dineroArs + retencionesArs;
  else {
    if (!esTcValido(dinero.tc)) return falla(MONEDA_MESSAGES.tc);
    // La división puede dar un importe enorme (TC chico): se rechaza antes de usarlo en una línea.
    if (dinero.moneda === "ARS") importe = toCents((dineroArs + retencionesArs) / 100 / dinero.tc);
    else importe = dinero.importe + (retencionesArs === 0 ? 0 : toCents(retencionesArs / 100 / dinero.tc));
  }
  return Number.isSafeInteger(importe) ? { ok: true, importe } : falla(MONEDA_MESSAGES.desborde);
}

/** Valor de libros de lo aplicado a un comprobante y los campos de moneda de su línea (USD: aplicado × TC de libros). */
function valuarCancelado(moneda: MonedaLinea, tcLibros: number, aplicado: number): { ok: true; ars: number; linea: LineaMoneda } | Falla {
  if (moneda === "ARS") return { ok: true, ars: aplicado, linea: { monedaOriginal: "ARS", importeOriginal: aplicado, tc: 1 } };
  const ars = convertirAPesosSeguro(aplicado, tcLibros);
  if (ars === null) return falla(MONEDA_MESSAGES.desborde);
  if (ars <= 0) return falla(MONEDA_MESSAGES.muyChico);
  return { ok: true, ars, linea: { monedaOriginal: "USD", importeOriginal: aplicado, tc: tcLibros } };
}

/** La línea de diferencia de cambio: ganancia al Haber (4.2.1.02), pérdida al Debe (5.4.1.03), siempre en pesos. */
export function lineaDeDiferencia(ganancia: number): { diferencia: Aplicacion["diferencia"]; linea: PropuestaLinea | null } {
  if (ganancia === 0) return { diferencia: null, linea: null };
  const importe = Math.abs(ganancia);
  const lado = ganancia > 0 ? ("ganancia" as const) : ("perdida" as const);
  const codigo = ganancia > 0 ? CUENTAS_SISTEMA.diferenciaDeCambioGanancia : CUENTAS_SISTEMA.diferenciaDeCambioPerdida;
  return {
    diferencia: { importe, lado },
    linea: { rol: "diferencia", codigo, debe: ganancia > 0 ? 0 : importe, haber: ganancia > 0 ? importe : 0, monedaOriginal: "ARS", importeOriginal: importe, tc: 1 },
  };
}

/**
 * Aplica `dinero` a un comprobante. Los cuatro casos (cobranza; el pago es el espejo):
 * - USD cobrado en pesos: aplicado USD = ARS ÷ TC asignado; Debe caja = ARS; Haber Deudores = aplicado × TC del comprobante; diferencia.
 * - USD cobrado en dólares: aplicado = USD; Debe caja = USD × TC (del día); Haber Deudores = USD × TC del comprobante; diferencia.
 * - ARS cobrado en dólares: aplicado ARS = USD × TC asignado; Debe caja (USD) = eso; Haber Deudores = lo mismo; sin diferencia.
 * - ARS cobrado en pesos: aplicado = ARS; sin TC; sin diferencia.
 */
export function aplicarDinero(operacion: Operacion, comprobante: ComprobanteMoneda, dinero: Dinero): { ok: true; data: Aplicacion } | { ok: false; error: string } {
  if (!Number.isSafeInteger(dinero.importe) || dinero.importe <= 0) return falla(MONEDA_MESSAGES.importe);
  const contraparteCodigo = operacion === "cobranza" ? CUENTAS_SISTEMA.deudoresPorVentas : CUENTAS_SISTEMA.proveedores;
  if (comprobante.moneda === "USD") {
    if (!esTcValido(comprobante.tc)) return falla(MONEDA_MESSAGES.tcComprobante);
    if (!esTcValido(dinero.tc)) return falla(MONEDA_MESSAGES.tc);
  }
  const caja = valuarDinero(dinero);
  if (!caja.ok) return caja;
  const enComprobante = dineroEnMonedaDelComprobante(comprobante.moneda, dinero, caja.ars, 0);
  if (!enComprobante.ok) return enComprobante;
  const aplicado = enComprobante.importe;
  if (aplicado <= 0 || caja.ars <= 0) return falla(MONEDA_MESSAGES.muyChico);
  const contra = valuarCancelado(comprobante.moneda, comprobante.tc, aplicado);
  if (!contra.ok) return contra;

  // Cobranza: ganancia si la caja vale más que lo cancelado. Pago: ganancia si se pagó menos.
  const cobranza = operacion === "cobranza";
  const dif = lineaDeDiferencia(cobranza ? caja.ars - contra.ars : contra.ars - caja.ars);
  const lineas: PropuestaLinea[] = [
    { rol: "caja", codigo: null, debe: cobranza ? caja.ars : 0, haber: cobranza ? 0 : caja.ars, ...caja.linea },
    { rol: "contraparte", codigo: contraparteCodigo, debe: cobranza ? 0 : contra.ars, haber: cobranza ? contra.ars : 0, ...contra.linea },
    ...(dif.linea ? [dif.linea] : []),
  ];
  return { ok: true, data: { aplicado, caja: caja.ars, cancelado: contra.ars, diferencia: dif.diferencia, lineas } };
}

// ── Varios comprobantes y retenciones (CC-F6-06a) ────────────────────────────

/**
 * Cuánto representan el dinero y las retenciones en la moneda del comprobante (lo que se propondrá aplicar):
 * la columna «Qué se aplica» de la tabla, con las retenciones al mismo TC asignado. En centavos.
 */
export function convertirDineroAComprobante(moneda: MonedaLinea, dinero: Dinero, retenciones: number = 0): { ok: true; importe: number } | { ok: false; error: string } {
  if (!Number.isSafeInteger(dinero.importe) || dinero.importe <= 0) return falla(MONEDA_MESSAGES.importe);
  if (!Number.isSafeInteger(retenciones) || retenciones < 0) return falla(CANCELACION_MESSAGES.retencion);
  const caja = valuarDinero(dinero);
  if (!caja.ok) return caja;
  const r = dineroEnMonedaDelComprobante(moneda, dinero, caja.ars, retenciones);
  if (!r.ok) return r;
  return r.importe > 0 ? r : falla(MONEDA_MESSAGES.muyChico);
}

/**
 * Tolerancia de redondeo (D2, D3): medio centavo de dólar × TC, redondeado a centavos de pesos como
 * todo importe (ROUND(0,005 × TC; 2)). En centavos de ARS y con aritmética entera. Con TC 1.033,3333 son
 * 517 ($ 5,17). Dado el importe del otro lado, el importe en dólares más cercano siempre la cumple.
 */
export function toleranciaRedondeo(tc: number): number {
  return Number((diezmilesimos(tc) + BigInt(10_000)) / BigInt(20_000));
}

/** TC (hasta 4 decimales) como entero de diezmilésimos. */
const diezmilesimos = (tc: number): bigint => BigInt(Math.round(tc * 10_000));

/** x / d redondeado, mitad lejos del cero (como ROUND de Excel), en enteros. */
function dividirRedondeando(x: bigint, d: bigint): bigint {
  const abs = x < BigInt(0) ? -x : x;
  const q = (abs * BigInt(2) + d) / (d * BigInt(2));
  return x < BigInt(0) ? -q : q;
}

export interface Cancelacion {
  operacion: Operacion;
  /** La moneda de TODOS los comprobantes que se cancelan (D5). */
  moneda: MonedaLinea;
  /** El dinero que entra o sale. `tc`: el «TC asignado» (o el del día, USD con USD). ARS con ARS: no se usa. */
  dinero: Dinero;
  /** Retenciones (sufridas o practicadas), en centavos de ARS. */
  retenciones: readonly number[];
  /** Por comprobante: lo aplicado (centavos de su moneda) y el TC de libros (original o de cierre; ARS: 1). */
  aplicaciones: readonly { aplicado: number; tcLibros: number }[];
}

export interface ResultadoCancelacion {
  /** El lado del dinero. */
  caja: { ars: number } & LineaMoneda;
  /** Una por aplicación, en el mismo orden. */
  cancelados: ({ ars: number } & LineaMoneda)[];
  /** Σ aplicado, en la moneda de los comprobantes. */
  totalAplicado: number;
  /** Lo aplicado (en pesos al TC asignado) menos el dinero y las retenciones: el resto de redondeo, en centavos de ARS. */
  resto: number;
  /** Balancea el asiento: diferencia de cambio (comprobante USD) o resto de redondeo (comprobante ARS). */
  diferencia: Aplicacion["diferencia"];
  lineaDiferencia: PropuestaLinea | null;
}

export const CANCELACION_MESSAGES = {
  sinAplicaciones: "Marcá al menos un comprobante y el importe que se le aplica.",
  retencion: "El importe de cada retención tiene que ser mayor a 0.",
  tcLibrosArs: "Un comprobante en pesos no lleva tipo de cambio.",
  noCoincide: (resto: number, tolerancia: number) =>
    resto > 0
      ? `El dinero más las retenciones no alcanza para lo aplicado: faltan ${formatearPesos(resto)}${tolerancia > 0 ? ` (se admiten hasta ${formatearPesos(tolerancia)} de redondeo)` : ""}.`
      : `El dinero más las retenciones supera lo aplicado: sobran ${formatearPesos(-resto)}${tolerancia > 0 ? ` (se admiten hasta ${formatearPesos(tolerancia)} de redondeo)` : ""}.`,
} as const;

const centavosPositivos = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;

/** El resto: lo aplicado, en pesos al TC asignado, menos el dinero y las retenciones. */
function restoDe(moneda: MonedaLinea, dinero: Dinero, dineroArs: number, retencionesArs: number, totalAplicado: number): number {
  // Comprobante en pesos (D2): saldo exacto − banco en pesos (ya redondeado) − retenciones.
  if (moneda === "ARS") return totalAplicado - dineroArs - retencionesArs;
  // Comprobante en USD (D3): un solo redondeo sobre la cuenta exacta.
  const tc = diezmilesimos(dinero.tc!);
  const enPesos = dinero.moneda === "ARS" ? BigInt(dinero.importe) * BigInt(10_000) : BigInt(dinero.importe) * tc;
  return Number(dividirRedondeando(BigInt(totalAplicado) * tc - enPesos - BigInt(retencionesArs) * BigInt(10_000), BigInt(10_000)));
}

/**
 * Cancela varios comprobantes de UNA moneda con un dinero y retenciones, a partir de los importes
 * aplicados que escribió el usuario. Control (D2, D3): el dinero convertido al TC asignado más las
 * retenciones tiene que coincidir con lo aplicado dentro de `toleranciaRedondeo(TC)` (pesos con pesos:
 * exacto). Recién entonces la diferencia de cambio cierra el asiento: nunca absorbe un error de tipeo.
 */
export function cancelarComprobantes(c: Cancelacion): { ok: true; data: ResultadoCancelacion } | { ok: false; error: string } {
  const { dinero, moneda } = c;
  if (!centavosPositivos(dinero.importe)) return falla(MONEDA_MESSAGES.importe);
  if (c.aplicaciones.length === 0) return falla(CANCELACION_MESSAGES.sinAplicaciones);
  if (!c.retenciones.every(centavosPositivos)) return falla(CANCELACION_MESSAGES.retencion);
  const conTc = moneda === "USD" || dinero.moneda === "USD";
  if (conTc && !esTcValido(dinero.tc)) return falla(MONEDA_MESSAGES.tc);
  const caja = valuarDinero(dinero);
  if (!caja.ok) return caja;
  if (caja.ars <= 0) return falla(MONEDA_MESSAGES.muyChico);

  const cancelados: ResultadoCancelacion["cancelados"] = [];
  let totalAplicado = 0;
  for (const a of c.aplicaciones) {
    if (!centavosPositivos(a.aplicado)) return falla(MONEDA_MESSAGES.importe);
    if (moneda === "USD" && !esTcValido(a.tcLibros)) return falla(MONEDA_MESSAGES.tcComprobante);
    if (moneda === "ARS" && a.tcLibros !== 1) return falla(CANCELACION_MESSAGES.tcLibrosArs);
    const v = valuarCancelado(moneda, a.tcLibros, a.aplicado);
    if (!v.ok) return v;
    cancelados.push({ ars: v.ars, ...v.linea });
    totalAplicado += a.aplicado;
  }
  const retenciones = c.retenciones.reduce((s, x) => s + x, 0);
  const cancelado = cancelados.reduce((s, x) => s + x.ars, 0);
  if (![totalAplicado, retenciones, cancelado, caja.ars + retenciones].every(Number.isSafeInteger)) return falla(MONEDA_MESSAGES.desborde);

  const resto = restoDe(moneda, dinero, caja.ars, retenciones, totalAplicado);
  const tolerancia = conTc ? toleranciaRedondeo(dinero.tc!) : 0;
  if (Math.abs(resto) > tolerancia) return falla(CANCELACION_MESSAGES.noCoincide(resto, tolerancia));

  const valor = caja.ars + retenciones;
  const dif = lineaDeDiferencia(c.operacion === "cobranza" ? valor - cancelado : cancelado - valor);
  return { ok: true, data: { caja: { ars: caja.ars, ...caja.linea }, cancelados, totalAplicado, resto, diferencia: dif.diferencia, lineaDiferencia: dif.linea } };
}
