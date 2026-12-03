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
 * Dos instancias distintas no se ven entre sí (riesgo residual, como el candado por origen): lo cubre la
 * relectura de los links del proveedor antes de borrarlo (`borrarProveedoresSinVinculos`).
 */
const colas = new Map<string, Promise<void>>();
const tomados = new AsyncLocalStorage<ReadonlySet<string>>();

/** Cantidad de CUITs con una tanda en curso (para tests: se limpia al quedar libre). */
export function cuitsOcupados(): number {
  return colas.size;
}

async function porCuit<T>(cuit: string, fn: () => Promise<T>): Promise<T> {
  const propios = tomados.getStore();
  if (propios?.has(cuit)) return fn(); // reentrante: la misma cadena ya lo tiene
  const conCandado = () => tomados.run(new Set([...(propios ?? []), cuit]), fn);
  const previa = colas.get(cuit) ?? Promise.resolve();
  const actual = previa.then(conCandado);
  const cola = actual.then(
    () => undefined,
    () => undefined,
  );
  colas.set(cuit, cola);
  try {
    return await actual;
  } finally {
    if (colas.get(cuit) === cola) colas.delete(cuit);
  }
}

/** Corre `fn` con el candado de cada CUIT (sin repetir), tomados en orden ascendente. */
export function enExclusivaDeCuits<T>(cuits: readonly string[], fn: () => Promise<T>): Promise<T> {
  const orden = [...new Set(cuits)].sort();
  const correr = (i: number): Promise<T> => (i === orden.length ? fn() : porCuit(orden[i], () => correr(i + 1)));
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
