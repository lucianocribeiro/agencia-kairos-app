import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { queryMayor } from "@/lib/contabilidad/mayores";
import { cargarMayor, mayorXlsx } from "@/lib/contabilidad/server/saldos";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx/write";

export const maxDuration = 300;

/**
 * GET /api/admin/contabilidad/mayores/excel?… (mismos filtros que la pantalla) · el Mayor como .xlsx:
 * las mismas columnas y filas que la pantalla (saldo anterior, todos los movimientos del período y los
 * totales), hasta 5.000 movimientos.
 */
export const GET = adminRoute(async (request) => {
  const q = request.nextUrl.searchParams;
  const res = await cargarMayor(queryMayor((k) => q.get(k)), "todo");
  if (!res.ok) return toResponse(res);
  const { bytes, filename } = mayorXlsx(res.data);
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": XLSX_CONTENT_TYPE, "content-disposition": `attachment; filename="${filename}"`, "content-length": String(bytes.length) },
  });
}, { noStore: true });
