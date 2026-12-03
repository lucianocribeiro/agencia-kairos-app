import { toResponse } from "@/lib/abm/server/http";
import { adminRoute, readJsonBody } from "@/lib/auth/api";
import { registrarCobranza } from "@/lib/contabilidad/server/cobranzas";

/**
 * Una cobranza escribe el movimiento, el asiento (líneas en lotes) y las Aplicaciones, y relee todo. Con el
 * tope de 50 ventas queda lejos de este límite también si hay que compensar (medido, ver AGENTS.md).
 */
export const maxDuration = 120;

/**
 * POST /api/admin/tesoreria/cobranzas (solo Admin; Empleado y Cliente → 403) · CC-F6-06c1
 * · Body (JSON): requestId (UUID), fecha (AAAA-MM-DD), clienteId, cuentaId (Caja y Bancos), importe, tcAsignado?,
 *   aplicaciones: [{ ventaId, importe }], retenciones?: [{ cuentaId, importe }], descripcion?.
 *   Los importes y el TC son TEXTO en formato argentino («1.234,56»), como el resto de Tesorería.
 * · 201: { ok, movimientoId, asientoId, moneda, ventas: [{ ventaId, aplicado, saldo, estado }], diferencia } (centavos).
 */
export const POST = adminRoute(async (request, user) => {
  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  return toResponse(await registrarCobranza(body, { email: user.email }), 201);
}, { noStore: true });
