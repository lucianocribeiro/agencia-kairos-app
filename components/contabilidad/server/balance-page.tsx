import "server-only";

import Link from "next/link";
import { connection } from "next/server";

import { InlineMessage } from "@/components/ui";
import { requireAdmin } from "@/lib/auth/guards";
import { queryBalance } from "@/lib/contabilidad/saldos";
import { cargarBalance } from "@/lib/contabilidad/server/saldos";
import { todayInBuenosAires } from "@/lib/horas/dates";

import { BalanceManager } from "../balance-manager";
import type { SearchParams } from "./diario-page";

/**
 * Contabilidad › Balance (Admin), con guard propio. Lee en el servidor en cada request. Sin filtros:
 * del inicio del ejercicio actual a hoy, Clase Normal, pestaña Sumas y saldos.
 */
export async function BalancePage({ searchParams }: { searchParams?: SearchParams }) {
  await requireAdmin();
  await connection();
  const sp = (await searchParams) ?? {};
  const now = new Date();
  const res = await cargarBalance(queryBalance((k) => (typeof sp[k] === "string" ? (sp[k] as string) : null)), now);
  if (!res.ok) {
    if (res.status !== 400 && res.status !== 409 && res.status !== 500) throw new Error(res.error);
    return (
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-strong">Balance</h1>
        <InlineMessage tone="danger">{res.error}</InlineMessage>
        <Link href="/contabilidad/balance" className="text-sm text-text underline">
          Volver al Balance sin filtros
        </Link>
      </div>
    );
  }
  return <BalanceManager today={todayInBuenosAires(now)} ejercicioActual={res.data.ejercicioActual} initial={res.data} />;
}
