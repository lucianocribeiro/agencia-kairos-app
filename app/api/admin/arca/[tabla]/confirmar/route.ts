import { NextResponse } from "next/server";

import { toResponse } from "@/lib/abm/server/http";
import { getArcaConfig, ARCA_CONFIG_MESSAGES } from "@/lib/arca/server/config";
import { MAX_PAYLOAD_CHARS, PAYLOAD_MESSAGES } from "@/lib/arca/server/payload";
import { confirmSync } from "@/lib/arca/server/sync";
import { adminRoute, readJsonBody } from "@/lib/auth/api";
import { isKind } from "@/lib/ventas-compras/columns";
import { MAX_EDICIONES_BYTES, rejectCrossOrigin } from "@/lib/ventas-compras/server/upload";

type Context = { params: Promise<{ tabla: string }> };

/**
 * Vercel Hobby: 300 s es el máximo; se fija explícito. Escribe como la importación del .xlsx; Ventas en
 * tandas de hasta 20 filas con su asiento (CC-F6-04b): ≈ 80 s el camino feliz, ≈ 130 s el peor caso.
 */
export const maxDuration = 300;

/** Payload firmado + ediciones + margen: por debajo del límite de 4,5 MB de Vercel. */
const MAX_BODY_BYTES = MAX_PAYLOAD_CHARS + MAX_EDICIONES_BYTES + 64 * 1024;

/**
 * POST /api/admin/arca/:tabla/confirmar · JSON { syncId, payload, ediciones } y, en Ventas,
 * { claves, final } (la tanda, hasta 20 Claves ARCA; `final: true` en la última). Verifica la
 * firma y los claims y vuelve a correr adaptador + parse + confirmación, igual que la
 * confirmación del .xlsx (sin estado). Una sincronización ya importada → 409; en Ventas el log
 * pasa a «Importada» recién con la tanda final.
 */
export const POST = adminRoute<Context>(
  async (request, user, { params }) => {
    const { tabla } = await params;
    if (!isKind(tabla)) return NextResponse.json({ error: "No encontramos esa importación." }, { status: 404 });
    const cross = rejectCrossOrigin(request);
    if (cross) return cross;
    if (!getArcaConfig()) return NextResponse.json({ error: ARCA_CONFIG_MESSAGES.noConfigurada }, { status: 503 });
    if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) return NextResponse.json({ error: PAYLOAD_MESSAGES.muyGrande }, { status: 413 });
    const body = await readJsonBody(request);
    if (body instanceof Response) return body;
    return toResponse(await confirmSync(tabla, user, body));
  },
  { noStore: true },
);
