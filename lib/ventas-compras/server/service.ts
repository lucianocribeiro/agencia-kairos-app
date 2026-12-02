import "server-only";

import type { Fields } from "@/lib/airtable/client";
import { findUniqueRaceLosers, losesUniqueRace } from "@/lib/airtable/integrity";
import { invalidFieldIds } from "@/lib/airtable/payload";
import { TABLES } from "@/lib/airtable/schema";
import { Compensation, rollbackAndLog, WRITE_MESSAGES } from "@/lib/abm/server/compensation";
import { injectFault } from "@/lib/abm/server/fault-injection";
import type { ServiceResult } from "@/lib/abm/types";
import type { Actor, Deps } from "@/lib/contabilidad/server/asientos";
import { camposContablesVenta, cargarContextoContableVentas, guardarAsientosDeVentas, revertirAsientosDeVentas } from "@/lib/contabilidad/server/ventas-importacion";
import { cuentasCategoriaVentas, cuentasOtrosTributosVentas, type AsientoVenta } from "@/lib/contabilidad/ventas";
import { controlVenta } from "@/lib/contabilidad/ventas-importacion";
import { readFirstSheet, XlsxError } from "@/lib/xlsx/read";
import { COLUMNS, type Kind } from "../columns";
import { evaluar, type Evaluacion } from "../rules";
import { buildRows, findHeader, proveedoresNuevos, resumir, type Cell, type Source } from "../rows";
import { TANDA_MAX } from "../tandas";
import { EDICION_KEYS, OBSERVACIONES_MAX, type Contexto, type Ediciones, type FilaBase, type Preview, type ResultadoImportacion } from "../types";
import { loadImportContext } from "./context";

/**
 * Importación ARCA (Admin). Sin estado: la vista previa y la confirmación reciben el
 * mismo archivo y lo vuelven a leer; la confirmación recalcula todo en el servidor y
 * solo acepta del cliente las ediciones (validadas). Ver AGENTS.md, «Importación ARCA».
 */

export const IMPORT_MESSAGES = {
  edicionInvalida: (fila: number, motivo: string, source: Source = "excel") =>
    `Revisá ${source === "arca" ? "el comprobante" : "la fila"} ${fila}: ${motivo}`,
  edicionesFormato: "Las ediciones no tienen el formato esperado.",
  proveedorEnParalelo: (nombre: string) =>
    `Otra importación creó al mismo tiempo el proveedor «${nombre}». No se importó nada; probá de nuevo.`,
  error: "Ocurrió un error. Probá de nuevo.",
  tandaFaltan: "Indicá qué comprobantes importar.",
  tandaFormato: "La lista de comprobantes a importar no tiene el formato esperado.",
  tandaGrande: (n: number) => `Se pueden importar hasta ${TANDA_MAX} comprobantes por vez (llegaron ${n}).`,
  asientoRevertido: (fila: number, motivo: string, source: Source = "excel") =>
    `No se pudo registrar el asiento ${source === "arca" ? "del comprobante" : "de la fila"} ${fila}: ${motivo} No se importó ningún comprobante de esta tanda; podés reintentar.`,
  ...WRITE_MESSAGES,
} as const;

const fail = (status: 400 | 409 | 500 | 503, error: string): ServiceResult<never> => ({ ok: false, status, error });

type Parsed = { filas: FilaBase[]; ctx: Contexto };
type Sheet = readonly (readonly Cell[])[];

/** Archivo .xlsx → hoja (Cell[][]). */
function readFile(file: Uint8Array): ServiceResult<Sheet> {
  try {
    return { ok: true, data: readFirstSheet(file) };
  } catch (err) {
    if (err instanceof XlsxError) return fail(400, err.message);
    throw err;
  }
}

/** Hoja (del .xlsx o armada desde ARCA) → filas con estado y el contexto de la base. */
async function parseSheet(kind: Kind, sheet: Sheet, source: Source, invalidas?: ReadonlyMap<number, string>): Promise<ServiceResult<Parsed>> {
  const header = findHeader(kind, sheet, source);
  if ("error" in header) return fail(400, header.error);
  // Ventas (CC-F6-04b): el Plan de cuentas y la cuenta de ingresos por defecto, para el Control y los selectores.
  const [{ refs, ctx }, contable] = await Promise.all([loadImportContext(kind), kind === "ventas" ? cargarContextoContableVentas() : Promise.resolve(undefined)]);
  if (contable) ctx.contable = contable;
  const filas = buildRows(kind, sheet, header, refs, source, invalidas);
  if ("error" in filas) return fail(400, filas.error);
  return { ok: true, data: { filas, ctx } };
}

async function parse(kind: Kind, file: Uint8Array): Promise<ServiceResult<Parsed>> {
  const sheet = readFile(file);
  return sheet.ok ? parseSheet(kind, sheet.data, "excel") : sheet;
}

export async function previewImport(kind: Kind, file: Uint8Array): Promise<ServiceResult<Preview>> {
  return previewParsed(kind, await parse(kind, file));
}

/** Vista previa desde una hoja ya armada (ARCA, CC-F5-03). Mismo resultado que el .xlsx. */
export async function previewSheet(kind: Kind, sheet: Sheet, source: Source, invalidas?: ReadonlyMap<number, string>): Promise<ServiceResult<Preview>> {
  return previewParsed(kind, await parseSheet(kind, sheet, source, invalidas));
}

function previewParsed(kind: Kind, parsed: ServiceResult<Parsed>): ServiceResult<Preview> {
  if (!parsed.ok) return parsed;
  const { filas, ctx } = parsed.data;
  return { ok: true, data: { tipo: kind, filas, contexto: ctx, resumen: resumir(filas), proveedoresNuevos: proveedoresNuevos(filas) } };
}

// ── Ediciones ───────────────────────────────────────────────────────────────

export const EDICION_MOTIVOS = {
  mes: "el mes devengado no es válido.",
  proyecto: "elegí un proyecto activo.",
  unidad: "elegí una unidad de negocio válida.",
  categoria: (kind: Kind) => `elegí una categoría de ${kind === "ventas" ? "ingreso" : "gasto"}.`,
  socio: "elegí un socio válido.",
  cuenta: "elegí una cuenta de ingresos permitida.",
  cuentaOt: "elegí una cuenta de Otros Tributos permitida.",
  observaciones: `las observaciones superan los ${OBSERVACIONES_MAX} caracteres.`,
} as const;

/**
 * Valida una edición contra el contexto (la misma regla en la importación y en la
 * edición de un comprobante). `proyectoActual`: el proyecto ya linkeado se puede
 * mantener aunque no esté Activo. Devuelve el motivo o null.
 */
export function validarEdicion(kind: Kind, ed: Ediciones, ctx: Contexto, proyectoActual: string | null = null): string | null {
  if (ed.mesDevengado && !/^\d{4}-(0[1-9]|1[0-2])$/.test(ed.mesDevengado)) return EDICION_MOTIVOS.mes;
  if (ed.proyecto && ed.proyecto !== proyectoActual && !ctx.proyectos.some((p) => p.id === ed.proyecto && p.activo)) return EDICION_MOTIVOS.proyecto;
  if (ed.unidadNegocio && !ctx.unidades.some((u) => u.id === ed.unidadNegocio)) return EDICION_MOTIVOS.unidad;
  const tipoCategoria = kind === "ventas" ? "Ingreso" : "Gasto";
  if (ed.categoria && !ctx.categorias.some((c) => c.id === ed.categoria && c.tipo === tipoCategoria)) return EDICION_MOTIVOS.categoria(kind);
  if (ed.socio && (kind !== "compras" || !ctx.socios.some((s) => s.id === ed.socio))) return EDICION_MOTIVOS.socio;
  // Cuentas (solo la importación de Ventas, CC-F6-04b): tienen que ser de las permitidas.
  if (ed.cuenta && (kind !== "ventas" || !ctx.contable || !cuentasCategoriaVentas(ctx.contable.plan).some((c) => c.id === ed.cuenta))) return EDICION_MOTIVOS.cuenta;
  if (ed.cuentaOt && (kind !== "ventas" || !ctx.contable || !cuentasOtrosTributosVentas(ctx.contable.plan).some((c) => c.id === ed.cuentaOt))) return EDICION_MOTIVOS.cuentaOt;
  if (ed.observaciones && [...ed.observaciones].length > OBSERVACIONES_MAX) return EDICION_MOTIVOS.observaciones;
  return null;
}

/** Valida las ediciones (por Clave ARCA) contra el contexto. Solo cuentan las filas nuevas. */
export function validarEdiciones(kind: Kind, raw: unknown, filas: readonly FilaBase[], ctx: Contexto, source: Source = "excel"): { ediciones: Map<string, Ediciones> } | { error: string } {
  const out = new Map<string, Ediciones>();
  if (raw === undefined || raw === null) return { ediciones: out };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: IMPORT_MESSAGES.edicionesFormato };
  const nuevas = new Map(filas.filter((f) => f.estado === "nueva" && f.clave).map((f) => [f.clave!, f]));
  for (const [clave, value] of Object.entries(raw as Record<string, unknown>)) {
    const fila = nuevas.get(clave);
    if (!fila) continue; // ya importada, duplicada o con error: sus ediciones no se usan
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: IMPORT_MESSAGES.edicionesFormato };
    const ed: Ediciones = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (!(EDICION_KEYS as readonly string[]).includes(key) || typeof v !== "string") return { error: IMPORT_MESSAGES.edicionesFormato };
      ed[key as keyof Ediciones] = v.trim();
    }
    const motivo = validarEdicion(kind, ed, ctx);
    if (motivo) return { error: IMPORT_MESSAGES.edicionInvalida(fila.fila, motivo, source) };
    out.set(clave, ed);
  }
  return { ediciones: out };
}

// ── Escritura ───────────────────────────────────────────────────────────────

/**
 * Campos a escribir: columnas ARCA, Tipo comprobante, Clave ARCA, Cliente (Ventas) o
 * Proveedor (Compras), y solo lo que el usuario editó (más, en Compras, la Categoría
 * por defecto del proveedor). Los valores efectivos por defecto no se escriben.
 */
export function camposDeFila(kind: Kind, fila: FilaBase, ed: Ediciones, ev: Evaluacion, proveedorId: string | null): Fields {
  const F = TABLES[kind].fields as Record<string, string>;
  const out: Fields = {};
  for (const col of COLUMNS[kind]) {
    const v = fila.datos[col.key];
    if (v === null || v === "") continue;
    out[F[col.key]] = v;
  }
  out[F.claveArca] = fila.clave;
  out[F.tipoComprobante] = [fila.tipoComprobanteId];
  if (kind === "ventas" && ev.cliente) out[F.cliente] = [ev.cliente.id];
  if (kind === "compras" && proveedorId) out[F.proveedor] = [proveedorId];
  if (ed.mesDevengado) out[F.mesDevengado] = `${ed.mesDevengado}-01`;
  if (ed.proyecto) out[F.proyecto] = [ed.proyecto];
  if (ed.unidadNegocio) out[F.unidadNegocio] = [ed.unidadNegocio];
  // Ventas (CC-F6-04b): la Categoría vieja ya no se escribe (queda legacy hasta F6-10); van las cuentas (lib/contabilidad).
  if (kind === "compras" && ev.categoria) out[F.categoria] = [ev.categoria]; // la elegida o la del proveedor
  if (kind === "compras" && ed.socio) out[F.socio] = [ed.socio];
  if (ed.observaciones) out[F.observaciones] = ed.observaciones;
  return out;
}

/** Quién confirma y, en Ventas, qué filas (Claves ARCA) importa este pedido (una tanda, CC-F6-04b). */
export interface OpcionesConfirmacion {
  actor: Actor;
  /** Ventas: las Claves ARCA de esta tanda (1 a TANDA_MAX). Compras: no se usa. */
  claves?: unknown;
  /** Solo tests: ritmo del motor contable. */
  deps?: Deps;
}

export async function confirmImport(kind: Kind, file: Uint8Array, edicionesRaw: unknown, opciones: OpcionesConfirmacion): Promise<ServiceResult<ResultadoImportacion>> {
  return confirmParsed(kind, await parse(kind, file), edicionesRaw, "excel", opciones);
}

/**
 * Confirmación desde una hoja ya armada (ARCA, CC-F5-03): la misma validación de ediciones,
 * compensación, rollback, verificaciones posteriores y puntos de falla que el .xlsx.
 */
export async function confirmSheet(
  kind: Kind,
  sheet: Sheet,
  edicionesRaw: unknown,
  source: Source,
  invalidas: ReadonlyMap<number, string> | undefined,
  opciones: OpcionesConfirmacion,
): Promise<ServiceResult<ResultadoImportacion>> {
  return confirmParsed(kind, await parseSheet(kind, sheet, source, invalidas), edicionesRaw, source, opciones);
}

/** Las Claves ARCA de la tanda: lista de 1 a TANDA_MAX textos, sin repetir. */
function leerClaves(raw: unknown): { claves: string[] } | { error: string } {
  if (raw === undefined || raw === null) return { error: IMPORT_MESSAGES.tandaFaltan };
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((c) => typeof c !== "string" || c === "")) return { error: IMPORT_MESSAGES.tandaFormato };
  if (new Set(raw).size !== raw.length) return { error: IMPORT_MESSAGES.tandaFormato };
  if (raw.length > TANDA_MAX) return { error: IMPORT_MESSAGES.tandaGrande(raw.length) };
  return { claves: raw as string[] };
}

async function confirmParsed(kind: Kind, parsed: ServiceResult<Parsed>, edicionesRaw: unknown, source: Source, opciones: OpcionesConfirmacion): Promise<ServiceResult<ResultadoImportacion>> {
  if (!parsed.ok) return parsed;
  // Ventas: la tanda (Claves ARCA, hasta TANDA_MAX) antes de validar ediciones o escribir nada.
  const tanda = kind === "ventas" ? leerClaves(opciones.claves) : null;
  if (tanda && "error" in tanda) return fail(400, tanda.error);
  const { filas, ctx } = parsed.data;
  const validated = validarEdiciones(kind, edicionesRaw, filas, ctx, source);
  if ("error" in validated) return fail(400, validated.error);

  const table = TABLES[kind];
  const P = TABLES.proveedores;
  let nuevas = filas.filter((f) => f.estado === "nueva");
  const resultado: ResultadoImportacion = {
    importadas: 0,
    omitidas: { yaImportadas: filas.filter((f) => f.estado === "ya_importada").length, duplicadasEnArchivo: filas.filter((f) => f.estado === "duplicada").length, enParalelo: 0 },
    conError: filas.filter((f) => f.estado === "error").map((f) => ({ fila: f.fila, motivo: f.error ?? "" })),
    proveedoresCreados: [],
  };
  if (tanda) {
    // Ventas, una tanda: solo las filas nuevas pedidas. Las pedidas que ya están importadas (p. ej. un
    // reintento) cuentan como «ya importadas» de esta tanda; el resto del archivo lo informa la pantalla.
    const pedidas = new Set(tanda.claves);
    resultado.omitidas = { yaImportadas: filas.filter((f) => f.estado === "ya_importada" && f.clave && pedidas.has(f.clave)).length, duplicadasEnArchivo: 0, enParalelo: 0 };
    resultado.conError = [];
    nuevas = nuevas.filter((f) => pedidas.has(f.clave!));
  }
  if (nuevas.length === 0) return { ok: true, data: resultado };

  const provNuevos = kind === "compras" ? proveedoresNuevos(nuevas) : [];
  const provFields: Fields[] = provNuevos.map((p) => ({ [P.fields.nombre]: p.nombre, [P.fields.cuit]: p.cuit }));
  const evaluadas = nuevas.map((f) => {
    const ed = validated.ediciones.get(f.clave!) ?? {};
    return { fila: f, ed, ev: evaluar(kind, f, ed, ctx) };
  });
  // Ventas (CC-F6-04b): el mismo Control que la vista previa; una fila bloqueada → 400 sin escribir nada.
  const asientos: AsientoVenta[] = [];
  const contables: Fields[] = [];
  if (kind === "ventas") {
    for (const { fila, ed, ev } of evaluadas) {
      const c = controlVenta(fila, ed, ev, ctx.contable!);
      if (!c.ok) return fail(400, IMPORT_MESSAGES.edicionInvalida(fila.fila, c.control, source));
      asientos.push(c.asiento);
      contables.push(camposContablesVenta(c.categoria, c.otrosTributos));
    }
  }
  const camposCompletos = (i: number, campos: Fields): Fields => (kind === "ventas" ? { ...campos, ...contables[i] } : campos);
  // Pre-validación de payloads (sin el ID del proveedor nuevo, que se agrega después).
  const sample = evaluadas.map(({ fila, ed, ev }, i) => camposCompletos(i, camposDeFila(kind, fila, ed, ev, fila.proveedor?.id ?? null)));
  const bad = [...provFields.map((f) => invalidFieldIds(P.id, f)), ...sample.map((f) => invalidFieldIds(table.id, f))].flat();
  if (bad.length > 0) {
    console.error("[importar] Payload inválido (bug del servidor)", { tabla: kind, campos: [...new Set(bad)] });
    return fail(500, IMPORT_MESSAGES.error);
  }

  const tx = new Compensation();
  let proveedorIds: string[] = [];
  let ids: string[];
  try {
    proveedorIds = await tx.createMany(P.id, provFields, (i) => injectFault(`import:proveedores:${i}`));
    const provPorCuit = new Map(provNuevos.map((p, i) => [p.cuit, proveedorIds[i]]));
    const rows = evaluadas.map(({ fila, ed, ev }, i) =>
      camposCompletos(i, camposDeFila(kind, fila, ed, ev, fila.proveedor?.id ?? (fila.proveedor ? (provPorCuit.get(fila.proveedor.cuit) ?? null) : null))),
    );
    ids = await tx.createMany(table.id, rows, (i) => injectFault(`import:${kind}:${i}`));
  } catch {
    return (await rollbackAndLog(tx, `importar ${kind}`)) ? fail(503, IMPORT_MESSAGES.revertido) : fail(500, IMPORT_MESSAGES.incompleto);
  }

  // Verificación posterior (fail-closed): proveedores (carrera → se deshace todo) y Claves ARCA
  // (las filas propias que pierden contra otra importación se borran y se informan).
  let losers: string[] = [];
  try {
    for (const [i, p] of provNuevos.entries()) {
      if (await losesUniqueRace(P.id, P.fields.cuit, p.cuit, proveedorIds[i], "create")) {
        const undone = await tx.rollback();
        console.error("[importar] Carrera de proveedor", { tabla: kind, id: proveedorIds[i], rollback: undone ? "ok" : "fallido" });
        return undone ? fail(409, IMPORT_MESSAGES.proveedorEnParalelo(p.nombre)) : fail(500, IMPORT_MESSAGES.incompleto);
      }
    }
    losers = await findUniqueRaceLosers(table.id, table.fields.claveArca, ids.map((id, i) => ({ id, value: evaluadas[i].fila.clave })));
    if (losers.length > 0) {
      await tx.discardCreated(table.id, losers);
      console.error("[importar] Claves ARCA importadas en paralelo: se descartan las propias", { tabla: kind, ids: losers });
    }
  } catch {
    const undone = await tx.rollback();
    console.error("[importar] Verificación posterior fallida", { tabla: kind, ids: tx.recordIds, rollback: undone ? "ok" : "fallido" });
    return undone ? fail(503, IMPORT_MESSAGES.noVerificado) : fail(500, IMPORT_MESSAGES.incompleto);
  }

  // Ventas (CC-F6-04b): el asiento de cada Venta que quedó, en secuencia. Las perdedoras de la carrera ya
  // se descartaron y nunca tuvieron asiento (el asiento va después de la verificación). Si un asiento
  // falla, se deshace TODA la tanda: primero los asientos (por el motor), después las Ventas.
  if (kind === "ventas") {
    const perdidas = new Set(losers);
    const quedan = ids.map((id, i) => ({ ventaId: id, asiento: asientos[i], fila: evaluadas[i].fila.fila })).filter((x) => !perdidas.has(x.ventaId));
    const r = await guardarAsientosDeVentas(quedan, opciones.actor, { antes: (i) => injectFault(`import:ventas:asiento:${i}`), deps: opciones.deps });
    if (!r.ok) {
      const fila = quedan[r.indice].fila;
      const { fallidas } = await revertirAsientosDeVentas(r.aRevertir, opciones.deps);
      if (fallidas.length === 0) {
        const undone = await rollbackAndLog(tx, `importar ventas (asiento de la fila ${fila})`);
        const motivo = "codigo" in r.fallo ? r.fallo.error : IMPORT_MESSAGES.error;
        return undone ? fail(503, IMPORT_MESSAGES.asientoRevertido(fila, motivo, source)) : fail(500, IMPORT_MESSAGES.incompleto);
      }
      // No se pudo sacar el asiento de alguna Venta: esas Ventas NO se borran (quedarían asientos colgando).
      const borrables = quedan.map((x) => x.ventaId).filter((id) => !fallidas.includes(id));
      try {
        await tx.discardCreated(table.id, borrables);
      } catch {
        // queda en el log de abajo
      }
      console.error("[importar] ventas: TANDA INCOMPLETA, asientos que no se pudieron revertir", { ventas: fallidas, otras: borrables });
      return fail(500, IMPORT_MESSAGES.incompleto);
    }
  }

  resultado.importadas = ids.length - losers.length;
  resultado.omitidas.enParalelo = losers.length;
  resultado.proveedoresCreados = provNuevos;
  return { ok: true, data: resultado };
}
