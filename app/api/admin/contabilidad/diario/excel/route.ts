import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { queryDiario } from "@/lib/contabilidad/diario";
import { cargarDiario, diarioXlsx } from "@/lib/contabilidad/server/diario";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx/write";

export const maxDuration = 300;

/**
 * GET /api/admin/contabilidad/diario/excel?… (mismos filtros que la pantalla) · el Diario como .xlsx:
 * las mismas filas y columnas que la pantalla (filasDiario), con todos los asientos filtrados (no solo
 * la página), hasta 5.000.
 */
export const GET = adminRoute(async (request) => {
  const q = request.nextUrl.searchParams;
  const res = await cargarDiario(queryDiario((k) => q.get(k)), "todo");
  if (!res.ok) return toResponse(res);
  const { bytes, filename } = diarioXlsx(res.data);
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "content-type": XLSX_CONTENT_TYPE,
      "content-disposition": `attachment; filename="${filename}"`,
      "content-length": String(bytes.length),
    },
  });
}, { noStore: true });
