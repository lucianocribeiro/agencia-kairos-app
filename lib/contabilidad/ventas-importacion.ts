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
import { MENSAJES, type Evaluacion } from "@/lib/ventas-compras/rules";
import type { Ediciones, FilaBase } from "@/lib/ventas-compras/types";

import type { CuentaContable } from "./asientos";
import { esTcValido } from "./tipo-cambio";
import { armarAsientoVenta, cuentasCategoriaVentas, cuentasOtrosTributosVentas, monedaYTcDeVenta, type AsientoVenta } from "./ventas";

export const CONTROL_VENTA_MESSAGES = {
  faltaCuenta: "Falta cuenta",
  faltaCuentaOt: "Falta cuenta de Otros Tributos",
  cuentaNoPermitida: "La cuenta elegida no se puede usar en una venta",
  cuentaOtNoPermitida: "La cuenta de Otros Tributos elegida no se puede usar",
  requiereProyecto: "La cuenta requiere Proyecto",
  requiereUn: "La cuenta requiere UN",
  tcDecimales: "Tipo de cambio con más de 4 decimales",
} as const;

/** Una cuenta del Plan con su nombre (para los selectores «código nombre»). */
export interface CuentaOpcion extends CuentaContable {
  nombre: string;
}

/** Lo contable que la vista previa de Ventas necesita (Admin): el plan y la cuenta de ingresos por defecto. */
export interface ContextoContableVentas {
  plan: CuentaOpcion[];
  /** ID de la «Cuenta de ingresos por defecto» si es válida y se puede usar en una venta; si no, null. */
  cuentaPorDefecto: string | null;
  /** Aviso si el Parámetro tiene un Valor que no sirve (vacío → null). */
  avisoPorDefecto: string | null;
}

/** «4.1.1.01 Honorarios profesionales». */
export const etiquetaCuenta = (c: Pick<CuentaOpcion, "codigo" | "nombre">) => `${c.codigo} ${c.nombre}`.trim();

const has = (v: string | undefined): v is string => typeof v === "string" && v !== "";

/**
 * Ediciones efectivas de una fila. En una fila «Falta asiento» (CC-F6-04b-FIX) la Venta ya existe y no se
 * toca: el asiento sale de lo que tiene guardado (Proyecto y UN); del usuario solo cuentan las cuentas.
 */
export function edicionesEfectivas(fila: Pick<FilaBase, "ventaExistente">, ed: Ediciones): Ediciones {
  const ve = fila.ventaExistente;
  if (!ve) return ed;
  return {
    ...(ve.proyecto ? { proyecto: ve.proyecto } : {}),
    ...(ve.unidadNegocio ? { unidadNegocio: ve.unidadNegocio } : {}),
    ...(has(ed.cuenta) ? { cuenta: ed.cuenta } : {}),
    ...(has(ed.cuentaOt) ? { cuentaOt: ed.cuentaOt } : {}),
  };
}

/**
 * Cuentas efectivas de la fila: la elegida, la ya guardada en la Venta («Falta asiento») o la por defecto
 * (Categoría); la de Otros Tributos solo si hay Otros Tributos.
 */
export function cuentasDeFila(fila: Pick<FilaBase, "importes" | "ventaExistente">, ed: Ediciones, contable: ContextoContableVentas): { categoria: string | null; otrosTributos: string | null } {
  const ve = fila.ventaExistente;
  return {
    categoria: has(ed.cuenta) ? ed.cuenta : (ve?.cuenta ?? contable.cuentaPorDefecto),
    otrosTributos: fila.importes.otros !== 0 ? (has(ed.cuentaOt) ? ed.cuentaOt : (ve?.cuentaOt ?? null)) : null,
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
  if (fila.signo === 0) return no(MENSAJES.tipoNoReconocido);
  if (has(ed.proyecto) && !ev.proyecto) return no(MENSAJES.proyectoInexistente);

  const monedaTc = monedaYTcDeVenta(fila.datos.moneda, fila.datos.tipoCambio);
  if ("error" in monedaTc) return no(monedaTc.error);
  if (monedaTc.moneda === "USD" && !esTcValido(monedaTc.tc)) return no(M.tcDecimales);

  const { categoria, otrosTributos } = cuentasDeFila(fila, ed, contable);
  if (!categoria) return no(M.faltaCuenta);
  const cuenta = cuentasCategoriaVentas(contable.plan).find((c) => c.id === categoria);
  if (!cuenta) return no(M.cuentaNoPermitida);
  if (fila.importes.otros !== 0) {
    if (!otrosTributos) return no(M.faltaCuentaOt);
    if (!cuentasOtrosTributosVentas(contable.plan).some((c) => c.id === otrosTributos)) return no(M.cuentaOtNoPermitida);
  }
  // La línea de la Categoría va solo si el Neto no es 0 (ahí se exigen Proyecto y UN).
  if (fila.importes.neto !== 0) {
    if (cuenta.requiereProyecto && !ev.proyecto) return no(M.requiereProyecto);
    if (cuenta.requiereUN && !ev.unidadNegocio) return no(M.requiereUn);
  }
  if (!ev.cliente) return no(MENSAJES.sinCliente);

  const r = armarAsientoVenta({ fila, ev, categoria, otrosTributos }, contable.plan);
  if (!r.ok) return no(r.error);
  return { ok: true, asiento: r.asiento, categoria, otrosTributos };
}
