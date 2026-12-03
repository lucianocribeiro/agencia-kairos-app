import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import type { Linea } from "../asientos";
import { compararLineas, type LineaGuardada } from "../verificar-ventas";
import { leerAsientosDeOrigen, leerPorIds, type OrigenRef } from "./asientos";

/**
 * Lo que la edición de un comprobante con asiento comparte entre Ventas (CC-F6-04c) y Compras (CC-F6-05c):
 * la escritura verificada del comprobante, saber si su asiento está al día y cuál es el Vigente.
 */

const A = TABLES.asientos;
const L = TABLES.lineasAsiento;

export const idsDe = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Link → IDs ordenados; vacío / null / ausente → null; el resto, como texto. */
function normal(v: unknown): string | null {
  if (Array.isArray(v)) return v.length === 0 ? null : JSON.stringify([...v].map(String).sort());
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}

/** ¿El registro releído tiene exactamente lo que se mandó (cada clave)? */
export const mismosCampos = (enviado: Fields, leido: Fields) => Object.keys(enviado).every((k) => normal(enviado[k]) === normal(leido[k]));

/**
 * PATCH del comprobante y relectura por ID: OK solo si quedó exactamente lo que se mandó. Un PATCH que
 * responde error se resuelve releyendo (pudo aplicarse igual); un intento más si no quedó. Nunca lanza.
 */
export async function escribirVerificado(tableId: string, id: string, fields: Fields): Promise<boolean> {
  const client = getAirtableClient();
  for (let intento = 0; intento < 2; intento++) {
    try {
      await client.update(tableId, [{ id, fields }], { returnFields: [] });
    } catch {
      // se decide releyendo
    }
    try {
      const r = await client.get(tableId, id, { fields: Object.keys(fields) });
      if (!r) return false;
      if (mismosCampos(fields, r.fields)) return true;
    } catch {
      // ilegible: otro intento
    }
  }
  return false;
}

const uno = (v: unknown) => idsDe(v)[0] ?? null;
const numero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Estado del asiento de un comprobante frente a lo que pide: «alDia» (un Vigente con exactamente esas
 * líneas), «falta» (ningún Vigente: «Falta asiento») o «distinto» (otras líneas, o más de un Vigente). Con
 * la misma comparación que `--verify` (`compararLineas`). LANZA si no se puede leer.
 */
export async function estadoDelAsiento(ref: OrigenRef, esperadas: readonly Linea[]): Promise<"alDia" | "falta" | "distinto" | "sinOrigen"> {
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return "sinOrigen";
  const vigentes = existentes.filter((a) => a.estado === "Vigente");
  if (vigentes.length === 0) return "falta";
  if (vigentes.length > 1) return "distinto";
  const F = L.fields;
  const leidas = vigentes[0].lineas.length === 0 ? [] : await leerPorIds(L.id, vigentes[0].lineas, [F.asiento, F.orden, F.cuenta, F.debe, F.haber, F.monedaOriginal, F.importeMonedaOriginal, F.tc, F.unidadNegocio, F.proyecto, F.cliente, F.proveedor]);
  const guardadas: LineaGuardada[] = leidas
    .filter((r) => idsDe(r.fields[F.asiento]).includes(vigentes[0].id))
    .map((r) => ({
      orden: numero(r.fields[F.orden]),
      cuenta: uno(r.fields[F.cuenta]),
      debe: numero(r.fields[F.debe]),
      haber: numero(r.fields[F.haber]),
      monedaOriginal: typeof r.fields[F.monedaOriginal] === "string" ? (r.fields[F.monedaOriginal] as string) : null,
      importeOriginal: numero(r.fields[F.importeMonedaOriginal]),
      tc: numero(r.fields[F.tc]),
      unidadNegocio: uno(r.fields[F.unidadNegocio]),
      proyecto: uno(r.fields[F.proyecto]),
      cliente: uno(r.fields[F.cliente]),
      proveedor: uno(r.fields[F.proveedor]),
    }));
  return compararLineas(esperadas, guardadas).length === 0 ? "alDia" : "distinto";
}

/**
 * El asiento Vigente de cada comprobante (para «Ver asiento» de las listas, Admin): lee por ID los asientos
 * vinculados y se queda con el Vigente que además vincula al comprobante. LANZA si no se puede leer.
 */
export async function asientosVigentesDe(tabla: "ventas" | "compras", comprobantes: readonly { id: string; vinculados: readonly string[] }[]): Promise<Map<string, string>> {
  const link = tabla === "ventas" ? A.fields.venta : A.fields.compra;
  const out = new Map<string, string>();
  const todos = [...new Set(comprobantes.flatMap((c) => c.vinculados))];
  if (todos.length === 0) return out;
  const leidos = await leerPorIds(A.id, todos, [A.fields.estado, link]);
  const vigentes = leidos.filter((a) => a.fields[A.fields.estado] === "Vigente");
  for (const c of comprobantes) {
    const a = vigentes.find((x) => c.vinculados.includes(x.id) && idsDe(x.fields[link]).includes(c.id));
    if (a) out.set(c.id, a.id);
  }
  return out;
}
