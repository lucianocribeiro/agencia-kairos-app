/**
 * Importación de Compras con asiento (CC-F6-05b): el Control de cada fila. Puro y client-safe: lo corren la
 * vista previa (navegador) y la confirmación (servidor) con los mismos datos. Espejo de
 * `ventas-importacion.ts`: toda fila importable de Compras con un Control distinto de «OK» queda BLOQUEADA
 * (toda Compra importada tiene que tener su asiento).
 *
 * La decisión final sale de `armarAsientoCompra` (que corre `validarAsiento`). Antes se chequea, en este
 * orden, lo que el usuario puede arreglar en la pantalla, con mensajes cortos: Tipo de comprobante,
 * Proyecto, Moneda y Tipo de cambio, TC con más de 4 decimales, Categoría, Otros Tributos, Forma de pago
 * (y su moneda), Proyecto y UN que pide la cuenta, Asignación y Proveedor.
 *
 * Las cuentas salen SOLO de `cargarCuentasCompras` (lib/contabilidad/server/cuentas-compras.ts), el único
 * constructor de `CuentaCompra`: trae la marca Regularizadora (fail closed) y el nombre.
 */
import { evaluar, MENSAJES, type Evaluacion } from "@/lib/ventas-compras/rules";
import type { Contexto, Dato, Ediciones, FilaBase, Importes } from "@/lib/ventas-compras/types";

import {
  armarAsientoCompra,
  COMPRAS_CONTABLE_MESSAGES,
  cuentasCategoriaCompras,
  cuentasOtrosTributosCompras,
  monedaYTcDeCompra,
  motivoFormaDePago,
  type AsientoCompra,
  type CuentaCompra,
} from "./compras";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { esTcValido } from "./tipo-cambio";

export const CONTROL_COMPRA_MESSAGES = {
  faltaCuenta: "Falta cuenta",
  faltaCuentaOt: "Falta cuenta de Otros Tributos",
  faltaFormaDePago: "Falta forma de pago",
  cuentaNoPermitida: "La cuenta elegida no se puede usar en una compra",
  cuentaOtNoPermitida: "La cuenta de Otros Tributos elegida no se puede usar",
  formaDePagoNoPermitida: "La forma de pago elegida no se puede usar",
  formaDePagoMoneda: "La forma de pago no acepta la moneda del comprobante",
  requiereProyecto: "La cuenta requiere Proyecto",
  requiereUn: "La cuenta requiere UN",
  tcDecimales: "Tipo de cambio con más de 4 decimales",
  /** Regla 8: la Forma de pago Proveedores (2.1.1.01) exige Proveedor (como el Cliente en Deudores de Ventas). */
  sinProveedor: "Proveedor sin identificar",
  asignacionInvalida: "Asignación no válida",
  /** SK o LR sin un único socio con esa sigla en Maestros › Socios: no se puede escribir «Imputar a socio». */
  socioDeAsignacion: (sigla: string) => `No hay un único socio con la sigla ${sigla} en Maestros › Socios`,
  /** «Falta asiento»: la cuenta guardada en la Compra ya no pasa los Controles. */
  cuentaGuardadaInvalida: (motivo: string) =>
    `La cuenta guardada en la compra ya no es válida (${motivo}). Hay que corregirla desde la edición del comprobante en Comprobantes.`,
} as const;

/** Las opciones de «Asignación» (`TABLES.compras.choices.asignacion`), en el orden de la pantalla. */
export const ASIGNACIONES = ["Corporativo", "SK", "LR"] as const;
export type Asignacion = (typeof ASIGNACIONES)[number];
/** Por defecto en la vista previa: Corporativo (no se imputa a ningún socio). */
export const ASIGNACION_POR_DEFECTO: Asignacion = "Corporativo";
export const esAsignacion = (v: unknown): v is Asignacion => typeof v === "string" && (ASIGNACIONES as readonly string[]).includes(v);

/**
 * Placeholder del Proveedor de una fila cuyo proveedor se crea al confirmar (todavía sin ID). El Control
 * corre con este ID; el servidor vuelve a armar el asiento con el ID real después de crearlo (la regla 8
 * solo exige que haya uno). Nunca se escribe.
 */
export const PROVEEDOR_A_CREAR = "recPROVEEDORNUEVO";

/** Una cuenta del Plan para Compras (con la marca Regularizadora) y su nombre, de `cargarCuentasCompras`. */
export type CuentaOpcionCompra = CuentaCompra & { nombre: string };

/** Lo contable que la vista previa de Compras necesita (Admin). */
export interface ContextoContableCompras {
  plan: CuentaOpcionCompra[];
  /** ID de la «Cuenta de egresos por defecto» si es válida y se puede usar como Categoría de una compra; si no, null. */
  cuentaPorDefecto: string | null;
  /** Aviso si el Parámetro tiene un Valor que no sirve (vacío → null). */
  avisoPorDefecto: string | null;
  /** ID de la Forma de pago por defecto (Proveedores, 2.1.1.01, por CUENTAS_SISTEMA), o null. */
  formaDePagoPorDefecto: string | null;
  /** El socio (Maestros › Socios) de cada sigla de la Asignación; null si no hay exactamente uno. */
  sociosAsignacion: { SK: string | null; LR: string | null };
}

const has = (v: string | undefined): v is string => typeof v === "string" && v !== "";

/** La Asignación efectiva de la fila: la elegida o Corporativo. Un valor desconocido se devuelve tal cual (el Control lo bloquea). */
export const asignacionDeFila = (ed: Ediciones): string => (has(ed.asignacion) ? ed.asignacion : ASIGNACION_POR_DEFECTO);

/**
 * El socio («Imputar a socio», legado hasta F6-10) que corresponde a una Asignación: Corporativo → ninguno;
 * SK / LR → el socio con esa sigla. `{ error }` si la Asignación no existe o la sigla no tiene un único socio.
 */
export function socioDeAsignacion(asignacion: string, contable: Pick<ContextoContableCompras, "sociosAsignacion">): { socio: string | null } | { error: string } {
  const M = CONTROL_COMPRA_MESSAGES;
  if (!esAsignacion(asignacion)) return { error: M.asignacionInvalida };
  if (asignacion === "Corporativo") return { socio: null };
  const socio = contable.sociosAsignacion[asignacion];
  return socio ? { socio } : { error: M.socioDeAsignacion(asignacion) };
}

/**
 * Ediciones efectivas de una fila de Compras. En una «Falta asiento» la Compra ya existe y no se toca NADA:
 * el asiento sale solo de lo guardado (Proyecto, UN, Proveedor y cuentas); lo que mande el usuario no cuenta.
 * En una nueva, el socio (para `evaluar` y los reportes viejos) sale de la Asignación y la Categoría vieja
 * nunca se elige (queda vacía).
 */
export function edicionesEfectivasCompra(fila: Pick<FilaBase, "compraExistente">, ed: Ediciones, contable?: Pick<ContextoContableCompras, "sociosAsignacion">): Ediciones {
  const ce = fila.compraExistente;
  if (ce) {
    return {
      ...(ce.proyecto ? { proyecto: ce.proyecto } : {}),
      ...(ce.unidadNegocio ? { unidadNegocio: ce.unidadNegocio } : {}),
    };
  }
  const { categoria: _categoria, socio: _socio, ...resto } = ed;
  void _categoria;
  void _socio;
  const s = contable ? socioDeAsignacion(asignacionDeFila(ed), contable) : null;
  return { ...resto, ...(s && "socio" in s && s.socio ? { socio: s.socio } : {}) };
}

/**
 * Cuentas efectivas de la fila. «Falta asiento»: SOLO las guardadas en la Compra. Nueva: la elegida o la por
 * defecto (Categoría y Forma de pago); la de Otros Tributos solo si hay Otros Tributos.
 */
export function cuentasDeFilaCompra(
  fila: Pick<FilaBase, "importes" | "compraExistente">,
  ed: Ediciones,
  contable: ContextoContableCompras,
): { categoria: string | null; otrosTributos: string | null; formaDePago: string | null } {
  const ce = fila.compraExistente;
  if (ce) return { categoria: ce.cuenta, otrosTributos: fila.importes.otros !== 0 ? ce.cuentaOt : null, formaDePago: ce.formaDePago };
  return {
    categoria: has(ed.cuenta) ? ed.cuenta : contable.cuentaPorDefecto,
    otrosTributos: fila.importes.otros !== 0 && has(ed.cuentaOt) ? ed.cuentaOt : null,
    formaDePago: has(ed.formaDePago) ? ed.formaDePago : contable.formaDePagoPorDefecto,
  };
}

export type ControlCompra =
  | { ok: true; asiento: AsientoCompra; categoria: string; otrosTributos: string | null; formaDePago: string; asignacion: string; socio: string | null }
  | { ok: false; control: string };

/**
 * El Control de una fila importable de Compras. `ok: true` trae el asiento que se va a guardar al confirmar
 * y lo que se escribe en la Compra (cuentas, Asignación y el socio legado). `ev` es el de `evaluar` con las
 * mismas ediciones (efectivas). `proveedorId`: el Proveedor de la línea de Proveedores; por defecto el de la
 * fila (el guardado en una «Falta asiento»; `PROVEEDOR_A_CREAR` si se crea al confirmar).
 */
export function controlCompra(fila: FilaBase, ed: Ediciones, ev: Evaluacion, contable: ContextoContableCompras, proveedorId?: string | null): ControlCompra {
  const M = CONTROL_COMPRA_MESSAGES;
  const ce = fila.compraExistente;
  const no = (control: string): ControlCompra => ({ ok: false, control });
  const noCuenta = (motivo: string): ControlCompra => no(ce ? M.cuentaGuardadaInvalida(motivo) : motivo);
  if (fila.signo === 0) return no(MENSAJES.tipoNoReconocido);
  if (has(ed.proyecto) && !ev.proyecto) return no(MENSAJES.proyectoInexistente);

  const monedaTc = monedaYTcDeCompra(fila.datos.moneda, fila.datos.tipoCambio);
  if ("error" in monedaTc) return no(monedaTc.error);
  if (monedaTc.moneda === "USD" && !esTcValido(monedaTc.tc)) return no(M.tcDecimales);

  const { categoria, otrosTributos, formaDePago } = cuentasDeFilaCompra(fila, ed, contable);
  if (!categoria) return noCuenta(M.faltaCuenta);
  const cuenta = cuentasCategoriaCompras(contable.plan).find((c) => c.id === categoria);
  if (!cuenta) return noCuenta(M.cuentaNoPermitida);
  if (fila.importes.otros !== 0) {
    if (!otrosTributos) return noCuenta(M.faltaCuentaOt);
    if (!cuentasOtrosTributosCompras(contable.plan).some((c) => c.id === otrosTributos)) return noCuenta(M.cuentaOtNoPermitida);
  }
  if (!formaDePago) return noCuenta(M.faltaFormaDePago);
  const pago = contable.plan.find((c) => c.id === formaDePago);
  if (!pago || motivoFormaDePago(pago) !== null) return noCuenta(M.formaDePagoNoPermitida);
  if (motivoFormaDePago(pago, monedaTc.moneda) === COMPRAS_CONTABLE_MESSAGES.formaDePagoMoneda) return noCuenta(M.formaDePagoMoneda);
  // La línea de la Categoría va solo si el Neto no es 0 (ahí se exigen Proyecto y UN).
  if (fila.importes.neto !== 0) {
    if (cuenta.requiereProyecto && !ev.proyecto) return noCuenta(M.requiereProyecto);
    if (cuenta.requiereUN && !ev.unidadNegocio) return noCuenta(M.requiereUn);
  }
  const asignacion = ce ? (ce.asignacion ?? ASIGNACION_POR_DEFECTO) : asignacionDeFila(ed);
  const socio = ce ? { socio: null } : socioDeAsignacion(asignacion, contable);
  if ("error" in socio) return no(socio.error);
  const proveedor = proveedorId !== undefined ? proveedorId : ce ? ce.proveedor : (fila.proveedor?.id ?? (fila.proveedor ? PROVEEDOR_A_CREAR : null));
  if (pago.codigo === CUENTAS_SISTEMA.proveedores && !proveedor) return no(M.sinProveedor);

  const r = armarAsientoCompra({ fila, ev, proveedor, categoria, otrosTributos, formaDePago }, contable.plan);
  if (!r.ok) return no(r.error);
  return { ok: true, asiento: r.asiento, categoria, otrosTributos, formaDePago, asignacion, socio: socio.socio };
}

// ── Edición desde Comprobantes (CC-F6-05c) ───────────────────────────────────

/** Lo contable de una Compra en la lista de Comprobantes (solo Admin: la lista y su API son de Admin). */
export interface ContableFilaCompra {
  /** «Categoría cuenta» guardada (ID del Plan de cuentas), o null (Compra vieja: Categoría legado). */
  cuenta: string | null;
  cuentaOt: string | null;
  formaDePago: string | null;
  /** «Asignación» guardada, o null. */
  asignacion: string | null;
  /** ID del asiento Vigente (para «Ver asiento»), o null. */
  asiento: string | null;
  /** Para correr en el formulario el MISMO Control que el servidor: signo e importes. */
  signo: number;
  importes: Importes;
}

/** Lo que una edición deja en la Compra y va en su asiento ("" o null = vacío). */
export interface EdicionContableCompra {
  proyecto: string;
  unidadNegocio: string;
  cuenta: string;
  cuentaOt: string;
  formaDePago: string;
  proveedor: string;
}

/**
 * El Control de la edición de una Compra, el mismo en el formulario y en el servidor: `controlCompra` (los
 * Controles y mensajes de la importación) sobre lo guardado con lo editado, SIN cuentas por defecto (lo vacío
 * es vacío) y con el Proveedor elegido. La Asignación no se revisa: no va en el asiento. null = no hay asiento
 * en juego (sin Categoría cuenta) o falta el contexto contable.
 */
export function controlEdicionCompra(datos: Record<string, Dato>, base: Pick<ContableFilaCompra, "signo" | "importes">, e: EdicionContableCompra, ctx: Contexto): ControlCompra | null {
  const contable = ctx.contableCompras;
  if (!has(e.cuenta) || !contable) return null;
  const fila: FilaBase = {
    fila: 0,
    clave: null,
    estado: "nueva",
    error: null,
    datos,
    codigo: null,
    signo: base.signo,
    tipoComprobanteId: null,
    importes: base.importes,
    mesFecha: null,
    clientePorCuit: null,
    proveedor: null,
  };
  const ed: Ediciones = { proyecto: e.proyecto, unidadNegocio: e.unidadNegocio, cuenta: e.cuenta, cuentaOt: e.cuentaOt, formaDePago: e.formaDePago };
  return controlCompra(fila, ed, evaluar("compras", fila, ed, ctx), { ...contable, cuentaPorDefecto: null, formaDePagoPorDefecto: null }, e.proveedor || null);
}
