import "server-only";

/**
 * Cierre mensual (CC-F6-02b): el ÚNICO punto por el que pasa toda escritura de asientos
 * (guardarAsiento, regenerarAsiento y borrarAsientoDeOrigen) antes de escribir. Hoy siempre
 * devuelve OK; el bloqueo del mes cerrado lo implementa CC-F6-07 acá, sin tocar los llamadores.
 */
export async function verificarMesAbierto(fecha: string): Promise<{ ok: true } | { ok: false; error: string }> {
  void fecha;
  return { ok: true };
}
