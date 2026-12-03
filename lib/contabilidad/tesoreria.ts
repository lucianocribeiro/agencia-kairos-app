/**
 * Tesorería · base contable (CC-F6-06a). Puro y client-safe: el armado de los asientos de Tesorería.
 * Sin I/O: no lee Airtable, no llama a guardarAsiento y ningún flujo lo usa todavía (rutas y pantallas
 * son un paso posterior).
 *
 *   Cobranza            Debe Caja y Bancos (dinero) · Debe retenciones sufridas
 *                       Haber Deudores por ventas (una línea por comprobante, con Cliente)
 *   Pago a proveedores  Debe Proveedores (una por comprobante, con Proveedor) o Tarjetas
 *                       Haber Caja y Bancos (dinero) · Haber retenciones practicadas
 *   Otros               las líneas que escribe el usuario; el ÚNICO lugar (con la transferencia) del rubro 6
 *   Transferencia       Debe destino · Haber origen; entre pesos y dólares, compra o venta de dólares
 *   Diferencia de cambio (4.2.1.02 / 5.4.1.03, en pesos) cierra el asiento cuando corresponde.
 *
 * Los cuatro casos de moneda, la tolerancia de redondeo y las fórmulas viven en `moneda.ts`. Todo asiento
 * que se devuelve pasó `validarAsiento` (se corre acá) con origen Tesorería. Nunca se inventa una cuenta.
 */
import { isIsoDate } from "@/lib/horas/dates";

import { validarAplicaciones, type ComprobanteAplicable, type FilaAplicacion } from "./aplicaciones";
import {
  claseDeLineas,
  convertirAPesosSeguro,
  formatearPesos,
  validarAsiento,
  type ClaseAsiento,
  type CuentaContable,
  type Linea,
  type MonedaLinea,
  type Origen,
  type ReglaAsiento,
  type TipoTesoreria,
} from "./asientos";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { cancelarComprobantes, lineaDeDiferencia, toleranciaRedondeo, type Operacion, type PropuestaLinea, type ResultadoCancelacion } from "./moneda";
import { rubroDe } from "./plan-de-cuentas";
import { esTcValido } from "./tipo-cambio";

/** Las cuentas particulares de los socios que están en el rubro 6: la contrapartida posible de la Caja B. */
const particularesNoDocumentadas = (): string[] => Object.values(CUENTAS_SISTEMA.cuentasParticularesSocios).flatMap((codigos) => codigos.filter((c) => rubroDe(c) === 6));

export const TESORERIA_CONTABLE_MESSAGES = {
  fecha: "La fecha no es válida.",
  cuentaNoExiste: "La cuenta elegida no existe en el Plan de cuentas.",
  cuentaSistemaFalta: (codigo: string) => `Falta la cuenta ${codigo} en el Plan de cuentas.`,
  cuentaSistemaRepetida: (codigo: string) => `El código ${codigo} está repetido en el Plan de cuentas.`,
  cajaYBancos: (codigo: string) => `La cuenta ${codigo} no es de Caja y Bancos.`,
  retencionSufrida: (codigo: string) => `La cuenta ${codigo} no es de retenciones sufridas.`,
  retencionPracticada: (codigo: string) => `La cuenta ${codigo} no es de retenciones practicadas.`,
  cliente: "Elegí el cliente de la cobranza.",
  proveedor: "Elegí el proveedor del pago.",
  soloVentas: "Una cobranza cancela ventas.",
  soloCompras: "Un pago cancela compras.",
  otroCliente: "Hay una venta de otro cliente.",
  otroProveedor: "Hay una compra de otro proveedor.",
  otraDeuda: (codigo: string) => `Hay una compra que no quedó pendiente en la cuenta ${codigo}.`,
  concepto: "Escribí el concepto del movimiento.",
  importe: "El importe tiene que ser mayor a 0.",
  tcLinea: "Una línea en dólares necesita un tipo de cambio mayor a 0 y con hasta 4 decimales.",
  tcLineaArs: "Una línea en pesos no lleva tipo de cambio.",
  desborde: "El importe convertido a pesos es demasiado grande para registrarse.",
  mismaCuenta: "La cuenta de origen y la de destino tienen que ser distintas.",
  noEsActivo: (codigo: string) => `La cuenta ${codigo} no es de activo: una transferencia va entre cuentas propias. Cargalo como «Otros».`,
  cajaBDesdeBanco: () =>
    `La Caja B no puede recibir fondos de un banco ni de una cuenta documentada. Si el dinero sale de la cuenta bancaria de un socio, la contrapartida es su cuenta particular no documentada (${particularesNoDocumentadas().join(" o ")}).`,
  mismaMonedaImporte: "En una transferencia en la misma moneda, el importe de origen y el de destino son iguales.",
  mismaMonedaTc: "Una transferencia en la misma moneda no pide tipo de cambio.",
  tcOperacion: "Entre pesos y dólares falta el tipo de cambio de la operación (mayor a 0 y con hasta 4 decimales).",
  faltaValorLibros: "Falta el valor contable de los dólares y su tipo de cambio de referencia.",
  sinValorLibros: "Una transferencia en pesos no lleva valor contable en dólares.",
  tcLibros: "El tipo de cambio de referencia de los dólares no es válido (mayor a 0 y con hasta 4 decimales).",
  valorLibros: (valor: number, esperado: number) =>
    `El valor contable de los dólares (${formatearPesos(valor)}) no coincide con los dólares por su tipo de cambio de referencia (${formatearPesos(esperado)}): no se puede registrar.`,
  noCoincideCambio: (pesos: number, convertido: number, tolerancia: number) =>
    `Los pesos (${formatearPesos(pesos)}) no coinciden con los dólares al tipo de cambio de la operación (${formatearPesos(convertido)}); se admiten hasta ${formatearPesos(tolerancia)} de redondeo.`,
} as const;

const M = TESORERIA_CONTABLE_MESSAGES;

export interface AsientoTesoreria {
  origen: Origen;
  /** AAAA-MM-DD: la fecha del movimiento. */
  fecha: string;
  concepto: string;
  clase: ClaseAsiento;
  lineas: Linea[];
}

export type FallaTesoreria = { ok: false; error: string; regla?: ReglaAsiento; linea?: number };
const fail = (error: string): FallaTesoreria => ({ ok: false, error });

const SIN_LINKS = { unidadNegocio: null, proyecto: null, cliente: null, proveedor: null };
type LineaSinOrden = Omit<Linea, "orden">;

const conDetalle = (...partes: (string | undefined)[]) => partes.map((p) => p?.trim()).filter(Boolean).join(" · ");

/** La cuenta del sistema por código exacto (fail-closed si falta o está repetida). */
function cuentaSistema(cuentas: readonly CuentaContable[], codigo: string): CuentaContable | string {
  const iguales = cuentas.filter((c) => c.codigo === codigo);
  if (iguales.length === 0) return M.cuentaSistemaFalta(codigo);
  if (iguales.length > 1) return M.cuentaSistemaRepetida(codigo);
  return iguales[0];
}

/** Numera las líneas, corre validarAsiento con origen Tesorería y arma el asiento. */
function cerrar(tipoTesoreria: TipoTesoreria, fecha: string, concepto: string, propuestas: readonly LineaSinOrden[], cuentas: readonly CuentaContable[]): { ok: true; asiento: AsientoTesoreria } | FallaTesoreria {
  const origen: Origen = { origen: "Tesorería", tipoTesoreria };
  const lineas: Linea[] = propuestas.map((l, i) => ({ ...l, orden: i + 1 }));
  const v = validarAsiento(lineas, origen, cuentas);
  if (!v.ok) return { ok: false, error: v.error, regla: v.regla, ...(v.linea ? { linea: v.linea } : {}) };
  return { ok: true, asiento: { origen, fecha, concepto, clase: claseDeLineas(lineas, cuentas), lineas } };
}

/** La línea de diferencia de cambio resuelta a su cuenta del Plan (o el error si falta). */
function resolverDiferencia(linea: PropuestaLinea | null, cuentas: readonly CuentaContable[]): LineaSinOrden[] | string {
  if (!linea) return [];
  const c = cuentaSistema(cuentas, linea.codigo!);
  if (typeof c === "string") return c;
  const { debe, haber, monedaOriginal, importeOriginal, tc } = linea;
  return [{ cuenta: c.id, debe, haber, monedaOriginal, importeOriginal, tc, ...SIN_LINKS }];
}

// ── Cobranza y pago ──────────────────────────────────────────────────────────

/** El dinero del movimiento: la cuenta de Caja y Bancos y el importe en SU moneda. */
export interface CajaMovimiento {
  cuenta: string;
  moneda: MonedaLinea;
  /** Centavos de `moneda`. */
  importe: number;
}

export interface Retencion {
  cuenta: string;
  /** Centavos de ARS (las retenciones son siempre en pesos). */
  importe: number;
}

export interface ComprobanteACancelar extends ComprobanteAplicable {
  /** Venta: ID del Cliente. Compra: ID del Proveedor. */
  tercero: string | null;
  /** TC de libros de lo que se cancela: el del comprobante o el del último cierre posterior a su fecha (ARS: 1). */
  tcLibros: number;
  /** Solo compras: ID (Plan de cuentas) de la cuenta donde quedó pendiente (su Forma de pago). */
  formaDePago?: string | null;
}

interface MovimientoConComprobantes {
  fecha: string;
  caja: CajaMovimiento;
  /** «TC asignado» (USD con USD: el del día). Pesos con pesos: null. */
  tcAsignado: number | null;
  retenciones: readonly Retencion[];
  comprobantes: readonly ComprobanteACancelar[];
  /** Lo que el usuario aplica a cada comprobante, en centavos de la moneda del comprobante. */
  importes: readonly { id: string; importe: number }[];
  detalle?: string;
}

export interface CobranzaParaAsiento extends MovimientoConComprobantes {
  cliente: { id: string; nombre: string };
}

export interface PagoParaAsiento extends MovimientoConComprobantes {
  /** Pago a un proveedor (cuenta Proveedores) o del resumen de una tarjeta (cuenta Tarjetas). */
  contraparte: { tipo: "proveedor"; id: string; nombre: string } | { tipo: "tarjeta" };
}

export type ResultadoAsientoConAplicaciones =
  | { ok: true; asiento: AsientoTesoreria; aplicaciones: FilaAplicacion[]; resto: number; diferencia: ResultadoCancelacion["diferencia"] }
  | FallaTesoreria;

function armarCancelacion(
  operacion: Operacion,
  m: MovimientoConComprobantes,
  contra: { codigo: string; cliente: string | null; proveedor: (c: ComprobanteACancelar) => string | null; comprobante: (c: ComprobanteACancelar, cuenta: string) => string | null },
  concepto: string,
  cuentas: readonly CuentaContable[],
): ResultadoAsientoConAplicaciones {
  const cobranza = operacion === "cobranza";
  if (!isIsoDate(m.fecha)) return fail(M.fecha);

  const caja = cuentas.find((c) => c.id === m.caja.cuenta);
  if (!caja) return fail(M.cuentaNoExiste);
  if (!caja.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo)) return fail(M.cajaYBancos(caja.codigo));
  const permitidas: readonly string[] = cobranza ? CUENTAS_SISTEMA.retencionesSufridasCobranzas : CUENTAS_SISTEMA.retencionesPracticadasPagos;
  for (const r of m.retenciones) {
    const c = cuentas.find((x) => x.id === r.cuenta);
    if (!c) return fail(M.cuentaNoExiste);
    if (!permitidas.includes(c.codigo)) return fail(cobranza ? M.retencionSufrida(c.codigo) : M.retencionPracticada(c.codigo));
  }
  const contraparte = cuentaSistema(cuentas, contra.codigo);
  if (typeof contraparte === "string") return fail(contraparte);

  const aplicaciones = validarAplicaciones(m.comprobantes, m.importes);
  if (!aplicaciones.ok) return fail(aplicaciones.error);
  if (aplicaciones.tipo !== (cobranza ? "venta" : "compra")) return fail(cobranza ? M.soloVentas : M.soloCompras);
  const elegidos = aplicaciones.filas.map((f) => m.comprobantes.find((c) => c.id === f.id)!);
  for (const c of elegidos) {
    const mal = contra.comprobante(c, contraparte.id);
    if (mal) return fail(mal);
  }

  const r = cancelarComprobantes({
    operacion,
    moneda: aplicaciones.moneda,
    dinero: { moneda: m.caja.moneda, importe: m.caja.importe, tc: m.tcAsignado },
    retenciones: m.retenciones.map((x) => x.importe),
    aplicaciones: aplicaciones.filas.map((f, i) => ({ aplicado: f.importe, tcLibros: elegidos[i].tcLibros })),
  });
  if (!r.ok) return fail(r.error);
  const { data } = r;
  const diferencia = resolverDiferencia(data.lineaDiferencia, cuentas);
  if (typeof diferencia === "string") return fail(diferencia);

  /** El dinero y las retenciones van del lado `dinero`; la contraparte, del otro. */
  const lados = (importe: number, delDinero: boolean) => {
    const enDebe = delDinero === cobranza;
    return { debe: enDebe ? importe : 0, haber: enDebe ? 0 : importe };
  };
  const { ars: cajaArs, ...cajaMoneda } = data.caja;
  const dinero: LineaSinOrden[] = [
    { cuenta: caja.id, ...lados(cajaArs, true), ...cajaMoneda, ...SIN_LINKS },
    ...m.retenciones.map((x) => ({ cuenta: x.cuenta, ...lados(x.importe, true), monedaOriginal: "ARS" as const, importeOriginal: x.importe, tc: 1, ...SIN_LINKS })),
  ];
  const cancelado: LineaSinOrden[] = data.cancelados.map(({ ars, ...moneda }, i) => ({
    cuenta: contraparte.id,
    ...lados(ars, false),
    ...moneda,
    ...SIN_LINKS,
    cliente: contra.cliente,
    proveedor: contra.proveedor(elegidos[i]),
  }));
  const cerrado = cerrar(cobranza ? "Cobranza" : "PagoAProveedores", m.fecha, concepto, [...(cobranza ? [...dinero, ...cancelado] : [...cancelado, ...dinero]), ...diferencia], cuentas);
  if (!cerrado.ok) return cerrado;
  return {
    ok: true,
    asiento: cerrado.asiento,
    aplicaciones: aplicaciones.filas.map(({ venta, compra, importe }) => ({ venta, compra, importe })),
    resto: data.resto,
    diferencia: data.diferencia,
  };
}

/** El asiento de una cobranza (con las filas de Aplicaciones que le corresponden). */
export function armarAsientoCobranza(c: CobranzaParaAsiento, cuentas: readonly CuentaContable[]): ResultadoAsientoConAplicaciones {
  if (!c.cliente.id) return fail(M.cliente);
  return armarCancelacion(
    "cobranza",
    c,
    { codigo: CUENTAS_SISTEMA.deudoresPorVentas, cliente: c.cliente.id, proveedor: () => null, comprobante: (v) => (v.tercero === c.cliente.id ? null : M.otroCliente) },
    conDetalle("Cobranza", c.cliente.nombre, c.detalle),
    cuentas,
  );
}

/** El asiento de un pago a un proveedor o del resumen de una tarjeta. */
export function armarAsientoPago(p: PagoParaAsiento, cuentas: readonly CuentaContable[]): ResultadoAsientoConAplicaciones {
  const proveedor = p.contraparte.tipo === "proveedor" ? p.contraparte : null;
  if (proveedor && !proveedor.id) return fail(M.proveedor);
  const codigo = proveedor ? CUENTAS_SISTEMA.proveedores : CUENTAS_SISTEMA.tarjetasDeCreditoAPagar;
  return armarCancelacion(
    "pago",
    p,
    {
      codigo,
      cliente: null,
      // Regla 8: Proveedor en las líneas de Proveedores. Las de Tarjetas van sin Proveedor, como en la compra.
      proveedor: () => proveedor?.id ?? null,
      comprobante: (c, cuenta) => (proveedor && c.tercero !== proveedor.id ? M.otroProveedor : c.formaDePago !== cuenta ? M.otraDeuda(codigo) : null),
    },
    proveedor ? conDetalle("Pago a proveedores", proveedor.nombre, p.detalle) : conDetalle("Pago de tarjeta de crédito", p.detalle),
    cuentas,
  );
}

// ── Otros ────────────────────────────────────────────────────────────────────

export interface LineaManual {
  cuenta: string;
  lado: "debe" | "haber";
  moneda: MonedaLinea;
  /** Centavos de `moneda`. */
  importe: number;
  /** USD: obligatorio. ARS: null (o 1). */
  tc: number | null;
  unidadNegocio?: string | null;
  proyecto?: string | null;
  cliente?: string | null;
  proveedor?: string | null;
}

export interface OtrosParaAsiento {
  fecha: string;
  concepto: string;
  lineas: readonly LineaManual[];
}

/**
 * El asiento manual de un movimiento «Otros»: las líneas del usuario, con Debe/Haber en pesos =
 * ROUND(original × TC; 2). Las reglas (balance, rubro 6 cerrado, UN, Proyecto, Cliente, Proveedor) son
 * las de `validarAsiento`. No agrega ni corrige líneas.
 */
export function armarAsientoOtros(o: OtrosParaAsiento, cuentas: readonly CuentaContable[]): { ok: true; asiento: AsientoTesoreria } | FallaTesoreria {
  if (!isIsoDate(o.fecha)) return fail(M.fecha);
  if (!o.concepto.trim()) return fail(M.concepto);
  const lineas: LineaSinOrden[] = [];
  for (const [i, l] of o.lineas.entries()) {
    const enLinea = (error: string): FallaTesoreria => ({ ok: false, error: `Línea ${i + 1}: ${error.charAt(0).toLowerCase()}${error.slice(1)}`, linea: i + 1 });
    if (!Number.isSafeInteger(l.importe) || l.importe <= 0) return enLinea(M.importe);
    if (l.moneda === "ARS" && l.tc !== null && l.tc !== 1) return enLinea(M.tcLineaArs);
    if (l.moneda === "USD" && !esTcValido(l.tc)) return enLinea(M.tcLinea);
    const tc = l.moneda === "ARS" ? 1 : l.tc!;
    const pesos = l.moneda === "ARS" ? l.importe : convertirAPesosSeguro(l.importe, tc);
    if (pesos === null) return enLinea(M.desborde);
    lineas.push({
      cuenta: l.cuenta,
      debe: l.lado === "debe" ? pesos : 0,
      haber: l.lado === "haber" ? pesos : 0,
      monedaOriginal: l.moneda,
      importeOriginal: l.importe,
      tc,
      unidadNegocio: l.unidadNegocio ?? null,
      proyecto: l.proyecto ?? null,
      cliente: l.cliente ?? null,
      proveedor: l.proveedor ?? null,
    });
  }
  return cerrar("Otros", o.fecha, conDetalle("Otros", o.concepto), lineas, cuentas);
}

// ── Transferencia y compra o venta de dólares ───────────────────────────────

export interface PataTransferencia {
  cuenta: string;
  moneda: MonedaLinea;
  /** Centavos de `moneda`. */
  importe: number;
}

export interface TransferenciaParaAsiento {
  fecha: string;
  origen: PataTransferencia;
  destino: PataTransferencia;
  /** TC de la operación: solo entre pesos y dólares. */
  tc: number | null;
  /**
   * Obligatorio si hay dólares (D4): el valor contable en pesos (centavos) de los dólares que se mueven y
   * el TC de referencia (el original o el del cierre). Tienen que coincidir: valor = ROUND(USD × TC).
   * Cómo se calculan se decide con las rutas.
   */
  libros: { valor: number; tc: number } | null;
  detalle?: string;
}

const esActivo = (codigo: string) => rubroDe(codigo) === 1 || codigo.startsWith("6.1.");

/**
 * Una transferencia entre cuentas propias, un solo asiento: Debe destino, Haber origen.
 * - Pesos a pesos: el mismo importe, sin TC.
 * - Dólares a dólares: el mismo importe, las dos líneas al TC de referencia; sin diferencia.
 * - Pesos a dólares (compra) o dólares a pesos (venta): la línea en dólares va al TC de referencia (su
 *   valor contable), la de pesos por los pesos que se movieron, y la diferencia a diferencia de cambio.
 *   Los pesos tienen que coincidir con los dólares al TC de la operación dentro de la tolerancia (D3).
 * - Caja B: solo recibe de otra cuenta del rubro 6; desde la cuenta bancaria de un socio, contra su cuenta
 *   particular no documentada (la única contrapartida que puede no ser de activo).
 */
export function armarAsientoTransferencia(t: TransferenciaParaAsiento, cuentas: readonly CuentaContable[]): { ok: true; asiento: AsientoTesoreria; diferencia: ResultadoCancelacion["diferencia"] } | FallaTesoreria {
  if (!isIsoDate(t.fecha)) return fail(M.fecha);
  const origen = cuentas.find((c) => c.id === t.origen.cuenta);
  const destino = cuentas.find((c) => c.id === t.destino.cuenta);
  if (!origen || !destino) return fail(M.cuentaNoExiste);
  if (origen.id === destino.id) return fail(M.mismaCuenta);
  const aCajaB = destino.codigo === CUENTAS_SISTEMA.cajaB;
  if (aCajaB && rubroDe(origen.codigo) !== 6) return fail(M.cajaBDesdeBanco());
  if (!esActivo(destino.codigo)) return fail(M.noEsActivo(destino.codigo));
  if (!esActivo(origen.codigo) && !(aCajaB && particularesNoDocumentadas().includes(origen.codigo))) return fail(M.noEsActivo(origen.codigo));
  for (const p of [t.origen, t.destino]) if (!Number.isSafeInteger(p.importe) || p.importe <= 0) return fail(M.importe);

  const mismaMoneda = t.origen.moneda === t.destino.moneda;
  const hayDolares = t.origen.moneda === "USD" || t.destino.moneda === "USD";
  if (mismaMoneda && t.origen.importe !== t.destino.importe) return fail(M.mismaMonedaImporte);
  if (mismaMoneda && t.tc !== null) return fail(M.mismaMonedaTc);
  if (!mismaMoneda && !esTcValido(t.tc)) return fail(M.tcOperacion);
  if (!hayDolares && t.libros !== null) return fail(M.sinValorLibros);

  const usd = t.destino.moneda === "USD" ? t.destino.importe : t.origen.importe;
  let valorUsd = 0;
  if (hayDolares) {
    if (t.libros === null) return fail(M.faltaValorLibros);
    if (!esTcValido(t.libros.tc)) return fail(M.tcLibros);
    const esperado = convertirAPesosSeguro(usd, t.libros.tc);
    if (esperado === null) return fail(M.desborde);
    // Regla 7: la línea en dólares vale USD × TC. Un valor contable que no sale de ese TC no se puede escribir.
    if (t.libros.valor !== esperado) return fail(M.valorLibros(t.libros.valor, esperado));
    valorUsd = esperado;
  }
  if (!mismaMoneda) {
    const pesos = t.destino.moneda === "ARS" ? t.destino.importe : t.origen.importe;
    const convertido = convertirAPesosSeguro(usd, t.tc!);
    if (convertido === null) return fail(M.desborde);
    const tolerancia = toleranciaRedondeo(t.tc!);
    if (Math.abs(pesos - convertido) > tolerancia) return fail(M.noCoincideCambio(pesos, convertido, tolerancia));
  }

  const pata = (p: PataTransferencia, lado: "debe" | "haber"): LineaSinOrden => {
    const pesos = p.moneda === "ARS" ? p.importe : valorUsd;
    return { cuenta: p.cuenta, debe: lado === "debe" ? pesos : 0, haber: lado === "haber" ? pesos : 0, monedaOriginal: p.moneda, importeOriginal: p.importe, tc: p.moneda === "ARS" ? 1 : t.libros!.tc, ...SIN_LINKS };
  };
  const debe = pata(t.destino, "debe");
  const haber = pata(t.origen, "haber");
  // Lo que entra vale más que lo que sale → ganancia.
  const dif = lineaDeDiferencia(debe.debe - haber.haber);
  const diferencia = resolverDiferencia(dif.linea, cuentas);
  if (typeof diferencia === "string") return fail(diferencia);
  const nombre = mismaMoneda ? "Transferencia" : t.destino.moneda === "USD" ? "Compra de dólares" : "Venta de dólares";
  const cerrado = cerrar("Otros", t.fecha, conDetalle(nombre, `${origen.codigo} → ${destino.codigo}`, t.detalle), [debe, haber, ...diferencia], cuentas);
  return cerrado.ok ? { ok: true, asiento: cerrado.asiento, diferencia: dif.diferencia } : cerrado;
}
