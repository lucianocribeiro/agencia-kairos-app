import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { queryBalance } from "@/lib/contabilidad/saldos";
import { balanceXlsx, cargarBalance } from "@/lib/contabilidad/server/saldos";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx/write";

export const maxDuration = 300;

/**
 * GET /api/admin/contabilidad/balance/excel?…&vista=… · una vista del Balance como .xlsx (un archivo
 * por vista): las mismas filas y columnas que la pantalla, con los controles que no cierran arriba.
 */
export const GET = adminRoute(async (request) => {
  const q = request.nextUrl.searchParams;
  const res = await cargarBalance(queryBalance((k) => q.get(k)));
  if (!res.ok) return toResponse(res);
  const { bytes, filename } = balanceXlsx(res.data, res.data.vista);
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": XLSX_CONTENT_TYPE, "content-disposition": `attachment; filename="${filename}"`, "content-length": String(bytes.length) },
  });
}, { noStore: true });
