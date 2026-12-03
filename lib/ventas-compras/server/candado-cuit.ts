import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Candado por CUIT de la importación de Compras (CC-F6-05b-FIX1, B-01). Serializa DENTRO DE ESTE PROCESO
 * las tandas que comparten un CUIT de emisor: la lectura del contexto («¿existe el proveedor con este
 * CUIT?»), la creación de proveedores, las Compras, los asientos y el rollback de la tanda corren con el
 * candado de cada CUIT de la tanda. Así una segunda tanda ve el proveedor nuevo de la primera solo cuando
 * la primera terminó o se revirtió. Tandas sin CUITs en común no se esperan.
 *
 * Orden de candados: SIEMPRE los de CUIT primero (en orden de CUIT) y adentro los del origen del motor
 * (`enExclusivaDeOrigen`), nunca al revés: nada que tenga un candado de origen pide uno de CUIT (este
 * módulo solo lo usa `service.ts` al entrar a la confirmación de Compras). Sin ciclo → sin deadlock.
 *
 * Espera acotada (CC-F6-05b-FIX2): la toma EXTERNA (la cadena que todavía no tiene ningún CUIT) espera
 * como mucho `CUIT_ESPERA_MAX_MS` en total, sumando todos sus CUITs; pasado eso lanza `CuitOcupadoError`
 * sin haber corrido `fn` (nada se leyó ni se escribió) y deja la cola sin trabar a los de atrás. Una toma
 * reentrante no espera, y una anidada (ya se pudo haber escrito) no tiene plazo.
 *
 * Dos instancias distintas no se ven entre sí (riesgo residual, como el candado por origen): lo cubre la
 * relectura de los links del proveedor antes de borrarlo (`borrarProveedoresSinVinculos`).
 */
/** Espera máxima de la toma externa por los candados de CUIT de una tanda (ver `maxDuration` en AGENTS.md). */
export const CUIT_ESPERA_MAX_MS = 90_000;

export const CANDADO_CUIT_MESSAGES = {
  ocupado: "Hay otra importación de los mismos proveedores en curso. No se escribió nada; reintentá en unos minutos.",
} as const;

/** La toma externa venció esperando a otra tanda: la ruta responde 503 (`apiRoute`) y no se escribió nada. */
export class CuitOcupadoError extends Error {
  constructor() {
    super(CANDADO_CUIT_MESSAGES.ocupado);
    this.name = "CuitOcupadoError";
  }
}

const colas = new Map<string, Promise<void>>();
const tomados = new AsyncLocalStorage<ReadonlySet<string>>();

/** Cantidad de CUITs con una tanda en curso (para tests: se limpia al quedar libre). */
export function cuitsOcupados(): number {
  return colas.size;
}

/** Espera el turno (`previa`) como mucho hasta `limite` (ms desde la época); null = sin plazo. */
async function esperarTurno(previa: Promise<void>, limite: number | null): Promise<void> {
  if (limite === null) return previa;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const vencido = new Promise<never>((_, rechazar) => {
    timer = setTimeout(() => rechazar(new CuitOcupadoError()), Math.max(0, limite - Date.now()));
  });
  try {
    await Promise.race([previa, vencido]);
  } finally {
    clearTimeout(timer);
  }
}

async function porCuit<T>(cuit: string, limite: number | null, fn: () => Promise<T>): Promise<T> {
  const propios = tomados.getStore();
  if (propios?.has(cuit)) return fn(); // reentrante: la misma cadena ya lo tiene
  const previa = colas.get(cuit);
  let soltar!: () => void;
  const mio = new Promise<void>((r) => (soltar = r));
  // El que sigue espera a los de adelante Y a este: si este se va sin turno, sigue esperando solo a los de adelante.
  const cola = previa ? previa.then(() => mio) : mio;
  colas.set(cuit, cola);
  const limpiar = () => {
    if (colas.get(cuit) === cola) colas.delete(cuit);
  };
  let conTurno = !previa;
  try {
    if (previa) {
      await esperarTurno(previa, limite);
      conTurno = true;
    }
    return await tomados.run(new Set([...(propios ?? []), cuit]), fn);
  } finally {
    soltar();
    if (conTurno) limpiar();
    else void cola.then(limpiar); // venció: la entrada se limpia cuando termina el que lo tiene
  }
}

/** Corre `fn` con el candado de cada CUIT (sin repetir), tomados en orden ascendente. Lanza `CuitOcupadoError`. */
export function enExclusivaDeCuits<T>(cuits: readonly string[], fn: () => Promise<T>): Promise<T> {
  const orden = [...new Set(cuits)].sort();
  const limite = tomados.getStore() ? null : Date.now() + CUIT_ESPERA_MAX_MS;
  const correr = (i: number): Promise<T> => (i === orden.length ? fn() : porCuit(orden[i], limite, () => correr(i + 1)));
  return correr(0);
}

/**
 * Los CUITs de una tanda de Compras a partir de sus Claves ARCA («Código|PV|Número|Documento del emisor»,
 * `claveArca`), ANTES de leer el archivo: el candado se toma antes de leer el contexto. Lo que no tiene
 * forma de clave se ignora (la confirmación lo rechaza con 400 igual).
 */
export function cuitsDeClaves(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const c of raw) {
    if (typeof c !== "string") continue;
    const partes = c.split("|");
    const doc = partes.length === 4 ? partes[3] : "";
    if (/^\d+$/.test(doc)) out.add(doc);
  }
  return [...out].sort();
}
