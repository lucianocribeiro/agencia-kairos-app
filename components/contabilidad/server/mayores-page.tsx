import "server-only";

import Link from "next/link";
import { connection } from "next/server";

import { InlineMessage } from "@/components/ui";
import { requireAdmin } from "@/lib/auth/guards";
import { queryMayor } from "@/lib/contabilidad/mayores";
import { cargarMayor } from "@/lib/contabilidad/server/saldos";
import { todayInBuenosAires } from "@/lib/horas/dates";

import { MayoresManager } from "../mayores-manager";
import type { SearchParams } from "./diario-page";

/** Contabilidad › Mayores (Admin), con guard propio. Lee en el servidor en cada request. Sin cuenta: solo los filtros. */
export async function MayoresPage({ searchParams }: { searchParams?: SearchParams }) {
  await requireAdmin();
  await connection();
  const sp = (await searchParams) ?? {};
  const now = new Date();
  const res = await cargarMayor(queryMayor((k) => (typeof sp[k] === "string" ? (sp[k] as string) : null)), "pagina", now);
  if (!res.ok) {
    if (res.status !== 400 && res.status !== 409 && res.status !== 500) throw new Error(res.error);
    return (
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-strong">Mayores</h1>
        <InlineMessage tone="danger">{res.error}</InlineMessage>
        <Link href="/contabilidad/mayores" className="text-sm text-text underline">
          Volver a Mayores sin filtros
        </Link>
      </div>
    );
  }
  return <MayoresManager today={todayInBuenosAires(now)} initial={res.data} />;
}
