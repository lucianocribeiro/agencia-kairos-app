import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { queryMayor } from "@/lib/contabilidad/mayores";
import { cargarMayor } from "@/lib/contabilidad/server/saldos";

/** Vercel Hobby: 300 s es el máximo. Toda respuesta: no-store. */
export const maxDuration = 300;

/**
 * GET /api/admin/contabilidad/mayores (solo Admin; Empleado y Cliente → 403)
 * · Query: cuenta (ID; imputable o título), desde, hasta (AAAA-MM-DD; sin las dos = mes actual), clase
 *   (normal | no-documentado | todas; vacío = normal), un, proyecto, cliente, proveedor (IDs) y pagina
 *   (50 movimientos por página).
 * · Respuesta: { ok, range, filtros, cuenta, columnas, primera (saldo anterior o el de la página
 *   anterior), movimientos, total, saldoAnterior, pagina, paginas, cantidad, avisos, opciones }.
 */
export const GET = adminRoute(async (request) => {
  const q = request.nextUrl.searchParams;
  return toResponse(await cargarMayor(queryMayor((k) => q.get(k))));
}, { noStore: true });
