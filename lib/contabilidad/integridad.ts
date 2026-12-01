/**
 * Integridad de los asientos por origen (CC-F6-02b-FIX). Client-safe, puro y SIN imports: también lo
 * importa `npm run setup:asientos -- --verify` con `node --experimental-strip-types` (solo sintaxis
 * TypeScript borrable).
 *
 * Invariante: un origen (Venta, Compra o movimiento de Tesorería) tiene a lo sumo UN asiento Vigente.
 * Airtable no tiene locks: si alguna vez hay varios, se converge con la regla «gana el más nuevo»
 * (createdTime del registro y, como desempate, el ID); los demás pasan a Anulado y se desvinculan.
 */

export interface AsientoEstado {
  id: string;
  /** createdTime del registro (ISO). */
  createdTime: string;
  estado: string | null;
  venta: readonly string[];
  compra: readonly string[];
  tesoreria: readonly string[];
}

export interface LineaEstado {
  id: string;
  asiento: readonly string[];
}

/** Más viejo primero: createdTime (como instante) y, si coincide, el ID. */
export function compararAntiguedad(a: { id: string; createdTime: string }, b: { id: string; createdTime: string }): number {
  const ta = Date.parse(a.createdTime);
  const tb = Date.parse(b.createdTime);
  if (ta !== tb && !Number.isNaN(ta) && !Number.isNaN(tb)) return ta - tb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Entre los asientos de UN origen, el Vigente que queda (el más nuevo) y los Vigentes que pierden.
 * Sin Vigentes: ganador null.
 */
export function elegirVigente(asientos: readonly AsientoEstado[]): { ganador: string | null; perdedores: string[] } {
  const vigentes = asientos.filter((a) => a.estado === "Vigente").sort(compararAntiguedad);
  if (vigentes.length === 0) return { ganador: null, perdedores: [] };
  return { ganador: vigentes[vigentes.length - 1].id, perdedores: vigentes.slice(0, -1).map((a) => a.id) };
}

export const BORRADOR_HUERFANO_MS = 10 * 60 * 1000;

export interface Duplicado {
  tabla: "ventas" | "compras" | "tesoreria";
  origen: string;
  /** Los Vigentes de ese origen, del más viejo al más nuevo (el último es el que queda). */
  asientos: string[];
}

export interface Inconsistencias {
  /** Orígenes con más de un asiento Vigente (error). */
  duplicados: Duplicado[];
  /** Borradores huérfanos: Anulado, sin vincular a ningún origen y con más de 10 minutos (aviso). */
  borradores: string[];
  /** Líneas sin asiento (aviso). */
  lineasSueltas: string[];
}

/**
 * Lo que hay que mirar en la base: duplicados (rompen el invariante) y restos de escrituras que no
 * se pudieron deshacer del todo. Solo informa; nunca decide borrar.
 */
export function detectarInconsistencias(asientos: readonly AsientoEstado[], lineas: readonly LineaEstado[], ahora: number): Inconsistencias {
  const porOrigen = new Map<string, { tabla: Duplicado["tabla"]; origen: string; asientos: AsientoEstado[] }>();
  for (const a of asientos) {
    if (a.estado !== "Vigente") continue;
    for (const tabla of ["venta", "compra", "tesoreria"] as const) {
      for (const origen of a[tabla]) {
        const nombre = tabla === "venta" ? "ventas" : tabla === "compra" ? "compras" : "tesoreria";
        const clave = `${nombre}:${origen}`;
        if (!porOrigen.has(clave)) porOrigen.set(clave, { tabla: nombre, origen, asientos: [] });
        porOrigen.get(clave)!.asientos.push(a);
      }
    }
  }
  const duplicados: Duplicado[] = [...porOrigen.values()]
    .filter((g) => g.asientos.length > 1)
    .map((g) => ({ tabla: g.tabla, origen: g.origen, asientos: [...g.asientos].sort(compararAntiguedad).map((a) => a.id) }))
    .sort((x, y) => (x.tabla + x.origen < y.tabla + y.origen ? -1 : 1));
  const borradores = asientos
    .filter((a) => a.estado === "Anulado" && a.venta.length + a.compra.length + a.tesoreria.length === 0)
    .filter((a) => {
      const t = Date.parse(a.createdTime);
      return !Number.isNaN(t) && ahora - t > BORRADOR_HUERFANO_MS;
    })
    .map((a) => a.id)
    .sort();
  const lineasSueltas = lineas
    .filter((l) => l.asiento.length === 0)
    .map((l) => l.id)
    .sort();
  return { duplicados, borradores, lineasSueltas };
}
