import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { queryBalance } from "@/lib/contabilidad/saldos";
import { cargarBalance } from "@/lib/contabilidad/server/saldos";

/** Vercel Hobby: 300 s es el máximo. Toda respuesta: no-store. */
export const maxDuration = 300;

/**
 * GET /api/admin/contabilidad/balance (solo Admin; Empleado y Cliente → 403)
 * · Query: desde, hasta (AAAA-MM-DD, dentro de un mismo ejercicio; sin las dos = del inicio del
 *   ejercicio actual a hoy), clase (normal | no-documentado | todas; vacío = normal) y vista
 *   (sumas-y-saldos | situacion | resultados; solo elige la pestaña: se calculan las tres).
 * · Respuesta: { ok, range, clase, vista, secciones, inicioEjercicio, sumasYSaldos, situacion,
 *   resultados, controles, avisos }.
 */
export const GET = adminRoute(async (request) => {
  const q = request.nextUrl.searchParams;
  return toResponse(await cargarBalance(queryBalance((k) => q.get(k))));
}, { noStore: true });
