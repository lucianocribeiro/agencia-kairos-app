import "server-only";

import Link from "next/link";
import { connection } from "next/server";

import { InlineMessage } from "@/components/ui";
import { requireAdmin } from "@/lib/auth/guards";
import { queryDiario } from "@/lib/contabilidad/diario";
import { cargarDiario } from "@/lib/contabilidad/server/diario";
import { todayInBuenosAires } from "@/lib/horas/dates";

import { DiarioManager } from "../diario-manager";

export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Contabilidad › Diario (Admin), con guard propio. Lee en el servidor en cada request. Sin filtros: mes actual, Clase Normal. */
export async function DiarioPage({ searchParams }: { searchParams?: SearchParams }) {
  await requireAdmin();
  await connection();
  const sp = (await searchParams) ?? {};
  const now = new Date();
  const res = await cargarDiario(queryDiario((k) => (typeof sp[k] === "string" ? (sp[k] as string) : null)), "pagina", now);
  if (!res.ok) {
    if (res.status !== 400 && res.status !== 500) throw new Error(res.error);
    return (
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-strong">Diario</h1>
        <InlineMessage tone="danger">{res.error}</InlineMessage>
        <Link href="/contabilidad/diario" className="text-sm text-text underline">
          Volver al Diario sin filtros
        </Link>
      </div>
    );
  }
  return <DiarioManager today={todayInBuenosAires(now)} initial={res.data} />;
}
