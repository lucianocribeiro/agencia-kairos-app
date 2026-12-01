import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { queryDiario } from "@/lib/contabilidad/diario";
import { cargarDiario } from "@/lib/contabilidad/server/diario";

/** Vercel Hobby: 300 s es el máximo. Toda respuesta: no-store. */
export const maxDuration = 300;

/**
 * GET /api/admin/contabilidad/diario (solo Admin; Empleado y Cliente → 403)
 * · Query: desde, hasta (AAAA-MM-DD; sin las dos = mes actual), origen, clase (normal | no-documentado
 *   | todas; vacío = normal), cuenta, un, proyecto (IDs de registro) y pagina (50 asientos por página).
 * · Respuesta: { ok, range, filtros, items (los asientos de la página con sus líneas, centavos), pagina, paginas, cantidad, opciones }.
 */
export const GET = adminRoute(async (request) => {
  const q = request.nextUrl.searchParams;
  return toResponse(await cargarDiario(queryDiario((k) => q.get(k))));
}, { noStore: true });
