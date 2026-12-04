import "server-only";

import { connection } from "next/server";

import { TesoreriaManager, type TesoreriaInicial } from "@/components/tesoreria/tesoreria-manager";
import { requireAdmin } from "@/lib/auth/guards";
import type { CuentaPlan } from "@/lib/contabilidad/cobranza-formulario";
import { cargarCuentasCompras } from "@/lib/contabilidad/server/cuentas-compras";
import { todayInBuenosAires } from "@/lib/horas/dates";
import { listTesoreria, loadTesoreriaCtx } from "@/lib/tesoreria/server/movimientos";

/** Tesorería (Admin), con guard propio. Por defecto: la primera cuenta (por nombre) y el año actual. */
export async function TesoreriaPage() {
  await requireAdmin();
  await connection();
  const now = new Date();
  const [ctx, plan] = await Promise.all([loadTesoreriaCtx(), cargarPlan()]);
  const cuenta = ctx.cuentas[0]?.id;
  let initial: TesoreriaInicial | null = null;
  if (cuenta) {
    const res = await listTesoreria({ cuenta }, now);
    if (!res.ok) throw new Error(res.error);
    initial = res.data as unknown as TesoreriaInicial;
  }
  return <TesoreriaManager today={todayInBuenosAires(now)} initial={initial} plan={plan} />;
}

/**
 * El Plan de cuentas para «Nueva operación» (CC-F6-06c2): Caja y Bancos con su Moneda, retenciones y las
 * cuentas del asiento de la vista previa. Si no se puede leer, la Tesorería de siempre sigue andando y el
 * formulario lo avisa (null).
 */
async function cargarPlan(): Promise<CuentaPlan[] | null> {
  try {
    return (await cargarCuentasCompras()).map(({ id, codigo, nombre, imputable, estado, moneda, requiereUN, requiereProyecto }) => ({ id, codigo, nombre, imputable, estado, moneda, requiereUN, requiereProyecto }));
  } catch (err) {
    console.error("[tesoreria] No se pudo leer el Plan de cuentas para Nueva operación", err instanceof Error ? err.name : "desconocido");
    return null;
  }
}
