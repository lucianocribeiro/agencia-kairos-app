import "server-only";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { connection } from "next/server";

import { InlineMessage } from "@/components/ui";
import { requireAdmin } from "@/lib/auth/guards";
import { cargarAsiento } from "@/lib/contabilidad/server/diario";

import { AsientoDetalle } from "../asiento-detalle";

/** /contabilidad/diario/[id] (Admin): el detalle de un asiento, el mismo que muestra el panel «Ver asiento». */
export async function AsientoPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  await connection();
  const { id } = await params;
  const res = await cargarAsiento(id);
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
      <div className="flex flex-col gap-2">
        <Link href="/contabilidad/diario" className="flex w-fit items-center gap-1 text-sm text-muted hover:text-strong">
          <ArrowLeft aria-hidden="true" className="size-4" />
          Diario
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight text-strong">{res.ok && res.data.asiento.numero ? `Asiento ${res.data.asiento.numero}` : "Asiento"}</h1>
      </div>
      {res.ok ? <AsientoDetalle asiento={res.data.asiento} /> : <InlineMessage tone="danger">{res.error}</InlineMessage>}
    </div>
  );
}
