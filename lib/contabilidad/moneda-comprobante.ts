/**
 * Moneda y tipo de cambio de un comprobante (Venta o Compra) para su asiento. Puro y client-safe.
 * Una sola lógica para los dos lados (CC-F6-05a): `monedaYTcDeVenta` y `monedaYTcDeCompra` la llaman
 * con sus mensajes, así nunca divergen (test de paridad en test/compras-contabilidad.test.ts).
 *
 * Reglas (CC-F6-04a-FIX, hallazgo F6-04a-01). La importación multiplica por el Tipo Cambio sea cual
 * sea la Moneda (`calcularImportes`), así que los dos tienen que decir lo mismo:
 * - Moneda vacía: pesos solo si el TC falta o es exactamente 1; con otro TC → error.
 * - «$» / «PES» con un TC presente distinto de 1 → error (nunca se ignora el TC).
 * - USD («DOL», «USD», «U$S», «US$») sin TC o con TC ≤ 0 → error (nunca se toma 1).
 * - Otra moneda → «moneda no soportada».
 * Un TC que no es un número finito cuenta como ausente. Un TC con más de 4 decimales no se redondea:
 * lo rechaza la regla 7 de validarAsiento (`esTcValido`) en la línea en USD.
 */
import { esPesos } from "@/lib/ventas-compras/rules";

import type { MonedaLinea } from "./asientos";

/** Los mensajes que cada lado (venta o compra) pone a los errores de moneda y TC. */
export interface MensajesMonedaTc {
  monedaNoSoportada: (moneda: string) => string;
  sinMonedaConTc: (tc: number) => string;
  pesosConTc: (moneda: string, tc: number) => string;
  usdSinTc: string;
}

/** Moneda del comprobante: pesos («$», «PES» o vacío) → ARS; «DOL», «USD», «U$S», «US$» → USD; otra → null. */
export function monedaDeComprobante(moneda: unknown): MonedaLinea | null {
  if (esPesos(moneda)) return "ARS";
  const m = String(moneda ?? "").trim().toUpperCase();
  return ["DOL", "USD", "U$S", "US$"].includes(m) ? "USD" : null;
}

/** Moneda y TC coherentes entre sí (ver el encabezado), o el error con los mensajes del lado que llama. */
export function monedaYTcDeComprobante(moneda: unknown, tipoCambio: unknown, M: MensajesMonedaTc): { moneda: MonedaLinea; tc: number } | { error: string } {
  const texto = String(moneda ?? "").trim();
  const tc = typeof tipoCambio === "number" && Number.isFinite(tipoCambio) ? tipoCambio : null;
  const m = monedaDeComprobante(moneda);
  if (m === null) return { error: M.monedaNoSoportada(texto) };
  if (m === "ARS") {
    if (tc === null || tc === 1) return { moneda: "ARS", tc: 1 };
    return { error: texto === "" ? M.sinMonedaConTc(tc) : M.pesosConTc(texto, tc) };
  }
  if (tc === null || tc <= 0) return { error: M.usdSinTc };
  return { moneda: "USD", tc };
}
