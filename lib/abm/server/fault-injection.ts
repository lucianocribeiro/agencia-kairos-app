import "server-only";

import { AirtableError } from "@/lib/airtable/errors";

/**
 * Inyección de fallas SOLO para el smoke test manual con `next dev`.
 *
 * Doble compuerta:
 * 1. `process.env.NODE_ENV === "development"`: Next reemplaza NODE_ENV por
 *    "production" al compilar `next build`, así que en producción la función
 *    queda en `return` y el resto es código muerto (check:bundle verifica que el
 *    nombre de la variable no quede en .next/server).
 * 2. La variable KAIROS_FAULT_INJECTION tiene que nombrar el punto, p. ej.
 *    `KAIROS_FAULT_INJECTION=cascade:clientes npm run dev`.
 *
 * Puntos: `cascade:proyectos:<n>` (antes del lote n de proyectos) y
 * `cascade:clientes` (antes de escribir el cliente); `estado:horas:<n>` (antes del lote n del
 * Estado de facturación en lote, CC-F4-08); `import:ventas:asiento:<i>` (antes del asiento de la
 * Venta i de la tanda, 0-based, CC-F6-04b); `edit:ventas|compras:asiento` y `borrar:ventas:venta` /
 * `borrar:compras:compra` (edición y borrado con asiento, CC-F6-04c y CC-F6-05c); `aplicaciones:crear:<i>` y
 * `aplicaciones:verificar` (CC-F6-06b); `cobranza:movimiento`, `cobranza:asiento` y `cobranza:verificar` (CC-F6-06c1).
 */
export function injectFault(point: string): void {
  if (process.env.NODE_ENV !== "development") return;
  const configured = process.env.KAIROS_FAULT_INJECTION;
  if (!configured || !configured.split(",").map((p) => p.trim()).includes(point)) return;
  console.warn(`[fault-injection] falla inyectada en ${point}`);
  throw new AirtableError({ code: "server_error", status: 500, message: `Falla inyectada (${point})` });
}
