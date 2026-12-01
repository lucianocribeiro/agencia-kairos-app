import "server-only";

import { getAirtableClient } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import { PLAN_DE_CUENTAS_MESSAGES } from "../plan-de-cuentas";

/**
 * Parte de servidor del Plan de cuentas (CC-F6-01, CC-F6-02b): los chequeos que dependen de las
 * líneas de asiento de una cuenta. «Una cuenta con líneas no se borra: se desactiva.»
 */

const P = TABLES.planDeCuentas;

/** Cantidad de Líneas de asiento de la cuenta (por su link inverso). Cuenta inexistente → 0. */
export async function cuentaConLineasDeAsiento(id: string): Promise<number> {
  const record = await getAirtableClient().get(P.id, id, { fields: [P.fields.lineasDeAsiento] });
  const lineas = record?.fields[P.fields.lineasDeAsiento];
  return Array.isArray(lineas) ? lineas.length : 0;
}

/** Chequeo de borrado de Maestros › Plan de cuentas (`bloqueoDeBorrado`): el mensaje del 409 o null. */
export async function bloqueoBorradoCuenta(id: string): Promise<string | null> {
  const n = await cuentaConLineasDeAsiento(id);
  return n > 0 ? PLAN_DE_CUENTAS_MESSAGES.conLineas(n) : null;
}

/**
 * La Moneda de una cuenta con líneas no cambia (las líneas ya respetan la moneda de la cuenta).
 * Devuelve el mensaje del 409 o null. Sin cambio de moneda no lee nada.
 */
export async function conflictoCambioMoneda(id: string, monedaNueva: unknown, monedaActual: unknown): Promise<string | null> {
  const norm = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (norm(monedaNueva) === norm(monedaActual)) return null;
  const n = await cuentaConLineasDeAsiento(id);
  return n > 0 ? PLAN_DE_CUENTAS_MESSAGES.monedaConLineas(n) : null;
}
