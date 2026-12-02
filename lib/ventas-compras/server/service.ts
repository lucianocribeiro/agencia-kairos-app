import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { findUniqueRaceLosers, losesUniqueRace } from "@/lib/airtable/integrity";
import { invalidFieldIds } from "@/lib/airtable/payload";
import { TABLES } from "@/lib/airtable/schema";
import { Compensation, rollbackAndLog, WRITE_MESSAGES } from "@/lib/abm/server/compensation";
import { injectFault } from "@/lib/abm/server/fault-injection";
import type { ServiceResult } from "@/lib/abm/types";
import type { Actor, Deps } from "@/lib/contabilidad/server/asientos";
import {
  asientosQueQuedan,
  camposContablesVenta,
  cargarContextoContableVentas,
  borrarVentasNuevas,
  estadoDeClavesVentas,
  faltaAsiento,
  guardarAsientosDeVentas,
  leerVentasImportadas,
  revertirAsientosPropios,
} from "@/lib/contabilidad/server/ventas-importacion";
import { cuentasCategoriaVentas, cuentasOtrosTributosVentas, monedaDeVenta, type AsientoVenta } from "@/lib/contabilidad/ventas";
import { controlVenta, edicionesEfectivas } from "@/lib/contabilidad/ventas-importacion";
import { readFirstSheet, XlsxError } from "@/lib/xlsx/read";
import { COLUMNS, type Kind } from "../columns";
import { calcularImportes, evaluar, soloDigitos, tcAplicado, type Evaluacion } from "../rules";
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
  asientoRevertido: (fila: number, motivo: string, source: Source = "excel", noRevertidas: readonly string[] = []) =>
    `No se pudo registrar el asiento ${source === "arca" ? "del comprobante" : "de la fila"} ${fila}: ${motivo} ${
      noRevertidas.length
        ? `Se deshizo la tanda salvo estas ventas, no revertidas (apareció un asiento ajeno; quedan importadas con ese asiento): ${noRevertidas.join(", ")}. Podés reintentar.`
        : "No se importó ningún comprobante de esta tanda; podés reintentar."
    }`,
  claveNoImportable: (clave: string) =>
    `El comprobante ${clave} no está entre los que se pueden importar de este archivo (no existe, ya está importado, está repetido o tiene un error). Volvé a cargar la vista previa.`,
  asientosNoLeidos: "No pudimos verificar los asientos de las ventas ya importadas. Probá de nuevo.",
  cuentasDeVentaExistente: (fila: number, source: Source = "excel") =>
    `${source === "arca" ? "El comprobante" : "La fila"} ${fila} es una venta ya creada («Falta asiento»): su asiento usa las cuentas que tiene guardadas y no se pueden cambiar desde la importación.`,
  yaImportadaDistinta: (clave: string) => `La clave ${clave} ya está importada con datos distintos a los del archivo. No se modificó nada.`,
  loteSinVerificar: (claves: readonly string[]) =>
    `El cambio quedó incompleto y no pudimos verificar qué se guardó. Avisá a un administrador. Volvé a cargar la vista previa del archivo: los comprobantes afectados aparecen «Falta asiento» o «Nueva». Claves ARCA de la tanda: ${claves.join(", ")}.`,
  tandaIncompleta: (sinAsiento: readonly string[], asientoTrabado: readonly string[], noRevertidas: readonly string[] = []) =>
    `El cambio quedó incompleto. Avisá a un administrador.${sinAsiento.length ? ` Ventas sin asiento (aparecen «Falta asiento» al volver a cargar el archivo): ${sinAsiento.join(", ")}.` : ""}${asientoTrabado.length ? ` Ventas cuyo asiento no se pudo sacar (no se borraron): ${asientoTrabado.join(", ")}.` : ""}${noRevertidas.length ? ` Ventas no revertidas (apareció un asiento ajeno): ${noRevertidas.join(", ")}.` : ""}`,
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
  if (kind === "ventas") {
    // CC-F6-04b-FIX: una Venta ya creada por la importación («Categoría cuenta») sin asiento Vigente no
    // está «ya importada»: queda «Falta asiento» y se repara al confirmar. Lectura fallida → 503 (nunca se
    // clasifica a ciegas).
    let existentes;
    try {
      existentes = await leerVentasImportadas(new Set(filas.filter((f) => f.estado === "ya_importada" && f.clave).map((f) => f.clave!)));
    } catch {
      console.error("[importar] ventas: no se pudieron leer los asientos de las ventas existentes");
      return fail(503, IMPORT_MESSAGES.asientosNoLeidos);
    }
    for (const f of filas) {
      const v = f.estado === "ya_importada" && f.clave ? existentes.get(f.clave) : undefined;
      if (v && faltaAsiento(v)) {
        f.estado = "falta_asiento";
        f.ventaExistente = { id: v.id, cuenta: v.cuenta, cuentaOt: v.cuentaOt, proyecto: v.proyecto, unidadNegocio: v.unidadNegocio, cliente: v.cliente };
      }
    }
  }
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

/**
 * Valida las ediciones (por Clave ARCA) contra el contexto. Solo cuentan las filas nuevas y, en Ventas,
 * las «Falta asiento» (de esas solo las cuentas: la Venta no se toca).
 */
export function validarEdiciones(kind: Kind, raw: unknown, filas: readonly FilaBase[], ctx: Contexto, source: Source = "excel"): { ediciones: Map<string, Ediciones> } | { error: string } {
  const out = new Map<string, Ediciones>();
  if (raw === undefined || raw === null) return { ediciones: out };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: IMPORT_MESSAGES.edicionesFormato };
  const nuevas = new Map(filas.filter((f) => (f.estado === "nueva" || f.estado === "falta_asiento") && f.clave).map((f) => [f.clave!, f]));
  for (const [clave, value] of Object.entries(raw as Record<string, unknown>)) {
    const fila = nuevas.get(clave);
    if (!fila) continue; // ya importada, duplicada o con error: sus ediciones no se usan
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: IMPORT_MESSAGES.edicionesFormato };
    const ed: Ediciones = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (!(EDICION_KEYS as readonly string[]).includes(key) || typeof v !== "string") return { error: IMPORT_MESSAGES.edicionesFormato };
      if (fila.estado === "falta_asiento") {
        // CC-F6-04b-FIX2: una Venta ya creada usa SOLO sus cuentas guardadas; pedir otra → 400. Lo demás
        // (Proyecto, UN, Mes, Observaciones) se ignora: la Venta no se toca.
        const guardada = key === "cuenta" ? fila.ventaExistente?.cuenta : key === "cuentaOt" ? fila.ventaExistente?.cuentaOt : undefined;
        if (guardada !== undefined && v.trim() !== "" && v.trim() !== (guardada ?? "")) return { error: IMPORT_MESSAGES.cuentasDeVentaExistente(fila.fila, source) };
        continue;
      }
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
  /**
   * Ventas: la sincronización ya está «Importada» (CC-F6-04b-FIX2). Solo se acepta un reintento de claves
   * que ya están en la base (respuesta perdida): si alguna todavía se importaría → 409 con este mensaje.
   */
  soloYaImportadas?: string;
  /** Solo tests: ritmo del motor contable. */
  deps?: Deps;
}

export async function confirmImport(kind: Kind, file: Uint8Array, edicionesRaw: unknown, opciones: OpcionesConfirmacion): Promise<ServiceResult<ResultadoImportacion>> {
  const r = await confirmParsed(kind, await parse(kind, file), edicionesRaw, "excel", opciones);
  if (r.ok) delete r.data.clavesArchivo;
  return r;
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
): Promise<ServiceResult<ResultadoImportacion & { clavesArchivo?: ReadonlySet<string> }>> {
  return confirmParsed(kind, await parseSheet(kind, sheet, source, invalidas), edicionesRaw, source, opciones);
}

/** Las Claves de la tanda: lista de 1 a TANDA_MAX textos, sin repetir (el formato; la elegibilidad, después). */
function leerClaves(raw: unknown): { claves: string[] } | { error: string } {
  if (raw === undefined || raw === null) return { error: IMPORT_MESSAGES.tandaFaltan };
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((c) => typeof c !== "string" || c === "")) return { error: IMPORT_MESSAGES.tandaFormato };
  if (new Set(raw).size !== raw.length) return { error: IMPORT_MESSAGES.tandaFormato };
  if (raw.length > TANDA_MAX) return { error: IMPORT_MESSAGES.tandaGrande(raw.length) };
  return { claves: raw as string[] };
}

/** Importable: nueva, o (Ventas) Venta existente sin asiento. */
const importable = (f: FilaBase) => f.estado === "nueva" || f.estado === "falta_asiento";

/** Claves del archivo que cuentan para «pendientes» y el log: todas las filas con Clave salvo las con error. */
export { estadoDeClavesVentas };
export const clavesDelArchivo = (filas: readonly FilaBase[]) => new Set(filas.filter((f) => f.clave && f.estado !== "error").map((f) => f.clave!));

async function confirmParsed(
  kind: Kind,
  parsed: ServiceResult<Parsed>,
  edicionesRaw: unknown,
  source: Source,
  opciones: OpcionesConfirmacion,
): Promise<ServiceResult<ResultadoImportacion & { clavesArchivo?: ReadonlySet<string> }>> {
  if (!parsed.ok) return parsed;
  const { filas, ctx } = parsed.data;
  // Ventas: la tanda (Claves ARCA, hasta TANDA_MAX). Cada Clave tiene que ser EXACTAMENTE una fila
  // importable de este archivo (CC-F6-04b-FIX, B1), o (CC-F6-04b-FIX2, reintento idempotente) una fila
  // del archivo que YA está importada: esa se saltea y se cuenta en `yaImportadas` (un reintento después
  // de perder la respuesta no es un error). Una desconocida, repetida o de una fila con error → 400 sin
  // escribir nada.
  let pedidas: Set<string> | null = null;
  let salteadas = 0;
  if (kind === "ventas") {
    const tanda = leerClaves(opciones.claves);
    if ("error" in tanda) return fail(400, tanda.error);
    const elegibles: string[] = [];
    const yaImportadas: FilaBase[] = [];
    for (const clave of tanda.claves) {
      const deLaClave = filas.filter((f) => f.clave === clave);
      const importables = deLaClave.filter(importable).length;
      const ya = deLaClave.find((f) => f.estado === "ya_importada");
      if (importables === 1) elegibles.push(clave);
      else if (importables === 0 && ya) yaImportadas.push(ya);
      else return fail(400, IMPORT_MESSAGES.claveNoImportable(clave));
    }
    // CC-F6-04b-FIX3: se saltea solo si la Venta guardada es la MISMA fila (fecha, CUIT del receptor,
    // moneda, TC y total en pesos, normalizados como los escribió la importación). Si no → 400 sin escribir.
    if (yaImportadas.length > 0) {
      const distinta = await primeraYaImportadaDistinta(yaImportadas);
      if (distinta === undefined) return fail(503, IMPORT_MESSAGES.noVerificado);
      if (distinta) return fail(400, IMPORT_MESSAGES.yaImportadaDistinta(distinta));
    }
    salteadas = yaImportadas.length;
    // Sincronización ya «Importada»: solo se acepta el reintento de lo que ya está en la base.
    if (opciones.soloYaImportadas && elegibles.length > 0) return fail(409, opciones.soloYaImportadas);
    pedidas = new Set(elegibles);
  }
  const validated = validarEdiciones(kind, edicionesRaw, filas, ctx, source);
  if ("error" in validated) return fail(400, validated.error);

  const table = TABLES[kind];
  const P = TABLES.proveedores;
  const resultado: ResultadoImportacion & { clavesArchivo?: ReadonlySet<string> } = {
    importadas: 0,
    omitidas: { yaImportadas: filas.filter((f) => f.estado === "ya_importada").length, duplicadasEnArchivo: filas.filter((f) => f.estado === "duplicada").length, enParalelo: 0 },
    conError: filas.filter((f) => f.estado === "error").map((f) => ({ fila: f.fila, motivo: f.error ?? "" })),
    proveedoresCreados: [],
  };
  // Ventas, una tanda: solo las filas pedidas; lo demás del archivo lo informa la vista previa.
  const nuevas = filas.filter((f) => f.estado === "nueva" && (!pedidas || pedidas.has(f.clave!)));
  const reparar = pedidas ? filas.filter((f) => f.estado === "falta_asiento" && pedidas.has(f.clave!)) : [];
  if (pedidas) {
    resultado.omitidas = { yaImportadas: 0, duplicadasEnArchivo: 0, enParalelo: 0 };
    resultado.conError = [];
    resultado.reparadas = 0;
    resultado.yaImportadas = salteadas;
    resultado.yaTeniaAsiento = 0;
  }
  if (nuevas.length === 0 && reparar.length === 0) return { ok: true, data: kind === "ventas" ? await conPendientes(resultado, filas) : resultado };

  const provNuevos = kind === "compras" ? proveedoresNuevos(nuevas) : [];
  const provFields: Fields[] = provNuevos.map((p) => ({ [P.fields.nombre]: p.nombre, [P.fields.cuit]: p.cuit }));
  const evaluar1 = (f: FilaBase) => {
    const ed = kind === "ventas" ? edicionesEfectivas(f, validated.ediciones.get(f.clave!) ?? {}) : (validated.ediciones.get(f.clave!) ?? {});
    return { fila: f, ed, ev: evaluar(kind, f, ed, ctx) };
  };
  const evaluadas = nuevas.map(evaluar1);
  // Ventas (CC-F6-04b): el mismo Control que la vista previa; una fila bloqueada → 400 sin escribir nada.
  const asientos: AsientoVenta[] = [];
  const contables: Fields[] = [];
  const reparaciones: { ventaId: string; asiento: AsientoVenta; fila: number }[] = [];
  if (kind === "ventas") {
    for (const { fila, ed, ev } of evaluadas) {
      const c = controlVenta(fila, ed, ev, ctx.contable!);
      if (!c.ok) return fail(400, IMPORT_MESSAGES.edicionInvalida(fila.fila, c.control, source));
      asientos.push(c.asiento);
      contables.push(camposContablesVenta(c.categoria, c.otrosTributos));
    }
    // «Falta asiento»: el asiento sale SOLO de lo guardado en la Venta (que no se toca). Si su cuenta ya no
    // pasa el Control → 400 «La cuenta guardada en la venta ya no es válida…».
    for (const { fila, ed, ev } of reparar.map(evaluar1)) {
      const c = controlVenta(fila, ed, ev, ctx.contable!);
      if (!c.ok) return fail(400, IMPORT_MESSAGES.edicionInvalida(fila.fila, c.control, source));
      reparaciones.push({ ventaId: fila.ventaExistente!.id, asiento: c.asiento, fila: fila.fila });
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
    const undone = await rollbackAndLog(tx, `importar ${kind}`);
    if (kind === "ventas" && nuevas.length > 0) {
      const claves = nuevas.map((f) => f.clave!);
      const sinRegistrar = await ventasAplicadasSinRegistro(claves, opciones.deps?.sleep);
      if (sinRegistrar === null) return fail(500, IMPORT_MESSAGES.loteSinVerificar(claves));
      if (sinRegistrar.length > 0) return fail(500, IMPORT_MESSAGES.tandaIncompleta(sinRegistrar, []));
    }
    return undone ? fail(503, IMPORT_MESSAGES.revertido) : fail(500, IMPORT_MESSAGES.incompleto);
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

  // Ventas (CC-F6-04b): el asiento de cada Venta que quedó (y de cada «Falta asiento»), en secuencia. Las
  // perdedoras de la carrera ya se descartaron y nunca tuvieron asiento. Si un asiento falla, se deshace
  // la tanda: primero los asientos de ESTE pedido (por el motor), después las Ventas creadas por este
  // pedido (verificadas por ID). Una Venta que existía antes nunca se borra.
  if (kind === "ventas") {
    const perdidas = new Set(losers);
    const quedan = ids.map((id, i) => ({ ventaId: id, asiento: asientos[i], fila: evaluadas[i].fila.fila })).filter((x) => !perdidas.has(x.ventaId));
    const items = [...quedan, ...reparaciones].sort((a, b) => a.fila - b.fila);
    const r = await guardarAsientosDeVentas(items, opciones.actor, { antes: (i) => injectFault(`import:ventas:asiento:${i}`), deps: opciones.deps });
    const deReparacion = new Set(reparaciones.map((x) => x.ventaId));
    if (!r.ok) {
      const fila = items[r.indice].fila;
      // CC-F6-04b-FIX3: solo se revierten asientos PROPIOS, por ID; uno ajeno (Vigente o no) nunca se toca.
      const { fallidas, revertidos } = await revertirAsientosPropios(r.propios, opciones.deps);
      // Las Ventas creadas por este pedido se borran de a una bajo el candado del origen, releyendo sus
      // asientos justo antes: con un asiento ajeno se conservan («no revertida»); con el propio trabado,
      // también. Cada borrado se verifica por ID. Una «Falta asiento» que ya existía nunca se toca.
      const creadas = quedan.map((x) => x.ventaId);
      tx.forgetCreated(table.id, creadas);
      const propiosIds = new Set(r.propios.map((p) => p.asientoId));
      const borrado = await borrarVentasNuevas(
        creadas.filter((id) => !fallidas.includes(id)),
        propiosIds,
        async (id) => {
          try {
            return (await tx.discardVerified(table.id, [id], table.fields.claveArca)).length === 0;
          } catch {
            return false;
          }
        },
      );
      const sinAsiento = borrado.inciertas;
      const trabadas = [...fallidas, ...borrado.conAsientoPropio];
      const noRevertidas = borrado.conAsientoAjeno;
      const motivo = "codigo" in r.fallo ? r.fallo.error : IMPORT_MESSAGES.error;
      if (trabadas.length === 0 && sinAsiento.length === 0) {
        console.error(`[importar] ventas (asiento de la fila ${fila}): tanda revertida`, { ventas: borrado.borradas, asientosRevertidos: revertidos, reparaciones: [...deReparacion], ventasNoRevertidasAsientoAjeno: noRevertidas });
        return fail(503, IMPORT_MESSAGES.asientoRevertido(fila, motivo, source, noRevertidas));
      }
      console.error("[importar] ventas: TANDA INCOMPLETA", {
        ventasSinAsiento: sinAsiento,
        ventasConAsientoSinSacar: trabadas,
        ventasNoRevertidasAsientoAjeno: noRevertidas,
        asientosRevertidos: revertidos,
        asientos: await asientosQueQuedan(trabadas),
      });
      return fail(500, IMPORT_MESSAGES.tandaIncompleta(sinAsiento, trabadas, noRevertidas));
    }
    const yaTenian = new Set(r.yaTenian);
    resultado.reparadas = reparaciones.filter((x) => !yaTenian.has(x.ventaId)).length;
    resultado.yaTeniaAsiento = reparaciones.filter((x) => yaTenian.has(x.ventaId)).length;
    if (r.yaTenian.length > 0) console.error("[importar] ventas: asiento registrado por otro pedido (no se toca)", { ventas: r.yaTenian });
  }

  resultado.importadas = ids.length - losers.length;
  resultado.omitidas.enParalelo = losers.length;
  resultado.proveedoresCreados = provNuevos;
  return { ok: true, data: kind === "ventas" ? await conPendientes(resultado, filas) : resultado };
}

type DatosHuella = Readonly<Record<"fecha" | "nroDocReceptor" | "moneda" | "tipoCambio" | "impTotal", unknown>>;
type Huella = Partial<Record<"fecha" | "cuit" | "moneda" | "tc" | "totalPesos", string | number>>;

const numero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const texto = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
/** Moneda canónica: pesos («$», «PES», vacío) → ARS; los alias de dólar → USD (`monedaDeVenta`, sin lista nueva); otra → su texto. */
const monedaCanonica = (v: unknown) => monedaDeVenta(v) ?? texto(v).toUpperCase();

/** La fila del archivo, completa, normalizada con las MISMAS funciones de la importación. */
function huellaDeFila(d: DatosHuella): Required<Huella> {
  const tc = tcAplicado(numero(d.tipoCambio));
  return {
    fecha: texto(d.fecha).slice(0, 10),
    cuit: soloDigitos(texto(d.nroDocReceptor)),
    moneda: monedaCanonica(d.moneda),
    tc,
    totalPesos: calcularImportes(numero(d.impTotal), null, null, tc, 1).total,
  };
}

/**
 * Lo que una Venta guardada SABE (CC-F6-04b-FIX4): un campo vacío o ausente es DESCONOCIDO y no se
 * compara (una Venta vieja con solo la Clave no tiene nada que comparar). Fecha (AAAA-MM-DD), CUIT del
 * receptor (`soloDigitos`), moneda canónica, TC aplicado (`tcAplicado`) y total en pesos en centavos
 * (`calcularImportes`, con el TC guardado; si no hay TC guardado, con el de la fila). El Cliente
 * vinculado no se compara (se corrige desde Comprobantes).
 */
function huellaGuardada(d: DatosHuella, fila: Required<Huella>): Huella {
  const h: Huella = {};
  if (texto(d.fecha)) h.fecha = texto(d.fecha).slice(0, 10);
  if (soloDigitos(texto(d.nroDocReceptor))) h.cuit = soloDigitos(texto(d.nroDocReceptor));
  if (texto(d.moneda)) h.moneda = monedaCanonica(d.moneda);
  const tc = numero(d.tipoCambio);
  if (tc !== null) h.tc = tcAplicado(tc);
  const total = numero(d.impTotal);
  if (total !== null) h.totalPesos = calcularImportes(total, null, null, tc !== null ? tcAplicado(tc) : (fila.tc as number), 1).total;
  return h;
}

/** Los campos que la Venta guardada conoce y que difieren de la fila. */
const camposDistintos = (guardada: Huella, fila: Required<Huella>) => (Object.keys(guardada) as (keyof Huella)[]).filter((k) => guardada[k] !== fila[k]);

/**
 * Reintento idempotente (CC-F6-04b-FIX3): la Clave de la primera fila «ya importada» cuya Venta guardada
 * NO coincide con la fila; null si todas coinciden; undefined si no se pudo leer (fail-closed).
 */
async function primeraYaImportadaDistinta(filas: readonly FilaBase[]): Promise<string | null | undefined> {
  const V = TABLES.ventas.fields;
  let guardadas: Map<string, DatosHuella>;
  try {
    const claves = new Set(filas.map((f) => f.clave!));
    const rows = await getAirtableClient().list(TABLES.ventas.id, { fields: [V.claveArca, V.fecha, V.nroDocReceptor, V.moneda, V.tipoCambio, V.impTotal] });
    guardadas = new Map();
    for (const r of rows) {
      const clave = r.fields[V.claveArca];
      if (typeof clave === "string" && claves.has(clave))
        guardadas.set(clave, { fecha: r.fields[V.fecha], nroDocReceptor: r.fields[V.nroDocReceptor], moneda: r.fields[V.moneda], tipoCambio: r.fields[V.tipoCambio], impTotal: r.fields[V.impTotal] });
    }
  } catch {
    console.error("[importar] ventas: no se pudieron leer las Ventas ya importadas para comparar");
    return undefined;
  }
  for (const f of filas) {
    const guardada = guardadas.get(f.clave!);
    if (!guardada) {
      console.error("[importar] ventas: clave «ya importada» que ya no está en la base (no se escribe nada)", { clave: f.clave });
      return f.clave!;
    }
    const fila = huellaDeFila({ fecha: f.datos.fecha, nroDocReceptor: f.datos.nroDocReceptor, moneda: f.datos.moneda, tipoCambio: f.datos.tipoCambio, impTotal: f.datos.impTotal });
    const distintos = camposDistintos(huellaGuardada(guardada, fila), fila);
    if (distintos.length === 0) continue;
    console.error("[importar] ventas: clave ya importada con datos distintos (no se escribe nada)", { clave: f.clave, campos: distintos });
    return f.clave!;
  }
  return null;
}

/** B1/M1: lo que falta del archivo se calcula desde la base (nunca se acumula ni se confía en el cliente). */
async function conPendientes<R extends ResultadoImportacion & { clavesArchivo?: ReadonlySet<string> }>(resultado: R, filas: readonly FilaBase[]): Promise<R> {
  const claves = clavesDelArchivo(filas);
  resultado.clavesArchivo = claves;
  try {
    resultado.pendientes = (await estadoDeClavesVentas(claves)).pendientes;
  } catch {
    console.error("[importar] ventas: no se pudieron contar los pendientes del archivo");
  }
  return resultado;
}

/**
 * createMany falló (CC-F6-04b-FIX, ambigüedad): un lote pudo haberse aplicado igual sin que su ID quedara
 * anotado, así que el rollback no lo cubre. Se CLASIFICA, no se borra a ciegas: se releen las Claves
 * pedidas y lo que exista (después del rollback de lo anotado) es una Venta aplicada sin registrar, con
 * «Categoría cuenta» y sin asiento → se informa (log + 500) y la próxima vista previa la muestra «Falta
 * asiento» (reimportar la repara, no la duplica). No se borra porque no se puede probar que la creó este
 * pedido y no otra importación en paralelo. La relectura se intenta hasta 3 veces (CC-F6-04b-FIX2); si
 * no se puede, null: el llamador responde 500 con las Claves ARCA de la tanda (nunca éxito, nunca borra).
 */
async function ventasAplicadasSinRegistro(claves: readonly string[], sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<string[] | null> {
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const ventas = await leerVentasImportadas(new Set(claves));
      const ids = [...ventas.values()].filter(faltaAsiento).map((v) => v.id);
      if (ids.length > 0) console.error("[importar] ventas: lote aplicado sin registrar (quedan «Falta asiento»)", { ventas: ids });
      return ids;
    } catch {
      if (intento < 3) await sleep(500 * intento);
    }
  }
  console.error("[importar] ventas: no se pudo verificar si el lote fallido se aplicó (3 intentos)", { claves });
  return null;
}
