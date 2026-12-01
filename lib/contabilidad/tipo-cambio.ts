/**
 * Tipo de cambio de la contabilidad (CC-F6-02b-FIX): el ÚNICO validador del TC de una línea de asiento
 * y de una aplicación. Client-safe y puro.
 *
 * El campo TC de Líneas de asiento tiene 4 decimales: un TC con más decimales no se acepta (si no,
 * Airtable guardaría otro número que el usado para calcular los pesos).
 */

export const TC_MAX_DECIMALES = 4;

/**
 * ¿Es un TC válido? Exactamente: número finito, mayor a 0 y con hasta 4 decimales (sin máximo). El
 * chequeo de decimales es exacto para el número tal como lo representa JavaScript: `tc.toFixed(4)`
 * redondea a 4 decimales y se exige que, leído de vuelta, sea EXACTAMENTE el mismo número (1.2345 →
 * "1.2345" → 1.2345 pasa; 1.23456 → "1.2346" → distinto, no pasa). Sin tolerancias de punto flotante.
 * Desde 1e21 `toFixed` devuelve notación exponencial («1e+21»), que se lee como el mismo número: un
 * entero grande pasa, como dice el contrato (todo número ≥ 2^53 es entero).
 *
 * El desborde NO se controla acá: lo controla la conversión (regla 7 de validarAsiento y
 * aplicarDinero), que rechaza un importe en pesos que no sea un entero seguro de centavos.
 */
export function esTcValido(tc: unknown): tc is number {
  if (typeof tc !== "number" || !Number.isFinite(tc) || tc <= 0) return false;
  return Number(tc.toFixed(TC_MAX_DECIMALES)) === tc;
}
