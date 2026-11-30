import "server-only";

/**
 * Parte de servidor del Plan de cuentas (CC-F6-01).
 *
 * PUNTO DE EXTENSIÓN PARA F6-02: `cuentaConLineasDeAsiento` es el chequeo «la cuenta tiene
 * líneas de asiento» del borrado (Maestros › Plan de cuentas, `bloqueoDeBorrado` en
 * lib/abm/server/maestros-config.ts). La tabla de líneas todavía no existe, así que hoy no
 * bloquea nada. F6-02 lo completa (leer las líneas de la cuenta y devolver el mensaje del 409,
 * p. ej. «No se puede borrar: la cuenta tiene N líneas de asiento. Pasala a Inactiva.») y, si
 * las líneas linkean a la cuenta, suma el inverso a REFERENCE_FIELDS.planDeCuentas.
 *
 * Devuelve el mensaje del 409 o null si se puede borrar.
 */
export async function cuentaConLineasDeAsiento(id: string): Promise<string | null> {
  void id;
  return null;
}
