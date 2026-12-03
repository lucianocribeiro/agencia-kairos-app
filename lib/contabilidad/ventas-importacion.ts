/**
 * Importación de Ventas con asiento (CC-F6-04b): el Control de cada fila nueva. Puro y client-safe:
 * lo corren la vista previa (navegador) y la confirmación (servidor) con los mismos datos, así no pueden
 * no coincidir. Toda fila nueva de Ventas con un Control distinto de «OK» queda BLOQUEADA: no se puede
 * confirmar, porque toda Venta importada tiene que tener su asiento.
 *
 * La decisión final sale de correr `armarAsientoVenta` (que corre `validarAsiento`) sobre la fila. Antes
 * se chequea, en este orden, lo que el usuario puede arreglar en la pantalla, con mensajes cortos:
 * Tipo de comprobante, Proyecto, Moneda y Tipo de cambio, TC con más de 4 decimales, cuenta de la
 * Categoría, cuenta de Otros Tributos, Proyecto y UN que pide la cuenta, Cliente.
 */
import { evaluar, MENSAJES, type Evaluacion } from "@/lib/ventas-compras/rules";
import type { Contexto, Dato, Ediciones, FilaBase, Importes, Ref } from "@/lib/ventas-compras/types";

import type { CuentaContable } from "./asientos";
import { esTcValido } from "./tipo-cambio";
import { armarAsientoVenta, cuentasCategoriaVentas, cuentasOtrosTributosVentas, monedaYTcDeVenta, type AsientoVenta, type CuentaVenta } from "./ventas";

export const CONTROL_VENTA_MESSAGES = {
  faltaCuenta: "Falta cuenta",
  faltaCuentaOt: "Falta cuenta de Otros Tributos",
  cuentaNoPermitida: "La cuenta elegida no se puede usar en una venta",
  cuentaOtNoPermitida: "La cuenta de Otros Tributos elegida no se puede usar",
  requiereProyecto: "La cuenta requiere Proyecto",
  requiereUn: "La cuenta requiere UN",
  tcDecimales: "Tipo de cambio con más de 4 decimales",
  /** «Falta asiento» (CC-F6-04b-FIX2): la cuenta guardada en la Venta ya no pasa los Controles. */
  cuentaGuardadaInvalida: (motivo: string) =>
    `La cuenta guardada en la venta ya no es válida (${motivo}). Hay que corregirla desde la edición del comprobante en Comprobantes (disponible en un paso posterior).`,
} as const;

/** Una cuenta del Plan con su nombre (para los selectores «código nombre»). */
export interface CuentaOpcion extends CuentaContable {
  nombre: string;
}

/** Una cuenta del Plan para Ventas: con su nombre y la marca Regularizadora (CC-F6-06a). */
export type CuentaOpcionVenta = CuentaOpcion & CuentaVenta;

/** Lo contable que la vista previa de Ventas necesita (Admin): el plan y la cuenta de ingresos por defecto. */
export interface ContextoContableVentas {
  plan: CuentaOpcionVenta[];
  /** ID de la «Cuenta de ingresos por defecto» si es válida y se puede usar en una venta; si no, null. */
  cuentaPorDefecto: string | null;
  /** Aviso si el Parámetro tiene un Valor que no sirve (vacío → null). */
  avisoPorDefecto: string | null;
}

/** «4.1.1.01 Honorarios profesionales». */
export const etiquetaCuenta = (c: Pick<CuentaOpcion, "codigo" | "nombre">) => `${c.codigo} ${c.nombre}`.trim();

const has = (v: string | undefined): v is string => typeof v === "string" && v !== "";

/**
 * Ediciones efectivas de una fila. En una fila «Falta asiento» (CC-F6-04b-FIX2) la Venta ya existe y no se
 * toca NADA de ella: el asiento sale solo de lo que tiene guardado (Proyecto, UN, Cliente y cuentas); lo que
 * mande el usuario no cuenta.
 */
export function edicionesEfectivas(fila: Pick<FilaBase, "ventaExistente">, ed: Ediciones): Ediciones {
  const ve = fila.ventaExistente;
  if (!ve) return ed;
  return {
    ...(ve.proyecto ? { proyecto: ve.proyecto } : {}),
    ...(ve.unidadNegocio ? { unidadNegocio: ve.unidadNegocio } : {}),
  };
}

/**
 * Cuentas efectivas de la fila. «Falta asiento»: SOLO las guardadas en la Venta. Nueva: la elegida o la por
 * defecto (Categoría); la de Otros Tributos solo si hay Otros Tributos.
 */
export function cuentasDeFila(fila: Pick<FilaBase, "importes" | "ventaExistente">, ed: Ediciones, contable: ContextoContableVentas): { categoria: string | null; otrosTributos: string | null } {
  const ve = fila.ventaExistente;
  if (ve) return { categoria: ve.cuenta, otrosTributos: fila.importes.otros !== 0 ? ve.cuentaOt : null };
  return {
    categoria: has(ed.cuenta) ? ed.cuenta : contable.cuentaPorDefecto,
    otrosTributos: fila.importes.otros !== 0 && has(ed.cuentaOt) ? ed.cuentaOt : null,
  };
}

export type ControlVenta = { ok: true; asiento: AsientoVenta; categoria: string; otrosTributos: string | null } | { ok: false; control: string };

/**
 * El Control de una fila NUEVA de Ventas. `ok: true` trae el asiento que se va a guardar al confirmar
 * (y las cuentas a escribir en la Venta). `ev` es el de `evaluar` con las mismas ediciones.
 */
export function controlVenta(fila: FilaBase, ed: Ediciones, evaluada: Evaluacion, contable: ContextoContableVentas): ControlVenta {
  const M = CONTROL_VENTA_MESSAGES;
  // «Falta asiento»: el Cliente del asiento es el que ya tiene la Venta.
  const ve = fila.ventaExistente;
  const ev: Evaluacion = ve ? { ...evaluada, cliente: ve.cliente ? { id: ve.cliente, nombre: evaluada.cliente?.id === ve.cliente ? evaluada.cliente.nombre : "" } : null } : evaluada;
  const no = (control: string): ControlVenta => ({ ok: false, control });
  // «Falta asiento»: un problema de la cuenta guardada se informa como tal (se corrige editando la Venta).
  const noCuenta = (motivo: string): ControlVenta => no(ve ? M.cuentaGuardadaInvalida(motivo) : motivo);
  if (fila.signo === 0) return no(MENSAJES.tipoNoReconocido);
  if (has(ed.proyecto) && !ev.proyecto) return no(MENSAJES.proyectoInexistente);

  const monedaTc = monedaYTcDeVenta(fila.datos.moneda, fila.datos.tipoCambio);
  if ("error" in monedaTc) return no(monedaTc.error);
  if (monedaTc.moneda === "USD" && !esTcValido(monedaTc.tc)) return no(M.tcDecimales);

  const { categoria, otrosTributos } = cuentasDeFila(fila, ed, contable);
  if (!categoria) return noCuenta(M.faltaCuenta);
  const cuenta = cuentasCategoriaVentas(contable.plan).find((c) => c.id === categoria);
  if (!cuenta) return noCuenta(M.cuentaNoPermitida);
  if (fila.importes.otros !== 0) {
    if (!otrosTributos) return noCuenta(M.faltaCuentaOt);
    if (!cuentasOtrosTributosVentas(contable.plan).some((c) => c.id === otrosTributos)) return noCuenta(M.cuentaOtNoPermitida);
  }
  // La línea de la Categoría va solo si el Neto no es 0 (ahí se exigen Proyecto y UN).
  if (fila.importes.neto !== 0) {
    if (cuenta.requiereProyecto && !ev.proyecto) return noCuenta(M.requiereProyecto);
    if (cuenta.requiereUN && !ev.unidadNegocio) return noCuenta(M.requiereUn);
  }
  if (!ev.cliente) return no(MENSAJES.sinCliente);

  const r = armarAsientoVenta({ fila, ev, categoria, otrosTributos }, contable.plan);
  if (!r.ok) return no(r.error);
  return { ok: true, asiento: r.asiento, categoria, otrosTributos };
}

// ── Edición desde Comprobantes (CC-F6-04c) ───────────────────────────────────

/** Lo contable de una Venta en la lista de Comprobantes (solo Admin: la lista y su API son de Admin). */
export interface ContableFilaVenta {
  /** «Categoría cuenta» guardada (ID del Plan de cuentas), o null (Venta vieja: Categoría legado). */
  cuenta: string | null;
  cuentaOt: string | null;
  /** ID del asiento Vigente (para «Ver asiento»), o null. */
  asiento: string | null;
  /**
   * CC-F6-04d: la Venta es de una Factura A emitida desde la app (link «Comprobantes emitidos»). Sin
   * asiento Vigente es «Falta asiento» aunque no tenga cuenta (nunca se ve como una Venta vieja).
   */
  facturaA?: boolean;
  /** Para correr en el formulario el MISMO Control que el servidor: signo, importes y Cliente por CUIT. */
  signo: number;
  importes: Importes;
  clientePorCuit: Ref | null;
}

/**
 * El Control del formulario de edición de una Venta: la misma `controlVenta` que corre el servidor al
 * guardar, sobre la Venta con lo editado (Proyecto, UN, cuentas). null = no hay asiento en juego (Venta
 * vieja sin cuenta y sin elegir una) o falta el contexto contable.
 */
export function controlEdicionVenta(datos: Record<string, Dato>, contable: ContableFilaVenta, ed: Ediciones, ctx: Contexto): ControlVenta | null {
  if (!has(ed.cuenta) || !ctx.contable) return null;
  const fila: FilaBase = {
    fila: 0,
    clave: null,
    estado: "nueva",
    error: null,
    datos,
    codigo: null,
    signo: contable.signo,
    tipoComprobanteId: null,
    importes: contable.importes,
    mesFecha: null,
    clientePorCuit: contable.clientePorCuit,
    proveedor: null,
  };
  return controlVenta(fila, ed, evaluar("ventas", fila, ed, ctx), ctx.contable);
}
