import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { pendientesDeCobranza } from "@/lib/contabilidad/server/cobranzas";

/** Lee el Cliente, sus Ventas y sus asientos, sus cobranzas (para ver si alguna quedó incompleta) y la tabla Aplicaciones entera. */
export const maxDuration = 60;

/**
 * GET /api/admin/tesoreria/pendientes (solo Admin; Empleado y Cliente → 403) · CC-F6-06c1
 * · Query: tipo=cobranza (otro → 400 «Tipo no disponible todavía»), cliente (ID de registro).
 * · Respuesta: { ok, tipo, cliente: { id, nombre }, ventas: [{ id, comprobante, fecha, moneda, tc, total, aplicado,
 *   saldo }] (centavos de la moneda de la venta), noDisponibles: [{ id, comprobante, fecha, motivo }],
 *   cobranzasIncompletas: [{ movimientoId, motivo }] }. no-store.
 */
export const GET = adminRoute(async (request) => {
  const q = request.nextUrl.searchParams;
  return toResponse(await pendientesDeCobranza(q.get("tipo"), q.get("cliente")));
}, { noStore: true });
