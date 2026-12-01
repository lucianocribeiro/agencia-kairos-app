import { toResponse } from "@/lib/abm/server/http";
import { adminRoute } from "@/lib/auth/api";
import { cargarAsiento } from "@/lib/contabilidad/server/diario";

type Context = { params: Promise<{ id: string }> };

export const maxDuration = 300;

/** GET /api/admin/contabilidad/asientos/:id · un asiento con sus líneas y su número (lo usa el panel «Ver asiento»). */
export const GET = adminRoute<Context>(async (_request, _user, { params }) => {
  const { id } = await params;
  return toResponse(await cargarAsiento(id));
}, { noStore: true });
