import { NextResponse } from "next/server";

import { adminRoute, readJsonBody } from "@/lib/auth/api";
import { toRawValues, toResponse } from "@/lib/abm/server/http";
import { isKind } from "@/lib/ventas-compras/columns";
import { COMPROBANTE_INPUT_KEYS, deleteComprobante, updateComprobante } from "@/lib/ventas-compras/server/comprobantes";

type Context = { params: Promise<{ tabla: string; id: string }> };

const notFound = () => NextResponse.json({ error: "No encontramos esa lista." }, { status: 404 });

/** Editar regenera el asiento (8,4 a 8,8 s, 37 pedidos medidos) y una falla suma la restauración. */
export const maxDuration = 120;

/** PATCH /api/admin/comprobantes/:tabla/:id · edita solo los campos editables (allowlist); regenera el asiento si hace falta. */
export const PATCH = adminRoute<Context>(async (request, user, { params }) => {
  const { tabla, id } = await params;
  if (!isKind(tabla)) return notFound();
  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  return toResponse(await updateComprobante(tabla, id, toRawValues(body, COMPROBANTE_INPUT_KEYS[tabla]), { email: user.email }));
});

/** DELETE /api/admin/comprobantes/:tabla/:id · borra un comprobante con su asiento (el proveedor queda). */
export const DELETE = adminRoute<Context>(async (_request, _user, { params }) => {
  const { tabla, id } = await params;
  if (!isKind(tabla)) return notFound();
  return toResponse(await deleteComprobante(tabla, id));
});
