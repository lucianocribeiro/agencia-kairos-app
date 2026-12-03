import "server-only";

import { TABLES } from "@/lib/airtable/schema";

import type { AsientoInput } from "./asientos";
import { borrarAsientoPorId, enExclusivaDeOrigen, guardarAsiento, leerAsientosDeOrigen, leerPorIds, type Actor, type Deps, type FalloAsiento } from "./asientos";

/**
 * Lo que la importación con asiento hace con el motor, para Ventas (CC-F6-04b) y Compras (CC-F6-05b): el
 * mismo protocolo, parametrizado por la tabla de origen. `ventas-importacion.ts` y `compras-importacion.ts`
 * (servidor) lo envuelven con sus nombres. Los textos de los logs son los de Ventas con la palabra de cada
 * tabla («[importar] ventas: …» / «[importar] compras: …»).
 */

export type TablaImportacion = "ventas" | "compras";

const PALABRA: Record<TablaImportacion, { uno: string; Uno: string }> = {
  ventas: { uno: "venta", Uno: "Venta" },
  compras: { uno: "compra", Uno: "Compra" },
};

/** Un asiento que ESTE pedido creó y el motor confirmó (ID devuelto por `guardarAsiento`). */
export interface PropioDe {
  origenId: string;
  asientoId: string;
}

/** Lo que se guarda por cada comprobante: el asiento armado (origen, fecha, concepto, clase y líneas). */
export type AsientoArmado = Omit<AsientoInput, "vinculos">;

export type ResultadoAsientosDe =
  | { ok: true; propios: PropioDe[]; yaTenian: string[] }
  | { ok: false; indice: number; fallo: FalloAsiento | { error: string }; propios: PropioDe[]; yaTenian: string[]; fallida: string };

const vinculosDe = (tabla: TablaImportacion, id: string) => ({ venta: tabla === "ventas" ? [id] : [], compra: tabla === "compras" ? [id] : [], tesoreria: [] });

/**
 * Guarda el asiento de cada comprobante, EN SECUENCIA (protocolo completo del motor). Corta en el primero
 * que falla. `antes(i)` corre justo antes del asiento i (puntos de falla). Se anota el ID de cada asiento
 * propio. Un 409 `yaTieneAsiento` (otro pedido le registró el asiento mientras tanto) NO es una falla: va a
 * `yaTenian`, no se toca y se sigue.
 */
export async function guardarAsientosDe(
  tabla: TablaImportacion,
  items: readonly { origenId: string; asiento: AsientoArmado }[],
  actor: Actor,
  opciones: { antes?: (indice: number) => void; deps?: Deps } = {},
): Promise<ResultadoAsientosDe> {
  const propios: PropioDe[] = [];
  const yaTenian: string[] = [];
  for (const [i, { origenId, asiento }] of items.entries()) {
    const corte = (fallo: FalloAsiento | { error: string }) => ({ ok: false as const, indice: i, fallo, propios, yaTenian, fallida: origenId });
    try {
      opciones.antes?.(i);
    } catch {
      return corte({ error: "falla inyectada" });
    }
    let r: Awaited<ReturnType<typeof guardarAsiento>>;
    try {
      r = await guardarAsiento({ ...asiento, vinculos: vinculosDe(tabla, origenId) }, actor, opciones.deps);
    } catch {
      return corte({ error: "error inesperado" });
    }
    if (!r.ok && r.codigo === "yaTieneAsiento") {
      yaTenian.push(origenId);
      continue;
    }
    if (!r.ok) return corte(r);
    propios.push({ origenId, asientoId: r.data.id });
  }
  return { ok: true, propios, yaTenian };
}

/**
 * Revierte SOLO asientos propios, POR ID, en orden inverso (`borrarAsientoPorId` del motor). Los demás
 * asientos del comprobante nunca se tocan. Si el motor no responde OK se relee el asiento: si ya no existe,
 * quedó revertido igual; si sigue, el comprobante va a `fallidas` (no se borra, se informa). Nunca lanza.
 */
export async function revertirAsientosPropiosDe(tabla: TablaImportacion, propios: readonly PropioDe[], deps?: Deps): Promise<{ fallidas: string[]; revertidos: string[] }> {
  const { uno } = PALABRA[tabla];
  const fallidas: string[] = [];
  const revertidos: string[] = [];
  for (const { origenId, asientoId } of [...propios].reverse()) {
    try {
      const r = await borrarAsientoPorId({ tabla, id: origenId }, asientoId, deps);
      if (r.ok) {
        revertidos.push(asientoId);
        continue;
      }
      const sigue = (await leerPorIds(TABLES.asientos.id, [asientoId], [TABLES.asientos.fields.estado])).length > 0;
      if (!sigue) {
        console.error(`[importar] ${tabla}: el motor no respondió OK, pero el asiento propio ya no existe`, { [uno]: origenId, asiento: asientoId, codigo: r.codigo });
        revertidos.push(asientoId);
        continue;
      }
      console.error(`[importar] ${tabla}: no se pudo revertir el asiento propio`, { [uno]: origenId, asiento: asientoId, codigo: r.codigo });
      fallidas.push(origenId);
    } catch {
      fallidas.push(origenId);
    }
  }
  return { fallidas: fallidas.reverse(), revertidos };
}

/**
 * Borra los comprobantes creados por este pedido en un rollback. Cada uno, bajo el candado del origen del
 * motor: se releen sus asientos JUSTO antes del borrado; con un asiento ajeno no se borra (`conAsientoAjeno`);
 * con uno propio todavía vinculado tampoco (`conAsientoPropio`); sin asientos → `borrar(id)` (el llamador
 * borra y verifica por ID): `borradas` o `inciertas`. Nunca lanza.
 */
export async function borrarNuevosDe(
  tabla: TablaImportacion,
  ids: readonly string[],
  asientosPropios: ReadonlySet<string>,
  borrar: (id: string) => Promise<boolean>,
): Promise<{ borradas: string[]; conAsientoAjeno: string[]; conAsientoPropio: string[]; inciertas: string[] }> {
  const { uno, Uno } = PALABRA[tabla];
  const out = { borradas: [] as string[], conAsientoAjeno: [] as string[], conAsientoPropio: [] as string[], inciertas: [] as string[] };
  for (const id of ids) {
    const ref = { tabla, id };
    try {
      const destino = await enExclusivaDeOrigen(ref, async () => {
        const asientos = await leerAsientosDeOrigen(ref);
        if (asientos === null) return "borradas" as const; // ya no existe
        const ajenos = asientos.filter((a) => !asientosPropios.has(a.id));
        if (ajenos.length > 0) {
          console.error(`[importar] ${tabla}: no se borra una ${Uno} nueva: apareció un asiento ajeno`, { [uno]: id, asientos: ajenos.map((a) => ({ id: a.id, estado: a.estado })) });
          return "conAsientoAjeno" as const;
        }
        if (asientos.length > 0) return "conAsientoPropio" as const;
        return (await borrar(id)) ? ("borradas" as const) : ("inciertas" as const);
      });
      out[destino].push(id);
    } catch {
      out.inciertas.push(id);
    }
  }
  return out;
}

/** Los asientos (cualquier Estado) que todavía vinculan a cada comprobante, para el log. Nunca lanza. */
export async function asientosQueQuedanDe(tabla: TablaImportacion, ids: readonly string[]): Promise<Record<string, string[] | "ilegible">> {
  const out: Record<string, string[] | "ilegible"> = {};
  for (const id of ids) {
    try {
      out[id] = ((await leerAsientosDeOrigen({ tabla, id })) ?? []).map((a) => a.id);
    } catch {
      out[id] = "ilegible";
    }
  }
  return out;
}

/** ¿El comprobante tiene un asiento Vigente? null = no se pudo leer (fail-closed). */
export async function conAsientoVigenteDe(tabla: TablaImportacion, id: string): Promise<boolean | null> {
  try {
    const asientos = await leerAsientosDeOrigen({ tabla, id });
    if (asientos === null) return false;
    return asientos.some((a) => a.estado === "Vigente");
  } catch {
    return null;
  }
}
