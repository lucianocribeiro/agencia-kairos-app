import "server-only";

/**
 * Referencias contables que bloquean borrados en Maestros (CC-F6-02b). Solo servidor.
 *
 * El inverso «Líneas de asiento» de Clientes, Proveedores, Proyectos y Unidades de negocio está en
 * REFERENCE_FIELDS: un registro con líneas no se borra (409 con la cantidad). Ventas, Compras y
 * Tesorería NO: su borrado arrastrará el asiento en F6-04/05/06. Plan de cuentas usa su propio
 * chequeo (./plan-de-cuentas.ts, `bloqueoBorradoCuenta`).
 */
import { REFERENCED_MESSAGE } from "@/lib/airtable/integrity";
import { TABLES } from "@/lib/airtable/schema";

import { lineasDeAsiento } from "../plan-de-cuentas";

/** Inversos «Líneas de asiento» que bloquean el borrado. */
export const LINEAS_DE_ASIENTO_REFERENCIAS: readonly string[] = [
  TABLES.clientes.fields.lineasDeAsiento,
  TABLES.proveedores.fields.lineasDeAsiento,
  TABLES.proyectos.fields.lineasDeAsiento,
  TABLES.unidadesNegocio.fields.lineasDeAsiento,
];

/** Sustantivos para armar mensajes con cantidades (como los de Clientes). */
export const NOMBRES_REFERENCIAS_CONTABLES: Record<string, [singular: string, plural: string]> = Object.fromEntries(
  LINEAS_DE_ASIENTO_REFERENCIAS.map((id) => [id, ["línea de asiento", "líneas de asiento"]]),
);

/**
 * Mensaje del 409 de borrado para Proveedores, Proyectos y Unidades de negocio: si tiene líneas de
 * asiento, con la cantidad; si no, el mensaje genérico de siempre.
 */
export function mensajeReferenciasConLineas(refs: readonly { fieldId: string; count: number }[]): string {
  const lineas = refs.filter((r) => LINEAS_DE_ASIENTO_REFERENCIAS.includes(r.fieldId)).reduce((s, r) => s + r.count, 0);
  if (lineas === 0) return REFERENCED_MESSAGE;
  const otros = refs.some((r) => !LINEAS_DE_ASIENTO_REFERENCIAS.includes(r.fieldId) && r.count > 0);
  return `No se puede borrar: tiene ${lineasDeAsiento(lineas)}${otros ? " y otros registros asociados" : ""}. Desactivalo o dejalo como está.`;
}
