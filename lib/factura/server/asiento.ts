import "server-only";

import type { Actor } from "@/lib/contabilidad/server/asientos";
import { contableDeVentasPorId } from "@/lib/contabilidad/server/ventas-edicion";
import { cargarContextoContableVentas } from "@/lib/contabilidad/server/ventas-importacion";
import { updateComprobante } from "@/lib/ventas-compras/server/comprobantes";

import { FACTURA_MESSAGES } from "../factura";

/**
 * Asiento de la Venta de una Factura A autorizada (CC-F6-04d). Corre DESPUÉS del registro (Venta +
 * horas + links): la factura nunca se deshace y la Venta registrada nunca se borra por esto.
 *
 * - Ya tiene asiento Vigente → nada.
 * - Cuenta: la «Categoría cuenta» guardada en la Venta o, si no tiene, la «Cuenta de ingresos por
 *   defecto» (`cargarContextoContableVentas`, ya validada para una venta). Nunca otra: ni inventada ni la
 *   Categoría vieja. Sin ninguna → pendiente con el motivo.
 * - El asiento se registra por la MISMA edición de Ventas de CC-F6-04c (`updateComprobante`): candado del
 *   origen (reentrante), los mismos Controles que la importación (`controlVenta`: cuenta válida, Proyecto y
 *   UN que pida la cuenta, Cliente, moneda y TC), escritura verificada de la cuenta y, si el asiento falla,
 *   la Venta vuelve a como estaba (sin cuenta). Con la cuenta ya guardada y sin asiento, guardar la repara.
 * - Idempotente: dos corridas (reintento, doble clic, respuesta perdida, a la vez) terminan con un solo
 *   Vigente: la segunda espera el candado y encuentra el asiento al día.
 */
export type ResultadoAsientoFactura =
  | { ok: true; estado: "creado" | "yaTenia" }
  /** `accion`: hace falta que un Admin elija o corrija algo (409); si no, fue una falla (503: reintentar). */
  | { ok: false; motivo: string; accion: boolean };

export async function asegurarAsientoDeVentaFactura(ventaId: string, actor: Actor): Promise<ResultadoAsientoFactura> {
  try {
    const guardado = (await contableDeVentasPorId([ventaId])).get(ventaId);
    if (!guardado) return { ok: false, motivo: FACTURA_MESSAGES.asientoNoVerificado, accion: false };
    if (guardado.vigente) return { ok: true, estado: "yaTenia" };
    let raw: Record<string, string> = {};
    if (!guardado.cuenta) {
      const ctx = await cargarContextoContableVentas();
      if (!ctx.cuentaPorDefecto) return { ok: false, motivo: ctx.avisoPorDefecto ?? FACTURA_MESSAGES.sinCuentaPorDefecto, accion: true };
      raw = { cuenta: ctx.cuentaPorDefecto };
    }
    const r = await updateComprobante("ventas", ventaId, raw, actor);
    if (r.ok) {
      // La edición responde OK sin asiento si la cuenta GUARDADA ya no pasa los Controles (no repara desde
      // ahí): se confirma releyendo, nunca se da por hecho.
      if ((await contableDeVentasPorId([ventaId])).get(ventaId)?.vigente) return { ok: true, estado: "creado" };
      return { ok: false, motivo: FACTURA_MESSAGES.cuentaGuardadaNoSirve, accion: true };
    }
    return { ok: false, motivo: r.error, accion: r.status === 400 };
  } catch (err) {
    console.error("[factura] No se pudo registrar el asiento de la venta", { venta: ventaId, error: err instanceof Error ? err.name : "desconocido" });
    return { ok: false, motivo: FACTURA_MESSAGES.asientoNoVerificado, accion: false };
  }
}

/** Ventas (de facturas registradas) sin asiento Vigente, para la pantalla de facturas. LANZA si no se puede leer. */
export async function ventasSinAsiento(ventaIds: readonly string[]): Promise<Set<string>> {
  const contables = await contableDeVentasPorId(ventaIds);
  return new Set([...contables].filter(([, c]) => c.vigente === null).map(([id]) => id));
}
