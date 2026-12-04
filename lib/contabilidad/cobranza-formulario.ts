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
import { armarAsientoCobranza } from "./tesoreria";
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

/** Las cuatro cuentas de retenciones sufridas, en el orden de CUENTAS_SISTEMA (las que estén en el Plan). */
export const cuentasRetencion = (plan: readonly CuentaPlan[]): CuentaPlan[] =>
  CUENTAS_SISTEMA.retencionesSufridasCobranzas.flatMap((codigo) => plan.filter((c) => c.codigo === codigo));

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

export type VarianteConflicto = "enCurso" | "repetido" | "incompleta" | "saldo";

export type RespuestaCobranza =
  | { tipo: "exito"; data: CobranzaRegistrada }
  /** 400/422 y otros 4xx sin escritura: se corrige y se reenvía con el mismo requestId. */
  | { tipo: "validacion"; mensaje: string }
  | { tipo: "sesion"; mensaje: string }
  | { tipo: "permiso"; mensaje: string }
  | { tipo: "conflicto"; variante: VarianteConflicto; mensaje: string }
  /** 503: no se escribió nada; se puede reintentar con el mismo requestId. */
  | { tipo: "reintentable"; mensaje: string }
  /** 500, otro 5xx o sin respuesta: no se sabe qué quedó. Nunca se reintenta. */
  | { tipo: "incierta"; mensaje: string; sinRespuesta: boolean };

export const RESPUESTA_MESSAGES = {
  sesion: "Tu sesión expiró. Iniciá sesión de nuevo y volvé a Tesorería.",
  permiso: "No tenés permiso para registrar cobranzas.",
  enCurso: "Ya se está registrando esta cobranza; esperá y verificá en Movimientos con asiento contable.",
  sinDetalle: "El servidor respondió con un error sin detalle.",
  sinRespuesta: "No hubo respuesta del servidor: no sabemos si la cobranza se registró.",
  validacion: "Revisá los datos de la cobranza.",
  reintentable: "No se escribió nada. Podés reintentar.",
  noVuelvas: "No vuelvas a cargar esta cobranza. Pasale este mensaje al administrador del sistema y verificá con setup:tesoreria-contabilidad --verify.",
} as const;

/**
 * Qué 409 es, por el texto del servidor (COBRANZA_MESSAGES de server/cobranzas.ts; test/cobranza-formulario
 * fija los dos lados, así un cambio de texto en el servidor rompe el test y no la pantalla).
 */
export function varianteDeConflicto(mensaje: string): VarianteConflicto {
  if (/ya se está registrando/i.test(mensaje)) return "enCurso";
  if (/ya se usó para otra cobranza/i.test(mensaje)) return "repetido";
  if (/cobranzas? incompletas?/i.test(mensaje)) return "incompleta";
  return "saldo";
}

function esRegistrada(d: Record<string, unknown>): boolean {
  return typeof d.movimientoId === "string" && typeof d.asientoId === "string" && (d.moneda === "ARS" || d.moneda === "USD") && Array.isArray(d.ventas);
}

/** `status` 0 = sin respuesta (error de red). `data` = el JSON leído (o {} si no era JSON). */
export function clasificarRespuesta(status: number, data: Record<string, unknown>): RespuestaCobranza {
  const R = RESPUESTA_MESSAGES;
  const error = typeof data.error === "string" && data.error.trim() ? data.error.trim() : null;
  if (status === 201) {
    if (esRegistrada(data)) {
      const { movimientoId, asientoId, moneda, ventas, diferencia } = data as unknown as CobranzaRegistrada;
      return { tipo: "exito", data: { movimientoId, asientoId, moneda, ventas, diferencia: diferencia ?? null } };
    }
    // Se escribió (201) pero la respuesta no se entiende: como un 500, nunca se reintenta.
    return { tipo: "incierta", mensaje: R.sinDetalle, sinRespuesta: false };
  }
  if (status === 0) return { tipo: "incierta", mensaje: R.sinRespuesta, sinRespuesta: true };
  if (status === 401) return { tipo: "sesion", mensaje: R.sesion };
  if (status === 403) return { tipo: "permiso", mensaje: R.permiso };
  if (status === 409) {
    const mensaje = error ?? R.validacion;
    const variante = varianteDeConflicto(mensaje);
    return { tipo: "conflicto", variante, mensaje: variante === "enCurso" ? R.enCurso : mensaje };
  }
  // 404 (una venta ya no existe): sin escrituras, como un saldo que cambió.
  if (status === 404) return { tipo: "conflicto", variante: "saldo", mensaje: error ?? R.validacion };
  if (status === 503) return { tipo: "reintentable", mensaje: error ?? R.reintentable };
  if (status >= 400 && status < 500) return { tipo: "validacion", mensaje: error ?? R.validacion };
  return { tipo: "incierta", mensaje: error ?? R.sinDetalle, sinRespuesta: false };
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
