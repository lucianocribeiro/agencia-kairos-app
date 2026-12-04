/**
 * Formulario de cobranza (CC-F6-06c2). Puro y client-safe: del estado del formulario a los errores de cada
 * campo, la vista previa del asiento (con `armarAsientoCobranza`, el mismo armador que usa el servidor), el
 * cuerpo del POST y la clasificación de la respuesta. Sin I/O: lo usa components/tesoreria/operacion-contable.tsx.
 *
 * La vista previa es informativa: el servidor (lib/contabilidad/server/cobranzas.ts) vuelve a validar todo
 * contra lo que hay al momento de guardar.
 */
import { isIsoDate } from "@/lib/horas/dates";
import { formatNumber, numberInputError, parseNumberInput } from "@/lib/format";
import { toCents } from "@/lib/ventas-compras/money";

import { esImporteGuardado } from "./aplicaciones";
import type { CuentaContable, MonedaLinea } from "./asientos";
import { MAX_DESCRIPCION, MAX_RETENCIONES_POR_COBRANZA, MAX_VENTAS_POR_COBRANZA, porVenta, type CobranzaRegistrada, type VentaCobrable } from "./cobranzas";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { convertirDineroAComprobante } from "./moneda";
import { armarAsientoCobranza, TESORERIA_CONTABLE_MESSAGES } from "./tesoreria";
import { esTcValido } from "./tipo-cambio";

/** Una cuenta del Plan con su nombre (la lista que manda la página de Tesorería). */
export interface CuentaPlan extends CuentaContable {
  nombre: string;
}

export interface RetencionForm {
  /** Clave local de la fila (no viaja al servidor). */
  key: string;
  cuentaId: string;
  importe: string;
}

/** Estado del formulario: todo texto, tal como lo tipea el usuario. */
export interface FormCobranza {
  fecha: string;
  clienteId: string;
  /** Ventas marcadas → importe aplicado tipeado (texto es-AR). */
  marcadas: Record<string, string>;
  cuentaId: string;
  importe: string;
  /** true cuando el usuario escribió el importe cobrado: desde ahí nunca se sugiere encima. */
  importeTocado: boolean;
  tc: string;
  retenciones: RetencionForm[];
  descripcion: string;
}

export const formVacio = (fecha: string, clienteId = ""): FormCobranza => ({
  fecha,
  clienteId,
  marcadas: {},
  cuentaId: "",
  importe: "",
  importeTocado: false,
  tc: "",
  retenciones: [],
  descripcion: "",
});

export const COBRANZA_FORM_MESSAGES = {
  fecha: "Elegí una fecha válida.",
  cliente: "Elegí el cliente.",
  sinVentas: "Marcá al menos una venta.",
  importeVacio: "Ingresá el importe.",
  importeFormato: "No es un importe válido (ej.: 1.234,56).",
  importeCero: "Tiene que ser mayor a 0.",
  importeDecimales: "Hasta 2 decimales.",
  superaSaldo: (saldo: string) => `Supera el saldo pendiente (${saldo}).`,
  cuenta: "Elegí la cuenta de Caja y Bancos.",
  cuentaNoCaja: "Esa cuenta no es de Caja y Bancos (1.1.1, imputable, activa, en pesos o en dólares).",
  tcVacio: "Ingresá el TC del día.",
  tc: "El TC tiene que ser mayor a 0 y tener hasta 4 decimales.",
  retencionCuenta: "Elegí la cuenta de la retención.",
  descripcion: `La descripción no puede superar los ${MAX_DESCRIPCION} caracteres.`,
  monedas: "Una cobranza cancela comprobantes de una sola moneda",
  topeVentas: `Hasta ${MAX_VENTAS_POR_COBRANZA} ventas por cobranza: registrá el resto en otra cobranza.`,
  topeRetenciones: `Hasta ${MAX_RETENCIONES_POR_COBRANZA} retenciones por cobranza.`,
  bloqueada: "Este cliente tiene una cobranza incompleta: no se le puede cobrar hasta repararla.",
  vistaIncompleta: "Completá el cliente, las ventas, la cuenta, el importe cobrado y el TC (si hay dólares) para ver el asiento.",
} as const;

const M = COBRANZA_FORM_MESSAGES;

// ── Formato ─────────────────────────────────────────────────────────────────

/** 123456 → «1.234,56» (texto es-AR, el formato que acepta el servidor). */
export const centavosATexto = (centavos: number): string => formatNumber(centavos / 100, { decimals: 2 });

/** 123456, USD → «US$ 1.234,56»; ARS → «$ 1.234,56». */
export const conMoneda = (centavos: number, moneda: MonedaLinea): string => `${moneda === "USD" ? "US$" : "$"} ${centavosATexto(centavos)}`;

/** 1033.3333 → «1.033,3333». */
export const tcATexto = (tc: number): string => formatNumber(tc, { maxDecimals: 4 });

export const etiquetaCuenta = (c: Pick<CuentaPlan, "codigo" | "nombre">): string => `${c.codigo} ${c.nombre}`.trim();

// ── Lectura de lo tipeado ───────────────────────────────────────────────────

export type Lectura<T> = { ok: true; valor: T } | { ok: false; error: string };

/** Texto es-AR → centavos mayores a 0 con hasta 2 decimales. */
export function leerImporte(texto: string): Lectura<number> {
  const t = texto.trim();
  if (!t) return { ok: false, error: M.importeVacio };
  const n = parseNumberInput(t);
  if (n === null) return { ok: false, error: numberInputError(M.importeFormato, t) };
  if (n <= 0) return { ok: false, error: M.importeCero };
  if (!esImporteGuardado(n)) return { ok: false, error: M.importeDecimales };
  return { ok: true, valor: toCents(n) };
}

/** Texto es-AR → TC mayor a 0 con hasta 4 decimales. */
export function leerTc(texto: string): Lectura<number> {
  const t = texto.trim();
  if (!t) return { ok: false, error: M.tcVacio };
  const n = parseNumberInput(t);
  if (n === null) return { ok: false, error: numberInputError(M.tc, t) };
  return esTcValido(n) ? { ok: true, valor: n } : { ok: false, error: M.tc };
}

// ── Listas de cuentas ───────────────────────────────────────────────────────

export type CuentaCaja = CuentaPlan & { moneda: MonedaLinea };

/** Caja y Bancos: 1.1.1.xx, imputable, Activa, en pesos o en dólares (la Caja B es rubro 6: no entra). */
export const cuentasCaja = (plan: readonly CuentaPlan[]): CuentaCaja[] =>
  plan
    .filter((c): c is CuentaCaja => c.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo) && c.imputable && c.estado === "Activa" && (c.moneda === "ARS" || c.moneda === "USD"))
    .sort((a, b) => a.codigo.localeCompare(b.codigo, "es", { numeric: true }));

/** Las cuatro cuentas de retenciones sufridas, en el orden de CUENTAS_SISTEMA: las que estén en el Plan, imputables, Activas y en pesos. */
export const cuentasRetencion = (plan: readonly CuentaPlan[]): CuentaPlan[] =>
  CUENTAS_SISTEMA.retencionesSufridasCobranzas.flatMap((codigo) => plan.filter((c) => c.codigo === codigo && c.imputable && c.estado === "Activa" && c.moneda === "ARS"));

// ── Evaluación ──────────────────────────────────────────────────────────────

export type Caso = "USD/ARS" | "USD/USD" | "ARS/USD" | "ARS/ARS";

export interface LineaVista {
  orden: number;
  rol: "caja" | "retencion" | "deudores" | "diferencia" | "otra";
  cuenta: string;
  /** Deudores: el cliente y el comprobante. */
  cliente: string | null;
  comprobante: string | null;
  monedaOriginal: MonedaLinea;
  importeOriginal: number;
  tc: number;
  debe: number;
  haber: number;
}

export type VistaPrevia =
  | { estado: "incompleta"; mensaje: string }
  | { estado: "rechazada"; mensaje: string }
  | { estado: "ok"; lineas: LineaVista[]; debe: number; haber: number; diferencia: CobranzaRegistrada["diferencia"] };

export interface CuerpoCobranza {
  requestId: string;
  fecha: string;
  clienteId: string;
  cuentaId: string;
  importe: string;
  tcAsignado?: string;
  aplicaciones: { ventaId: string; importe: string }[];
  retenciones?: { cuentaId: string; importe: string }[];
  descripcion?: string;
}

export interface ErroresCobranza {
  fecha?: string;
  cliente?: string;
  cuenta?: string;
  importe?: string;
  tc?: string;
  descripcion?: string;
  ventas: Record<string, string>;
  retenciones: Record<string, { cuenta?: string; importe?: string }>;
}

export interface Evaluacion {
  /** Moneda de las ventas marcadas (null sin marcar). */
  monedaVentas: MonedaLinea | null;
  /** Moneda del dinero: la de la cuenta de Caja y Bancos (null sin cuenta). */
  monedaDinero: MonedaLinea | null;
  caso: Caso | null;
  /** Hay dólares (cuenta USD o alguna venta marcada en USD): el TC es obligatorio. */
  conTc: boolean;
  /** El importe cobrado que muestra el campo (sugerido si no lo tocó, pesos con pesos). */
  importeMostrado: string;
  /** Σ aplicado válido, en la moneda de las ventas (centavos). */
  totalAplicado: number;
  /** Σ retenciones válidas (centavos de ARS). */
  totalRetenciones: number;
  explicacionTc: string | null;
  errores: ErroresCobranza;
  /** Lo que falta para poder registrar, en palabras (vacío = se puede). */
  faltan: string[];
  vista: VistaPrevia;
  /** Sin requestId: lo agrega quien envía. null si no se puede registrar. */
  cuerpo: Omit<CuerpoCobranza, "requestId"> | null;
}

export interface ContextoCobranza {
  cliente: { id: string; nombre: string } | null;
  ventas: readonly VentaCobrable[];
  plan: readonly CuentaPlan[];
  /** Cobranzas incompletas del Cliente: no se registra. */
  bloqueada: boolean;
}

const leerOk = <T>(l: Lectura<T>): T | null => (l.ok ? l.valor : null);

function explicar(caso: Caso, n: number, dinero: number | null, tc: number | null, retenciones: number, totalAplicado: number): string {
  const facturas = n === 1 ? "la factura" : "las facturas";
  const conRet = retenciones > 0;
  if (caso === "USD/ARS") {
    const base = `Factura en dólares cobrada en pesos: se aplican los pesos cobrados${conRet ? " más las retenciones" : ""} ÷ TC.`;
    if (dinero === null || tc === null) return base;
    const r = convertirDineroAComprobante("USD", { moneda: "ARS", importe: dinero, tc }, retenciones);
    if (!r.ok) return base;
    return `${base} Se aplican ${conMoneda(r.importe, "USD")} a ${facturas}: ${conMoneda(dinero + retenciones, "ARS")} ÷ ${tcATexto(tc)}.`;
  }
  if (caso === "USD/USD") {
    const base = `Factura en dólares cobrada en dólares: se aplican los dólares cobrados${conRet ? " (más las retenciones ÷ TC)" : ""}. El TC del día valúa los dólares en pesos para el asiento.`;
    if (dinero === null || tc === null) return base;
    const r = convertirDineroAComprobante("USD", { moneda: "USD", importe: dinero, tc }, retenciones);
    return r.ok ? `${base} Se aplican ${conMoneda(r.importe, "USD")} a ${facturas}.` : base;
  }
  if (caso === "ARS/USD") {
    const base = `Factura en pesos cobrada en dólares: se aplican los dólares × TC en pesos${conRet ? " (más las retenciones)" : ""}.`;
    if (dinero === null || tc === null) return base;
    const r = convertirDineroAComprobante("ARS", { moneda: "USD", importe: dinero, tc }, retenciones);
    if (!r.ok) return base;
    return `${base} ${conMoneda(dinero, "USD")} × ${tcATexto(tc)}${conRet ? ` + ${conMoneda(retenciones, "ARS")}` : ""} = ${conMoneda(r.importe, "ARS")} aplicados a ${facturas} (marcaste ${conMoneda(totalAplicado, "ARS")}).`;
  }
  return "Factura en pesos cobrada en pesos: sin tipo de cambio.";
}

/** Todo lo que la pantalla necesita del estado actual. Puro: misma entrada, mismo resultado. */
export function evaluarCobranza(f: FormCobranza, ctx: ContextoCobranza): Evaluacion {
  const errores: ErroresCobranza = { ventas: {}, retenciones: {} };
  const faltan: string[] = [];
  const porId = new Map(ctx.ventas.map((v) => [v.id, v]));
  const marcadas = Object.keys(f.marcadas)
    .map((id) => porId.get(id))
    .filter((v): v is VentaCobrable => Boolean(v));

  if (!isIsoDate(f.fecha)) errores.fecha = M.fecha;
  if (!f.clienteId || !ctx.cliente) errores.cliente = M.cliente;

  // Ventas: cada importe con formato válido; superar el saldo es error del campo, pero el armador también lo dice.
  const monedaVentas = marcadas[0]?.moneda ?? null;
  const importes: { id: string; importe: number }[] = [];
  let ventasLegibles = marcadas.length > 0;
  for (const v of marcadas) {
    const l = leerImporte(f.marcadas[v.id] ?? "");
    if (!l.ok) {
      errores.ventas[v.id] = l.error;
      ventasLegibles = false;
      continue;
    }
    if (l.valor > v.saldo) errores.ventas[v.id] = M.superaSaldo(conMoneda(v.saldo, v.moneda));
    importes.push({ id: v.id, importe: l.valor });
  }
  const mezcla = marcadas.some((v) => v.moneda !== monedaVentas);
  const totalAplicado = importes.reduce((s, x) => s + x.importe, 0);

  // Cuenta de Caja y Bancos: de ella sale la moneda del dinero.
  const caja = f.cuentaId ? cuentasCaja(ctx.plan).find((c) => c.id === f.cuentaId) : undefined;
  if (!f.cuentaId) errores.cuenta = M.cuenta;
  else if (!caja) errores.cuenta = M.cuentaNoCaja;
  const monedaDinero = caja?.moneda ?? null;
  const conTc = monedaVentas === "USD" || monedaDinero === "USD";
  const caso: Caso | null = monedaVentas && monedaDinero ? (`${monedaVentas}/${monedaDinero}` as Caso) : null;

  // Retenciones (siempre en pesos).
  const permitidas = new Set(cuentasRetencion(ctx.plan).map((c) => c.id));
  const retenciones: { cuenta: string; importe: number }[] = [];
  let retencionesLegibles = true;
  for (const r of f.retenciones) {
    const e: { cuenta?: string; importe?: string } = {};
    if (!r.cuentaId || !permitidas.has(r.cuentaId)) e.cuenta = M.retencionCuenta;
    const l = leerImporte(r.importe);
    if (!l.ok) e.importe = l.error;
    if (e.cuenta || e.importe) {
      errores.retenciones[r.key] = e;
      retencionesLegibles = false;
    } else if (l.ok) retenciones.push({ cuenta: r.cuentaId, importe: l.valor });
  }
  const totalRetenciones = retenciones.reduce((s, x) => s + x.importe, 0);

  // Importe cobrado: pesos con pesos, si no lo tocó, se sugiere Σ aplicado − retenciones.
  const sugerible = caso === "ARS/ARS" && ventasLegibles && retencionesLegibles && totalAplicado - totalRetenciones > 0;
  const importeMostrado = f.importeTocado ? f.importe : sugerible ? centavosATexto(totalAplicado - totalRetenciones) : "";
  const importe = leerImporte(importeMostrado);
  if (!importe.ok) errores.importe = importe.error;

  const tcLeido = conTc ? leerTc(f.tc) : null;
  if (tcLeido && !tcLeido.ok) errores.tc = tcLeido.error;
  if (f.descripcion.length > MAX_DESCRIPCION) errores.descripcion = M.descripcion;

  if (ctx.bloqueada) faltan.push(M.bloqueada);
  if (errores.fecha) faltan.push("la fecha");
  if (errores.cliente) faltan.push("el cliente");
  if (marcadas.length === 0) faltan.push(M.sinVentas);
  else if (Object.keys(errores.ventas).length > 0) faltan.push("corregir los importes aplicados");
  if (mezcla) faltan.push(M.monedas);
  if (marcadas.length > MAX_VENTAS_POR_COBRANZA) faltan.push(M.topeVentas);
  if (errores.cuenta) faltan.push("la cuenta de Caja y Bancos");
  if (errores.importe) faltan.push("el importe cobrado");
  if (errores.tc) faltan.push("el TC");
  if (!retencionesLegibles) faltan.push("completar las retenciones");
  if (f.retenciones.length > MAX_RETENCIONES_POR_COBRANZA) faltan.push(M.topeRetenciones);
  if (errores.descripcion) faltan.push("acortar la descripción");

  const dinero = leerOk(importe);
  const tcNum = tcLeido?.ok ? tcLeido.valor : null;
  const explicacionTc = caso && conTc ? explicar(caso, marcadas.length, dinero, tcNum, totalRetenciones, totalAplicado) : null;

  // Vista previa: con el armador del servidor en cuanto todo se puede leer (el saldo lo controla él).
  let vista: VistaPrevia = { estado: "incompleta", mensaje: M.vistaIncompleta };
  const legible = !errores.fecha && ctx.cliente && caja && dinero !== null && ventasLegibles && retencionesLegibles && (!conTc || tcNum !== null);
  if (legible && ctx.cliente && caja && dinero !== null) {
    const ordenados = porVenta(importes, (x) => x.id);
    const r = armarAsientoCobranza(
      {
        fecha: f.fecha,
        cliente: ctx.cliente,
        caja: { cuenta: caja.id, moneda: caja.moneda, importe: dinero },
        tcAsignado: conTc ? tcNum : null,
        retenciones,
        comprobantes: marcadas.map((v) => ({
          tipo: "venta" as const,
          id: v.id,
          moneda: v.moneda,
          total: v.total,
          aplicaciones: v.aplicado > 0 ? [{ venta: v.id, compra: null, importe: v.aplicado }] : [],
          tercero: ctx.cliente!.id,
          tcLibros: v.tc,
        })),
        importes: ordenados,
        detalle: f.descripcion.trim(),
      },
      ctx.plan,
    );
    if (!r.ok) vista = { estado: "rechazada", mensaje: r.error };
    else {
      const cuentas = new Map(ctx.plan.map((c) => [c.id, c]));
      const sufridas: readonly string[] = CUENTAS_SISTEMA.retencionesSufridasCobranzas;
      let deudor = 0;
      const lineas: LineaVista[] = r.asiento.lineas.map((l) => {
        const c = cuentas.get(l.cuenta);
        const codigo = c?.codigo ?? "";
        const rol: LineaVista["rol"] =
          l.cuenta === caja.id
            ? "caja"
            : sufridas.includes(codigo)
              ? "retencion"
              : codigo === CUENTAS_SISTEMA.deudoresPorVentas
                ? "deudores"
                : codigo === CUENTAS_SISTEMA.diferenciaDeCambioGanancia || codigo === CUENTAS_SISTEMA.diferenciaDeCambioPerdida
                  ? "diferencia"
                  : "otra";
        const venta = rol === "deudores" ? porId.get(ordenados[deudor++]?.id ?? "") : undefined;
        return {
          orden: l.orden,
          rol,
          cuenta: c ? etiquetaCuenta(c) : l.cuenta,
          cliente: rol === "deudores" ? ctx.cliente!.nombre : null,
          comprobante: venta?.comprobante ?? null,
          monedaOriginal: l.monedaOriginal,
          importeOriginal: l.importeOriginal,
          tc: l.tc,
          debe: l.debe,
          haber: l.haber,
        };
      });
      vista = { estado: "ok", lineas, debe: lineas.reduce((s, l) => s + l.debe, 0), haber: lineas.reduce((s, l) => s + l.haber, 0), diferencia: r.diferencia };
    }
  }

  const sinErrores =
    faltan.length === 0 &&
    !errores.fecha &&
    !errores.cliente &&
    !errores.cuenta &&
    !errores.importe &&
    !errores.tc &&
    !errores.descripcion &&
    Object.keys(errores.ventas).length === 0 &&
    Object.keys(errores.retenciones).length === 0;
  if (sinErrores && vista.estado === "rechazada") faltan.push("que el asiento cuadre (ver la vista previa)");
  const cuerpo: Evaluacion["cuerpo"] =
    sinErrores && vista.estado === "ok" && caja && dinero !== null
      ? {
          fecha: f.fecha,
          clienteId: f.clienteId,
          cuentaId: caja.id,
          importe: centavosATexto(dinero),
          ...(conTc && tcNum !== null ? { tcAsignado: tcATexto(tcNum) } : {}),
          aplicaciones: porVenta(importes, (x) => x.id).map((x) => ({ ventaId: x.id, importe: centavosATexto(x.importe) })),
          ...(retenciones.length > 0 ? { retenciones: retenciones.map((x) => ({ cuentaId: x.cuenta, importe: centavosATexto(x.importe) })) } : {}),
          ...(f.descripcion.trim() ? { descripcion: f.descripcion.trim() } : {}),
        }
      : null;

  return { monedaVentas, monedaDinero, caso, conTc, importeMostrado, totalAplicado, totalRetenciones, explicacionTc, errores, faltan, vista, cuerpo };
}

/**
 * Después de «Actualizar saldos»: se conservan las ventas que siguen cobrables, con su importe si sigue
 * valiendo (≤ el saldo nuevo); si no, el saldo nuevo. Devuelve también los comprobantes ajustados o quitados.
 */
export function conservarMarcadas(marcadas: Record<string, string>, ventas: readonly VentaCobrable[]): { marcadas: Record<string, string>; ajustadas: string[]; quitadas: string[] } {
  const porId = new Map(ventas.map((v) => [v.id, v]));
  const out: Record<string, string> = {};
  const ajustadas: string[] = [];
  const quitadas: string[] = [];
  for (const [id, texto] of Object.entries(marcadas)) {
    const v = porId.get(id);
    if (!v) {
      quitadas.push(id);
      continue;
    }
    const l = leerImporte(texto);
    if (l.ok && l.valor > v.saldo) {
      out[id] = centavosATexto(v.saldo);
      ajustadas.push(v.comprobante);
    } else out[id] = texto;
  }
  return { marcadas: out, ajustadas, quitadas };
}

// ── Respuesta del POST ──────────────────────────────────────────────────────

/**
 * Los 409 que el servidor manda ANTES de escribir (COBRANZA_MESSAGES de server/cobranzas.ts, copiados
 * exactos: el servidor no se puede importar desde el navegador). test/cobranza-formulario.test.ts fija que
 * cada texto de acá sea idéntico al del servidor y que cada 409 del servidor caiga en exactamente una clase.
 * El mes cerrado (`verificarMesAbierto`) todavía no tiene texto (CC-F6-07): hoy un 409 así cae en «desconocido».
 */
export const MENSAJES_409 = {
  enCurso: "Esta cobranza ya se está registrando. Esperá unos segundos y revisá Tesorería antes de volver a cargarla.",
  repetido: "Este pedido ya se usó para otra cobranza. Recargá la pantalla y cargala de nuevo.",
  clienteIncompleto: (incompletas: readonly { movimientoId: string; motivo: string }[]) =>
    `Este cliente tiene ${incompletas.length === 1 ? "una cobranza incompleta" : "cobranzas incompletas"}: ${incompletas.map((i) => `movimiento ${i.movimientoId} (${i.motivo})`).join("; ")}. No se guardó nada. Antes de volver a cobrarle hay que repararla (todavía no se puede desde la app): avisá a un administrador para que corra npm run setup:tesoreria-contabilidad -- --verify. Si otra persona la está registrando ahora, esperá unos segundos.`,
  ventaDeOtroCliente: TESORERIA_CONTABLE_MESSAGES.otroCliente,
  ventaNoCobrable: (comprobante: string, motivo: string) => `A ${comprobante} no se le puede cobrar: ${motivo.charAt(0).toLowerCase()}${motivo.slice(1)}.`,
  superaSaldo: (comprobante: string) => `El importe aplicado a ${comprobante} supera su saldo pendiente.`,
} as const;

/** Para comparar textos: sin espacios de más, minúsculas, sin tildes y sin puntos finales. */
export function normalizarTexto(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/, "");
}

const COMODIN = "qqcomodinqq";
const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Un texto con partes variables → regex sobre el texto normalizado (cada parte variable: «.+»). */
const plantilla = (texto: string) => new RegExp(`^${escapar(normalizarTexto(texto)).split(COMODIN).join(".+")}$`);
const exacto = (texto: string) => new RegExp(`^${escapar(normalizarTexto(texto))}$`);

export type Clase409 = "enCurso" | "repetido" | "incompleta" | "saldo";

/** La lista cerrada: cada clase con los textos (o plantillas) que la definen. */
const CLASES_409: readonly { clase: Clase409; patrones: RegExp[] }[] = [
  { clase: "enCurso", patrones: [exacto(MENSAJES_409.enCurso)] },
  { clase: "repetido", patrones: [exacto(MENSAJES_409.repetido)] },
  {
    clase: "incompleta",
    patrones: [
      plantilla(MENSAJES_409.clienteIncompleto([{ movimientoId: COMODIN, motivo: COMODIN }])),
      plantilla(MENSAJES_409.clienteIncompleto([{ movimientoId: COMODIN, motivo: COMODIN }, { movimientoId: COMODIN, motivo: COMODIN }])),
    ],
  },
  {
    clase: "saldo",
    patrones: [exacto(MENSAJES_409.ventaDeOtroCliente), plantilla(MENSAJES_409.ventaNoCobrable(COMODIN, COMODIN)), plantilla(MENSAJES_409.superaSaldo(COMODIN))],
  },
];

/** Las clases cuyo texto coincide (para el test: tiene que ser exactamente una). */
export const clasesDe409 = (mensaje: string): Clase409[] => {
  const n = normalizarTexto(mensaje);
  return CLASES_409.filter((c) => c.patrones.some((p) => p.test(n))).map((c) => c.clase);
};

/** La clase de un 409, o «desconocido» (que se trata como resultado incierto). */
export function claseDe409(mensaje: string): Clase409 | "desconocido" {
  const clases = clasesDe409(mensaje);
  return clases.length === 1 ? clases[0] : "desconocido";
}

/** Nombre anterior de `claseDe409` (CC-F6-06c2). */
export const varianteDeConflicto = claseDe409;

export type RespuestaCobranza =
  | { tipo: "exito"; data: CobranzaRegistrada }
  /** 400/422: nada escrito; se corrige y se reenvía con el mismo requestId. */
  | { tipo: "validacion"; mensaje: string }
  | { tipo: "sesion"; mensaje: string }
  | { tipo: "permiso"; mensaje: string }
  /**
   * 409 conocido (o 404). Incompleta y saldo: sin escritura. En curso y repetido: el MISMO requestId ya
   * escribió o está escribiendo; se reenvía solo con ese requestId y el Cliente queda con registro incierto.
   */
  | { tipo: "conflicto"; variante: Clase409; mensaje: string }
  /** 429 y 503: no se escribió nada; se puede reintentar con el mismo requestId. */
  | { tipo: "reintentable"; mensaje: string }
  /** No se sabe qué quedó (500, otros estados, 201 inválido, sin respuesta, 409 desconocido). Nunca se reintenta. */
  | { tipo: "incierta"; mensaje: string; sinRespuesta: boolean };

export const RESPUESTA_MESSAGES = {
  sesion: "Tu sesión expiró. Iniciá sesión de nuevo y volvé a Tesorería.",
  permiso: "No tenés permiso para registrar cobranzas.",
  enCurso: "Ya se está registrando esta cobranza; esperá y verificá en Movimientos con asiento contable.",
  sinDetalle: "El servidor respondió con un error sin detalle.",
  respuestaInvalida: "El servidor respondió que registró la cobranza, pero la respuesta no se puede leer.",
  sinRespuesta: "No hubo respuesta del servidor: no sabemos si la cobranza se registró.",
  validacion: "Revisá los datos de la cobranza.",
  reintentable: "No se escribió nada. Podés reintentar.",
  noVuelvas: "No vuelvas a cargar esta cobranza. Pasale este mensaje al administrador del sistema y verificá con setup:tesoreria-contabilidad --verify.",
} as const;

const ESTADOS_VENTA: readonly CobranzaRegistrada["ventas"][number]["estado"][] = ["Pendiente", "Cancelada"];
const LADOS: readonly NonNullable<CobranzaRegistrada["diferencia"]>["lado"][] = ["ganancia", "perdida"];
const esObjeto = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const textoLleno = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const entero = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/**
 * El cuerpo de un 201, validado estricto (claves de más se toleran). null si algo no es exactamente lo que
 * manda el servidor: un 201 así es un resultado INCIERTO (se escribió algo, no sabemos qué).
 */
export function parsearRespuestaCobranza(json: unknown): CobranzaRegistrada | null {
  if (!esObjeto(json) || json.ok !== true) return null;
  const { movimientoId, asientoId, moneda, ventas, diferencia } = json;
  if (!textoLleno(movimientoId) || !textoLleno(asientoId)) return null;
  if (moneda !== "ARS" && moneda !== "USD") return null;
  if (!Array.isArray(ventas) || ventas.length === 0 || ventas.length > MAX_VENTAS_POR_COBRANZA) return null;
  const leidas: CobranzaRegistrada["ventas"] = [];
  for (const v of ventas) {
    if (!esObjeto(v) || !textoLleno(v.ventaId) || !entero(v.aplicado) || v.aplicado <= 0 || !entero(v.saldo) || v.saldo < 0) return null;
    const estado = ESTADOS_VENTA.find((e) => e === v.estado);
    if (!estado) return null;
    leidas.push({ ventaId: v.ventaId, aplicado: v.aplicado, saldo: v.saldo, estado });
  }
  let dif: CobranzaRegistrada["diferencia"] = null;
  if (diferencia !== null) {
    if (!esObjeto(diferencia) || !entero(diferencia.importe) || diferencia.importe <= 0) return null;
    const lado = LADOS.find((l) => l === diferencia.lado);
    if (!lado) return null;
    dif = { importe: diferencia.importe, lado };
  }
  return { movimientoId, asientoId, moneda, ventas: leidas, diferencia: dif };
}

/**
 * Tabla de estados (fail closed): 201 válido → éxito; 400 y 422 → validación; 401 / 403 → sesión / permiso;
 * 404 → saldo; 409 conocido → su clase (desconocido → incierta); 429 y 503 →
 * reintentable con el mismo requestId. Todo lo demás (201 inválido, otros 2xx, 3xx, otros 4xx, 5xx salvo
 * 503, sin respuesta) → incierta. `status` 0 = sin respuesta (error de red). `data` = el JSON leído (o {}).
 */
export function clasificarRespuesta(status: number, data: unknown): RespuestaCobranza {
  const R = RESPUESTA_MESSAGES;
  const error = esObjeto(data) && textoLleno(data.error) ? data.error.trim() : null;
  if (status === 201) {
    const ok = parsearRespuestaCobranza(data);
    return ok ? { tipo: "exito", data: ok } : { tipo: "incierta", mensaje: error ?? R.respuestaInvalida, sinRespuesta: false };
  }
  if (status === 0) return { tipo: "incierta", mensaje: R.sinRespuesta, sinRespuesta: true };
  if (status === 400 || status === 422) return { tipo: "validacion", mensaje: error ?? R.validacion };
  if (status === 401) return { tipo: "sesion", mensaje: R.sesion };
  if (status === 403) return { tipo: "permiso", mensaje: R.permiso };
  // 404 (una venta ya no existe): sin escrituras, como un saldo que cambió.
  if (status === 404) return { tipo: "conflicto", variante: "saldo", mensaje: error ?? R.validacion };
  if (status === 409) {
    const clase = error ? claseDe409(error) : "desconocido";
    if (clase === "desconocido") return { tipo: "incierta", mensaje: error ?? R.sinDetalle, sinRespuesta: false };
    return { tipo: "conflicto", variante: clase, mensaje: clase === "enCurso" ? R.enCurso : error! };
  }
  if (status === 429 || status === 503) return { tipo: "reintentable", mensaje: error ?? R.reintentable };
  return { tipo: "incierta", mensaje: error ?? R.sinDetalle, sinRespuesta: false };
}

// ── Operaciones inciertas (bloqueo del lado del cliente) ───────────────────

/**
 * Una cobranza cuyo resultado no se sabe. Bloquea nuevas cobranzas de ESE Cliente hasta que el usuario
 * confirme que revisó (después de recargar pendientes y movimientos). Solo del navegador: el servidor no
 * deduplica dos requestId distintos (06f lo reemplaza por una identidad persistente de la operación).
 */
export interface OperacionIncierta {
  clienteId: string;
  clienteNombre: string;
  /** ISO. */
  creadaEn: string;
  /** El texto que se mostró. */
  mensaje: string;
}

export type Inciertas = Record<string, OperacionIncierta>;

export const CLAVE_INCIERTAS = "kairos:cobranza-incierta:v1";
export const MAX_INCIERTAS = 50;

const esIncierta = (v: unknown): v is OperacionIncierta =>
  esObjeto(v) && textoLleno(v.clienteId) && typeof v.clienteNombre === "string" && textoLleno(v.creadaEn) && !Number.isNaN(Date.parse(v.creadaEn)) && typeof v.mensaje === "string";

/** Agrega (una por Cliente, gana la más nueva) y deja las 50 más nuevas. */
export function agregarIncierta(actuales: Inciertas, op: OperacionIncierta): Inciertas {
  const todas = { ...actuales, [op.clienteId]: op };
  const orden = Object.values(todas).sort((a, b) => Date.parse(b.creadaEn) - Date.parse(a.creadaEn));
  return Object.fromEntries(orden.slice(0, MAX_INCIERTAS).map((o) => [o.clienteId, o]));
}

export function quitarIncierta(actuales: Inciertas, clienteId: string): Inciertas {
  const { [clienteId]: _fuera, ...resto } = actuales;
  void _fuera;
  return resto;
}

/** Lee lo guardado; cualquier error o dato inválido → lo que se pueda leer (o nada). Nunca lanza. */
export function leerInciertas(storage: Pick<Storage, "getItem"> | null): Inciertas {
  try {
    const crudo = storage?.getItem(CLAVE_INCIERTAS);
    if (!crudo) return {};
    const lista: unknown = JSON.parse(crudo);
    if (!Array.isArray(lista)) return {};
    return lista.filter(esIncierta).reduce<Inciertas>((m, op) => agregarIncierta(m, op), {});
  } catch {
    return {};
  }
}

/** Guarda (lista JSON). Si el almacenamiento falla, no pasa nada: el estado en memoria sigue valiendo. */
export function escribirInciertas(storage: Pick<Storage, "setItem" | "removeItem"> | null, inciertas: Inciertas): void {
  try {
    const lista = Object.values(inciertas);
    if (lista.length === 0) storage?.removeItem(CLAVE_INCIERTAS);
    else storage?.setItem(CLAVE_INCIERTAS, JSON.stringify(lista));
  } catch {
    // sin almacenamiento: solo memoria
  }
}

/** sessionStorage del navegador, o null (servidor, o el navegador lo bloquea). */
export function almacenamientoDeSesion(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** Un UUID v4 para el requestId (crypto.randomUUID donde exista). */
export function nuevoRequestId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
