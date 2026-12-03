import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { findUniqueRaceLosers, losesUniqueRace } from "@/lib/airtable/integrity";
import { invalidFieldIds } from "@/lib/airtable/payload";
import { TABLES } from "@/lib/airtable/schema";
import { BATCH_SIZE, Compensation, rollbackAndLog, WRITE_MESSAGES } from "@/lib/abm/server/compensation";
import { injectFault } from "@/lib/abm/server/fault-injection";
import type { ServiceResult } from "@/lib/abm/types";
import { cuentasCategoriaCompras, cuentasFormaDePago, cuentasOtrosTributosCompras } from "@/lib/contabilidad/compras";
import { controlCompra, edicionesEfectivasCompra, esAsignacion, PROVEEDOR_A_CREAR } from "@/lib/contabilidad/compras-importacion";
import { monedaDeComprobante } from "@/lib/contabilidad/moneda-comprobante";
import type { Actor, Deps } from "@/lib/contabilidad/server/asientos";
import {
  borrarComprasNuevas,
  borrarProveedoresSinVinculos,
  camposContablesCompra,
  cargarContextoContableCompras,
  estadoDeClavesCompras,
  faltaAsientoCompra,
  leerComprasImportadas,
  proveedoresPorCuits,
  reparableDeCompra,
} from "@/lib/contabilidad/server/compras-importacion";
import { asientosQueQuedanDe, borrarNuevosDe, guardarAsientosDe, revertirAsientosPropiosDe, type AsientoArmado } from "@/lib/contabilidad/server/importacion-asientos";
import { camposContablesVenta, cargarContextoContableVentas, estadoDeClavesVentas, faltaAsiento, leerVentasImportadas } from "@/lib/contabilidad/server/ventas-importacion";
import { cuentasCategoriaVentas, cuentasOtrosTributosVentas } from "@/lib/contabilidad/ventas";
import { controlVenta, edicionesEfectivas } from "@/lib/contabilidad/ventas-importacion";
import { readFirstSheet, XlsxError } from "@/lib/xlsx/read";
import { COLUMNS, type Kind } from "../columns";
import { calcularImportes, evaluar, soloDigitos, tcAplicado, type Evaluacion } from "../rules";
import { buildRows, findHeader, proveedoresNuevos, resumir, type Cell, type Source } from "../rows";
import { REVERSION_PARCIAL, TANDA_MAX } from "../tandas";
import { EDICION_KEYS, OBSERVACIONES_MAX, type Contexto, type Ediciones, type FilaBase, type Preview, type ResultadoImportacion } from "../types";
import { cuitsDeClaves, enExclusivaDeCuits } from "./candado-cuit";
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
  asientoRevertido: (fila: number, motivo: string, source: Source = "excel", noRevertidas: readonly string[] = [], kind: Kind = "ventas") =>
    `No se pudo registrar el asiento ${source === "arca" ? "del comprobante" : "de la fila"} ${fila}: ${motivo} ${
      noRevertidas.length
        ? `${REVERSION_PARCIAL} estas ${kind}, no revertidas (apareció un asiento ajeno; quedan importadas con ese asiento): ${noRevertidas.join(", ")}. Podés reintentar.`
        : "No se importó ningún comprobante de esta tanda; podés reintentar."
    }`,
  claveNoImportable: (clave: string) =>
    `El comprobante ${clave} no está entre los que se pueden importar de este archivo (no existe, ya está importado, está repetido o tiene un error). Volvé a cargar la vista previa.`,
  asientosNoLeidos: "No pudimos verificar los asientos de las ventas ya importadas. Probá de nuevo.",
  asientosNoLeidosCompras: "No pudimos verificar los asientos de las compras ya importadas. Probá de nuevo.",
  cuentasDeVentaExistente: (fila: number, source: Source = "excel") =>
    `${source === "arca" ? "El comprobante" : "La fila"} ${fila} es una venta ya creada («Falta asiento»): su asiento usa las cuentas que tiene guardadas y no se pueden cambiar desde la importación.`,
  cuentasDeCompraExistente: (fila: number, source: Source = "excel") =>
    `${source === "arca" ? "El comprobante" : "La fila"} ${fila} es una compra ya creada («Falta asiento»): su asiento usa las cuentas y la forma de pago que tiene guardadas y no se pueden cambiar desde la importación.`,
  yaImportadaDistinta: (clave: string) => `La clave ${clave} ya está importada con datos distintos a los del archivo. No se modificó nada.`,
  loteSinVerificar: (claves: readonly string[]) =>
    `El cambio quedó incompleto y no pudimos verificar qué se guardó. Avisá a un administrador. Volvé a cargar la vista previa del archivo: los comprobantes afectados aparecen «Falta asiento» o «Nueva». Claves ARCA de la tanda: ${claves.join(", ")}.`,
  /** CC-F6-05b-FIX2: lo que identifica una tanda de Compras en un 500 de compensación. */
  datosDeTanda: (cuits: readonly string[], claves: readonly string[]) =>
    `${cuits.length ? ` CUIT de los emisores de la tanda: ${cuits.join(", ")}.` : ""}${claves.length ? ` Claves ARCA de la tanda: ${claves.join(", ")}.` : ""}`,
  /** CC-F6-05b-FIX2: 500 «quedó incompleto» de Compras, con los CUITs y las Claves de la tanda. */
  incompletoCompras: (claves: readonly string[]): string => `${WRITE_MESSAGES.incompleto}${IMPORT_MESSAGES.datosDeTanda(cuitsDeClaves(claves), claves)}`,
  /** CC-F6-05b-FIX1 (B-02a): el alta de proveedores falló y alguno quedó creado (nunca se borra). */
  proveedoresAmbiguos: (cuits: readonly string[], claves: readonly string[] = []): string =>
    `No se importó ningún comprobante de esta tanda, pero pueden haber quedado creados proveedores nuevos (sin compras) con CUIT ${cuits.join(", ")}. Al reintentar se reutilizan; si el problema sigue, avisá a un administrador.${IMPORT_MESSAGES.datosDeTanda([], claves)}`,
  /** CC-F6-05b-FIX1 (B-02a): no se pudo releer qué proveedores se crearon. */
  proveedoresSinVerificar: (cuits: readonly string[], claves: readonly string[] = []): string =>
    `No se importó ningún comprobante de esta tanda y no pudimos verificar si se crearon los proveedores con CUIT ${cuits.join(", ")}. Avisá a un administrador. Al reintentar, un proveedor que haya quedado creado se reutiliza.${IMPORT_MESSAGES.datosDeTanda([], claves)}`,
  /** CC-F6-05b-FIX1 (B-02b): el alta de Compras falló y no se pudo resolver qué se guardó. */
  loteSinVerificarCompras: (claves: readonly string[], cuits: readonly string[]): string =>
    `El cambio quedó incompleto y no pudimos verificar qué se guardó. Avisá a un administrador. Volvé a cargar la vista previa del archivo: los comprobantes afectados aparecen «Falta asiento» o «Nueva». Claves ARCA de la tanda: ${claves.join(", ")}.${cuits.length ? ` Se conservaron los proveedores nuevos con CUIT ${cuits.join(", ")}.` : IMPORT_MESSAGES.datosDeTanda(cuitsDeClaves(claves), [])}`,
  /** CC-F6-05b-FIX1 (B-02b): el alta de Compras falló y alguna Compra aplicada no se pudo borrar. */
  comprasAplicadasSinBorrar: (ids: readonly string[], claves: readonly string[], cuits: readonly string[]): string =>
    `El cambio quedó incompleto. Avisá a un administrador. Compras que se guardaron y no se pudieron borrar (aparecen «Falta asiento» al volver a cargar el archivo): ${ids.join(", ")}. Claves ARCA de la tanda: ${claves.join(", ")}.${cuits.length ? ` Se conservaron los proveedores nuevos con CUIT ${cuits.join(", ")}.` : IMPORT_MESSAGES.datosDeTanda(cuitsDeClaves(claves), [])}`,
  tandaIncompleta: (sinAsiento: readonly string[], asientoTrabado: readonly string[], noRevertidas: readonly string[] = [], kind: Kind = "ventas", proveedoresSinBorrar: readonly string[] = [], clavesCompras: readonly string[] = []): string => {
    const P = kind === "ventas" ? "Ventas" : "Compras";
    return `El cambio quedó incompleto. Avisá a un administrador.${sinAsiento.length ? ` ${P} sin asiento (aparecen «Falta asiento» al volver a cargar el archivo): ${sinAsiento.join(", ")}.` : ""}${asientoTrabado.length ? ` ${P} cuyo asiento no se pudo sacar (no se borraron): ${asientoTrabado.join(", ")}.` : ""}${noRevertidas.length ? ` ${P} no revertidas (apareció un asiento ajeno): ${noRevertidas.join(", ")}.` : ""}${proveedoresSinBorrar.length ? ` Proveedores nuevos que no se pudieron borrar: ${proveedoresSinBorrar.join(", ")}.` : ""}${IMPORT_MESSAGES.datosDeTanda(cuitsDeClaves(clavesCompras), clavesCompras)}`;
  },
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
  // Ventas (CC-F6-04b) y Compras (CC-F6-05b): el Plan de cuentas y las cuentas por defecto, para el Control y los selectores.
  const [{ refs, ctx }, contableVentas, contableCompras] = await Promise.all([
    loadImportContext(kind),
    kind === "ventas" ? cargarContextoContableVentas() : Promise.resolve(undefined),
    kind === "compras" ? cargarContextoContableCompras() : Promise.resolve(undefined),
  ]);
  if (contableVentas) ctx.contable = contableVentas;
  if (contableCompras) ctx.contableCompras = contableCompras;
  const filas = buildRows(kind, sheet, header, refs, source, invalidas);
  if ("error" in filas) return fail(400, filas.error);
  // CC-F6-04b-FIX (Ventas) / CC-F6-05b (Compras): un comprobante ya creado por la importación («Categoría
  // cuenta») sin asiento Vigente no está «ya importado»: queda «Falta asiento» y se repara al confirmar.
  // Lectura fallida → 503 (nunca se clasifica a ciegas). Uno viejo (sin «Categoría cuenta») nunca lo es.
  const yaImportadas = new Set(filas.filter((f) => f.estado === "ya_importada" && f.clave).map((f) => f.clave!));
  if (kind === "ventas") {
    let existentes;
    try {
      existentes = await leerVentasImportadas(yaImportadas);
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
  } else {
    let existentes;
    try {
      existentes = await leerComprasImportadas(yaImportadas);
    } catch {
      console.error("[importar] compras: no se pudieron leer los asientos de las compras existentes");
      return fail(503, IMPORT_MESSAGES.asientosNoLeidosCompras);
    }
    for (const f of filas) {
      const c = f.estado === "ya_importada" && f.clave ? existentes.get(f.clave) : undefined;
      if (c && faltaAsientoCompra(c)) {
        f.estado = "falta_asiento";
        f.compraExistente = reparableDeCompra(c);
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
  cuentaCompra: "elegí una cuenta de gastos permitida.",
  cuentaOt: "elegí una cuenta de Otros Tributos permitida.",
  formaDePago: "elegí una forma de pago permitida.",
  asignacion: "elegí una Asignación válida (Corporativo, SK o LR).",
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
  // Cuentas (importación con asiento: Ventas CC-F6-04b, Compras CC-F6-05b): tienen que ser de las permitidas.
  if (kind === "ventas") {
    if (ed.cuenta && (!ctx.contable || !cuentasCategoriaVentas(ctx.contable.plan).some((c) => c.id === ed.cuenta))) return EDICION_MOTIVOS.cuenta;
    if (ed.cuentaOt && (!ctx.contable || !cuentasOtrosTributosVentas(ctx.contable.plan).some((c) => c.id === ed.cuentaOt))) return EDICION_MOTIVOS.cuentaOt;
    if (ed.formaDePago) return EDICION_MOTIVOS.formaDePago;
    if (ed.asignacion) return EDICION_MOTIVOS.asignacion;
  } else {
    const plan = ctx.contableCompras?.plan;
    if (ed.cuenta && (!plan || !cuentasCategoriaCompras(plan).some((c) => c.id === ed.cuenta))) return EDICION_MOTIVOS.cuentaCompra;
    if (ed.cuentaOt && (!plan || !cuentasOtrosTributosCompras(plan).some((c) => c.id === ed.cuentaOt))) return EDICION_MOTIVOS.cuentaOt;
    // La moneda la revisa el Control de la fila (mensaje «La forma de pago no acepta la moneda del comprobante»).
    if (ed.formaDePago && (!plan || !cuentasFormaDePago(plan).some((c) => c.id === ed.formaDePago))) return EDICION_MOTIVOS.formaDePago;
    if (ed.asignacion && !esAsignacion(ed.asignacion)) return EDICION_MOTIVOS.asignacion;
  }
  if (ed.observaciones && [...ed.observaciones].length > OBSERVACIONES_MAX) return EDICION_MOTIVOS.observaciones;
  return null;
}

/**
 * Valida las ediciones (por Clave ARCA) contra el contexto. Solo cuentan las filas nuevas y las «Falta
 * asiento» (de esas solo las cuentas: el comprobante no se toca). Compras (CC-F6-05b): la Categoría vieja y
 * el socio no se eligen en la importación (el socio sale de la Asignación): esas claves se ignoran.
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
        // CC-F6-04b-FIX2: un comprobante ya creado usa SOLO sus cuentas guardadas; pedir otra → 400. Lo demás
        // (Proyecto, UN, Mes, Observaciones, Asignación) se ignora: el comprobante no se toca.
        const existente = fila.ventaExistente ?? fila.compraExistente;
        const guardada =
          key === "cuenta" ? existente?.cuenta : key === "cuentaOt" ? existente?.cuentaOt : key === "formaDePago" && fila.compraExistente ? fila.compraExistente.formaDePago : undefined;
        if (guardada !== undefined && v.trim() !== "" && v.trim() !== (guardada ?? ""))
          return { error: fila.compraExistente ? IMPORT_MESSAGES.cuentasDeCompraExistente(fila.fila, source) : IMPORT_MESSAGES.cuentasDeVentaExistente(fila.fila, source) };
        continue;
      }
      if (kind === "compras" && (key === "categoria" || key === "socio")) continue;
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
 * Proveedor (Compras), y solo lo que el usuario editó. Los valores efectivos por defecto no se
 * escriben. Lo contable (cuentas, Asignación y, en Compras, «Imputar a socio») lo agregan
 * `camposContablesVenta` / `camposContablesCompra`. La Categoría vieja ya no se escribe en ninguno de
 * los dos (Ventas CC-F6-04b, Compras CC-F6-05b; queda legacy hasta F6-10).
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
  if (ed.observaciones) out[F.observaciones] = ed.observaciones;
  return out;
}

/** Quién confirma y qué filas (Claves ARCA) importa este pedido (una tanda: Ventas CC-F6-04b, Compras CC-F6-05b). */
export interface OpcionesConfirmacion {
  actor: Actor;
  /** Las Claves ARCA de esta tanda (1 a TANDA_MAX). Ventas desde CC-F6-04b; Compras desde CC-F6-05b. */
  claves?: unknown;
  /**
   * La sincronización ya está «Importada» (CC-F6-04b-FIX2). Solo se acepta un reintento de claves
   * que ya están en la base (respuesta perdida): si alguna todavía se importaría → 409 con este mensaje.
   */
  soloYaImportadas?: string;
  /** Solo tests: ritmo del motor contable. */
  deps?: Deps;
}

export async function confirmImport(kind: Kind, file: Uint8Array, edicionesRaw: unknown, opciones: OpcionesConfirmacion): Promise<ServiceResult<ResultadoImportacion>> {
  const r = await conCandadoDeCuits(kind, opciones.claves, async () => confirmParsed(kind, await parse(kind, file), edicionesRaw, "excel", opciones));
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
  return conCandadoDeCuits(kind, opciones.claves, async () => confirmParsed(kind, await parseSheet(kind, sheet, source, invalidas), edicionesRaw, source, opciones));
}

/**
 * Compras (CC-F6-05b-FIX1, B-01b/c): toda la confirmación de una tanda — la lectura del contexto que decide
 * «el proveedor con este CUIT existe», el alta de proveedores y Compras, los asientos y el rollback — corre
 * con el candado de cada CUIT de la tanda (`enExclusivaDeCuits`, en orden). Ventas no cambia.
 */
function conCandadoDeCuits<T>(kind: Kind, claves: unknown, fn: () => Promise<T>): Promise<T> {
  return kind === "compras" ? enExclusivaDeCuits(cuitsDeClaves(claves), fn) : fn();
}

/** Las Claves de la tanda: lista de 1 a TANDA_MAX textos, sin repetir (el formato; la elegibilidad, después). */
function leerClaves(raw: unknown): { claves: string[] } | { error: string } {
  if (raw === undefined || raw === null) return { error: IMPORT_MESSAGES.tandaFaltan };
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((c) => typeof c !== "string" || c === "")) return { error: IMPORT_MESSAGES.tandaFormato };
  if (new Set(raw).size !== raw.length) return { error: IMPORT_MESSAGES.tandaFormato };
  if (raw.length > TANDA_MAX) return { error: IMPORT_MESSAGES.tandaGrande(raw.length) };
  return { claves: raw as string[] };
}

/** Importable: nueva, o comprobante existente sin asiento («Falta asiento»). */
const importable = (f: FilaBase) => f.estado === "nueva" || f.estado === "falta_asiento";

/** Claves del archivo que cuentan para «pendientes» y el log: todas las filas con Clave salvo las con error. */
export { estadoDeClavesVentas };
export const clavesDelArchivo = (filas: readonly FilaBase[]) => new Set(filas.filter((f) => f.clave && f.estado !== "error").map((f) => f.clave!));

/** Estado de las Claves de un archivo desde la base (Ventas o Compras). LANZA si no se puede leer. */
export const estadoDeClaves = (kind: Kind, claves: ReadonlySet<string>) => (kind === "ventas" ? estadoDeClavesVentas(claves) : estadoDeClavesCompras(claves));

/** Un comprobante a crear (o reparar) con su asiento ya armado por el Control. */
interface Armada {
  fila: FilaBase;
  ed: Ediciones;
  ev: Evaluacion;
  asiento: AsientoArmado;
  /** Lo contable que se escribe en el comprobante nuevo (cuentas, Asignación, socio legado). */
  contables: Fields;
}

/** La palabra de cada tabla para los logs (los de Ventas no cambian: «ventasSinAsiento», etc.). */
const PALABRA: Record<Kind, { plural: string }> = { ventas: { plural: "ventas" }, compras: { plural: "compras" } };

async function confirmParsed(
  kind: Kind,
  parsed: ServiceResult<Parsed>,
  edicionesRaw: unknown,
  source: Source,
  opciones: OpcionesConfirmacion,
): Promise<ServiceResult<ResultadoImportacion & { clavesArchivo?: ReadonlySet<string> }>> {
  if (!parsed.ok) return parsed;
  const { filas, ctx } = parsed.data;
  const { plural } = PALABRA[kind];
  // La tanda (Claves ARCA, hasta TANDA_MAX; Ventas desde CC-F6-04b, Compras desde CC-F6-05b). Cada Clave
  // tiene que ser EXACTAMENTE una fila importable de este archivo (CC-F6-04b-FIX, B1), o (CC-F6-04b-FIX2,
  // reintento idempotente) una fila del archivo que YA está importada: esa se saltea y se cuenta en
  // `yaImportadas`. Una desconocida, repetida o de una fila con error → 400 sin escribir nada.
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
  // CC-F6-04b-FIX3: se saltea solo si el comprobante guardado es la MISMA fila (fecha, CUIT de la
  // contraparte, moneda, TC y total en pesos, normalizados como los escribió la importación). Si no → 400.
  if (yaImportadas.length > 0) {
    const distinta = await primeraYaImportadaDistinta(kind, yaImportadas);
    if (distinta === undefined) return fail(503, IMPORT_MESSAGES.noVerificado);
    if (distinta) return fail(400, IMPORT_MESSAGES.yaImportadaDistinta(distinta));
  }
  // Sincronización ya «Importada»: solo se acepta el reintento de lo que ya está en la base.
  if (opciones.soloYaImportadas && elegibles.length > 0) return fail(409, opciones.soloYaImportadas);
  const pedidas = new Set(elegibles);
  const validated = validarEdiciones(kind, edicionesRaw, filas, ctx, source);
  if ("error" in validated) return fail(400, validated.error);

  const table = TABLES[kind];
  const P = TABLES.proveedores;
  // Una tanda: solo las filas pedidas; lo demás del archivo lo informa la vista previa.
  const resultado: ResultadoImportacion & { clavesArchivo?: ReadonlySet<string> } = {
    importadas: 0,
    omitidas: { yaImportadas: 0, duplicadasEnArchivo: 0, enParalelo: 0 },
    conError: [],
    proveedoresCreados: [],
    reparadas: 0,
    yaImportadas: yaImportadas.length,
    yaTeniaAsiento: 0,
  };
  const nuevas = filas.filter((f) => f.estado === "nueva" && pedidas.has(f.clave!));
  const reparar = filas.filter((f) => f.estado === "falta_asiento" && pedidas.has(f.clave!));
  if (nuevas.length === 0 && reparar.length === 0) return { ok: true, data: await conPendientes(kind, resultado, filas) };

  // El mismo Control que la vista previa; una fila bloqueada → 400 sin escribir nada.
  const armar = (f: FilaBase): Armada | { error: string } => {
    const propias = validated.ediciones.get(f.clave!) ?? {};
    if (kind === "ventas") {
      const ed = edicionesEfectivas(f, propias);
      const ev = evaluar(kind, f, ed, ctx);
      const c = controlVenta(f, ed, ev, ctx.contable!);
      if (!c.ok) return { error: c.control };
      return { fila: f, ed, ev, asiento: c.asiento, contables: camposContablesVenta(c.categoria, c.otrosTributos) };
    }
    const ed = edicionesEfectivasCompra(f, propias, ctx.contableCompras);
    const ev = evaluar(kind, f, ed, ctx);
    const c = controlCompra(f, ed, ev, ctx.contableCompras!);
    if (!c.ok) return { error: c.control };
    return { fila: f, ed, ev, asiento: c.asiento, contables: camposContablesCompra(c) };
  };
  const evaluadas: Armada[] = [];
  for (const f of nuevas) {
    const a = armar(f);
    if ("error" in a) return fail(400, IMPORT_MESSAGES.edicionInvalida(f.fila, a.error, source));
    evaluadas.push(a);
  }
  // «Falta asiento»: el asiento sale SOLO de lo guardado en el comprobante (que no se toca). Si su cuenta
  // ya no pasa el Control → 400 «La cuenta guardada en la venta/compra ya no es válida…».
  const reparaciones: { origenId: string; asiento: AsientoArmado; fila: number }[] = [];
  for (const f of reparar) {
    const a = armar(f);
    if ("error" in a) return fail(400, IMPORT_MESSAGES.edicionInvalida(f.fila, a.error, source));
    reparaciones.push({ origenId: (f.ventaExistente ?? f.compraExistente)!.id, asiento: a.asiento, fila: f.fila });
  }

  const provNuevos = kind === "compras" ? proveedoresNuevos(nuevas) : [];
  const provFields: Fields[] = provNuevos.map((p) => ({ [P.fields.nombre]: p.nombre, [P.fields.cuit]: p.cuit }));
  const camposCompletos = (a: Armada, proveedorId: string | null): Fields => ({ ...camposDeFila(kind, a.fila, a.ed, a.ev, proveedorId), ...a.contables });
  // Pre-validación de payloads (sin el ID del proveedor nuevo, que se agrega después).
  const sample = evaluadas.map((a) => camposCompletos(a, a.fila.proveedor?.id ?? null));
  const bad = [...provFields.map((f) => invalidFieldIds(P.id, f)), ...sample.map((f) => invalidFieldIds(table.id, f))].flat();
  if (bad.length > 0) {
    console.error("[importar] Payload inválido (bug del servidor)", { tabla: kind, campos: [...new Set(bad)] });
    return fail(500, IMPORT_MESSAGES.error);
  }

  // CC-F6-05b-FIX1 (B-01/B-02): los proveedores nuevos se crean FUERA del registro de compensación: nunca
  // quedan anotados «para borrar». Si hay que deshacer la tanda, la decisión de borrar cada uno se toma AL
  // FINAL, releyéndolo (`borrarProveedoresSinVinculos`), después de resolver y borrar las Compras.
  const tx = new Compensation();
  let proveedorIds: string[] = [];
  let ids: string[];
  const provPorCuit = new Map<string, string>();
  try {
    proveedorIds = await crearProveedores(provFields);
  } catch {
    return proveedoresFallidos(provNuevos.map((p) => p.cuit), nuevas.map((f) => f.clave!), opciones.deps?.sleep);
  }
  provNuevos.forEach((p, i) => provPorCuit.set(p.cuit, proveedorIds[i]));
  // CC-F6-05b-FIX2: ID → CUIT de los proveedores nuevos, para todos los mensajes del rollback.
  const cuitPorProveedor: ReadonlyMap<string, string> = new Map(provNuevos.map((p, i) => [proveedorIds[i], p.cuit]));
  /** El 500 «quedó incompleto» de la tanda: en Compras con CUITs y Claves (Ventas no cambia). */
  const incompleto = () => (kind === "compras" ? IMPORT_MESSAGES.incompletoCompras(tanda.claves) : IMPORT_MESSAGES.incompleto);
  /** Deshace los proveedores nuevos con la regla de B-01 (solo sin links). Nunca lanza. */
  const proveedoresAlFinal = async () => {
    const r = await borrarProveedoresSinVinculos(proveedorIds);
    if (r.conVinculos.length) console.error("[importar] compras: proveedor conservado: tiene compras ajenas", { proveedores: r.conVinculos });
    return r;
  };
  try {
    const rows = evaluadas.map((a) => camposCompletos(a, proveedorDeFila(a.fila, provPorCuit)));
    ids = await tx.createMany(table.id, rows, (i) => injectFault(`import:${kind}:${i}`));
  } catch {
    if (kind === "compras") return comprasFallidas(tx, nuevas.map((f) => f.clave!), cuitPorProveedor, proveedoresAlFinal, opciones.deps?.sleep);
    const undone = await rollbackAndLog(tx, `importar ${kind}`);
    if (nuevas.length > 0) {
      const claves = nuevas.map((f) => f.clave!);
      const sinRegistrar = await aplicadasSinRegistro(kind, claves, opciones.deps?.sleep);
      if (sinRegistrar === null) return fail(500, IMPORT_MESSAGES.loteSinVerificar(claves));
      if (sinRegistrar.length > 0) return fail(500, IMPORT_MESSAGES.tandaIncompleta(sinRegistrar, [], [], kind));
    }
    return undone ? fail(503, IMPORT_MESSAGES.revertido) : fail(500, IMPORT_MESSAGES.incompleto);
  }

  /** Deshace la tanda antes de los asientos: las Compras/Ventas anotadas y, al final, los proveedores (B-01). */
  const deshacerSinAsientos = async () => {
    const undone = await tx.rollback();
    if (proveedorIds.length === 0) return undone;
    if (!undone) {
      console.error("[importar] compras: proveedores conservados (no se pudieron borrar todas las compras)", { proveedores: proveedorIds });
      return false;
    }
    return (await proveedoresAlFinal()).sinVerificar.length === 0;
  };

  // Verificación posterior (fail-closed): proveedores (carrera → se deshace todo) y Claves ARCA
  // (las filas propias que pierden contra otra importación se borran y se informan).
  let losers: string[] = [];
  try {
    for (const [i, p] of provNuevos.entries()) {
      if (await losesUniqueRace(P.id, P.fields.cuit, p.cuit, proveedorIds[i], "create")) {
        const undone = await deshacerSinAsientos();
        console.error("[importar] Carrera de proveedor", { tabla: kind, id: proveedorIds[i], rollback: undone ? "ok" : "fallido" });
        return undone ? fail(409, IMPORT_MESSAGES.proveedorEnParalelo(p.nombre)) : fail(500, incompleto());
      }
    }
    losers = await findUniqueRaceLosers(table.id, table.fields.claveArca, ids.map((id, i) => ({ id, value: evaluadas[i].fila.clave })));
    if (losers.length > 0) {
      await tx.discardCreated(table.id, losers);
      console.error("[importar] Claves ARCA importadas en paralelo: se descartan las propias", { tabla: kind, ids: losers });
    }
  } catch {
    const undone = await deshacerSinAsientos();
    console.error("[importar] Verificación posterior fallida", { tabla: kind, ids: [...tx.recordIds, ...proveedorIds], rollback: undone ? "ok" : "fallido" });
    return undone ? fail(503, IMPORT_MESSAGES.noVerificado) : fail(500, incompleto());
  }

  // El asiento de cada comprobante que quedó (y de cada «Falta asiento»), en secuencia. Las perdedoras de la
  // carrera ya se descartaron y nunca tuvieron asiento. Si un asiento falla, se deshace la tanda: primero los
  // asientos de ESTE pedido (por el motor, por ID), después los comprobantes creados por este pedido
  // (verificados por ID) y, en Compras, los proveedores nuevos. Un comprobante que existía antes nunca se borra.
  const perdidas = new Set(losers);
  const quedan = ids
    .map((id, i) => ({ origenId: id, asiento: conProveedorReal(evaluadas[i].asiento, proveedorDeFila(evaluadas[i].fila, provPorCuit)), fila: evaluadas[i].fila.fila }))
    .filter((x) => !perdidas.has(x.origenId));
  const items = [...quedan, ...reparaciones].sort((a, b) => a.fila - b.fila);
  const r = await guardarAsientosDe(kind, items, opciones.actor, { antes: (i) => injectFault(`import:${kind}:asiento:${i}`), deps: opciones.deps });
  const deReparacion = new Set(reparaciones.map((x) => x.origenId));
  if (!r.ok) {
    const fila = items[r.indice].fila;
    // CC-F6-04b-FIX3: solo se revierten asientos PROPIOS, por ID; uno ajeno (Vigente o no) nunca se toca.
    const { fallidas, revertidos } = await revertirAsientosPropiosDe(kind, r.propios, opciones.deps);
    // Los comprobantes creados por este pedido se borran de a uno bajo el candado del origen, releyendo sus
    // asientos justo antes: con un asiento ajeno se conservan («no revertida»); con el propio trabado,
    // también. Cada borrado se verifica por ID con un campo real. Una «Falta asiento» nunca se toca.
    const creadas = quedan.map((x) => x.origenId);
    tx.forgetCreated(table.id, creadas);
    const propiosIds = new Set(r.propios.map((p) => p.asientoId));
    const borrado = await borrarNuevosDe(
      kind,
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
    // Compras (CC-F6-05b-FIX1, B-01): los proveedores nuevos se deciden AL FINAL, releídos: solo si todas
    // las Compras de la tanda se borraron y, releído, el proveedor no tiene ningún link. Con un link (una
    // Compra o Línea de asiento ajena) se conserva sin hacer fallar el rollback del resto.
    const proveedoresSinBorrar: string[] = [];
    const proveedoresConservados: string[] = [];
    if (proveedorIds.length > 0) {
      if (borrado.borradas.length === creadas.length) {
        const rp = await proveedoresAlFinal();
        proveedoresSinBorrar.push(...rp.sinVerificar);
        proveedoresConservados.push(...rp.conVinculos);
      } else {
        proveedoresSinBorrar.push(...proveedorIds);
      }
    }
    const motivo = "codigo" in r.fallo ? r.fallo.error : IMPORT_MESSAGES.error;
    if (trabadas.length === 0 && sinAsiento.length === 0 && (proveedoresSinBorrar.length === 0 || noRevertidas.length > 0)) {
      console.error(`[importar] ${plural} (asiento de la fila ${fila}): tanda revertida`, {
        [plural]: borrado.borradas,
        asientosRevertidos: revertidos,
        reparaciones: [...deReparacion],
        [`${plural}NoRevertidasAsientoAjeno`]: noRevertidas,
        ...(proveedoresSinBorrar.length ? { proveedoresConservados: proveedoresSinBorrar } : {}),
        ...(proveedoresConservados.length ? { proveedoresConservadosConVinculos: proveedoresConservados } : {}),
      });
      return fail(503, IMPORT_MESSAGES.asientoRevertido(fila, motivo, source, noRevertidas, kind));
    }
    console.error(`[importar] ${plural}: TANDA INCOMPLETA`, {
      [`${plural}SinAsiento`]: sinAsiento,
      [`${plural}ConAsientoSinSacar`]: trabadas,
      [`${plural}NoRevertidasAsientoAjeno`]: noRevertidas,
      asientosRevertidos: revertidos,
      asientos: await asientosQueQuedanDe(kind, trabadas),
      ...(proveedoresSinBorrar.length ? { proveedoresSinBorrar } : {}),
      ...(proveedoresConservados.length ? { proveedoresConservadosConVinculos: proveedoresConservados } : {}),
    });
    const provSinBorrar = noRevertidas.length > 0 ? [] : conCuit(proveedoresSinBorrar, cuitPorProveedor);
    return fail(500, IMPORT_MESSAGES.tandaIncompleta(sinAsiento, trabadas, noRevertidas, kind, provSinBorrar, kind === "compras" ? tanda.claves : []));
  }
  const yaTenian = new Set(r.yaTenian);
  resultado.reparadas = reparaciones.filter((x) => !yaTenian.has(x.origenId)).length;
  resultado.yaTeniaAsiento = reparaciones.filter((x) => yaTenian.has(x.origenId)).length;
  if (r.yaTenian.length > 0) console.error(`[importar] ${plural}: asiento registrado por otro pedido (no se toca)`, { [plural]: r.yaTenian });

  resultado.importadas = ids.length - losers.length;
  resultado.omitidas.enParalelo = losers.length;
  resultado.proveedoresCreados = provNuevos;
  return { ok: true, data: await conPendientes(kind, resultado, filas) };
}

/**
 * Alta de proveedores nuevos en lotes de 10, SIN registro de compensación (CC-F6-05b-FIX1, B-02c): un
 * proveedor nunca queda anotado «para borrar». `import:proveedores:<i>` corre antes del lote i. Lanza si
 * un lote falla (el que llama relee por CUIT).
 */
async function crearProveedores(campos: readonly Fields[]): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < campos.length; i += BATCH_SIZE) {
    injectFault(`import:proveedores:${i / BATCH_SIZE}`);
    const creados = await getAirtableClient().create(TABLES.proveedores.id, campos.slice(i, i + BATCH_SIZE), { returnFields: [] });
    ids.push(...creados.map((r) => r.id));
  }
  return ids;
}

const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * B-02a: el alta de proveedores falló (puede haberse aplicado y fallado la respuesta). Todavía no hay
 * Compras ni asientos: no hay nada más que deshacer. NUNCA se borra un proveedor por este camino: se relee
 * por CUIT hasta 3 veces. Si no quedó ninguno → 503 (rollback normal); si quedó alguno o no se pudo releer →
 * 500 con los CUITs y log. Un proveedor que quedó sin Compras no molesta: el reintento lo encuentra por CUIT
 * y lo reutiliza.
 */
async function proveedoresFallidos(cuits: readonly string[], claves: readonly string[], sleep: (ms: number) => Promise<void> = dormir): Promise<ServiceResult<never>> {
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const quedaron = await proveedoresPorCuits(cuits);
      if (quedaron.size === 0) {
        console.error("[importar] compras: falló el alta de proveedores; no quedó ninguno", { cuits });
        return fail(503, IMPORT_MESSAGES.revertido);
      }
      console.error("[importar] compras: alta de proveedores ambigua; se conservan (se reutilizan al reintentar)", {
        cuits,
        proveedores: Object.fromEntries(quedaron),
      });
      return fail(500, IMPORT_MESSAGES.proveedoresAmbiguos(cuits, claves));
    } catch {
      if (intento < 3) await sleep(500 * intento);
    }
  }
  console.error("[importar] compras: no se pudo verificar el alta de proveedores (3 intentos)", { cuits });
  return fail(500, IMPORT_MESSAGES.proveedoresSinVerificar(cuits, claves));
}

/**
 * B-02b: el alta de Compras falló (lote aplicado y respuesta fallida, o a medias). Orden: (1) resolver por
 * Clave qué Compras de la tanda existen (`aplicadasSinRegistro`, 3 relecturas), además de las anotadas;
 * (2) todavía no hay asientos propios (van después): nada que revertir; (3) borrar esas Compras bajo el
 * candado del origen, releyendo sus asientos antes; (4) RECIÉN AHÍ, los proveedores nuevos con la regla
 * de B-01. Si alguna Compra no se pudo resolver o borrar, se conservan TODOS los proveedores nuevos → 500
 * con las Claves y los CUITs.
 */
async function comprasFallidas(
  tx: Compensation,
  claves: readonly string[],
  cuitPorProveedor: ReadonlyMap<string, string>,
  proveedoresAlFinal: () => Promise<{ sinVerificar: string[] }>,
  sleep?: (ms: number) => Promise<void>,
): Promise<ServiceResult<never>> {
  const T = TABLES.compras;
  const proveedorIds = [...cuitPorProveedor.keys()];
  const cuits = [...cuitPorProveedor.values()];
  const anotadas = tx.recordIds;
  tx.forgetCreated(T.id, anotadas);
  const aplicadas = claves.length ? await aplicadasSinRegistro("compras", claves, sleep, false) : [];
  if (aplicadas === null) {
    console.error("[importar] compras: lote fallido sin verificar; se conservan los proveedores nuevos", { claves, compras: anotadas, proveedores: proveedorIds, cuits });
    return fail(500, IMPORT_MESSAGES.loteSinVerificarCompras(claves, cuits));
  }
  const aBorrar = [...new Set([...anotadas, ...aplicadas])];
  const borrado = await borrarComprasNuevas(aBorrar, new Set(), async (id) => {
    try {
      return (await tx.discardVerified(T.id, [id], T.fields.claveArca)).length === 0;
    } catch {
      return false;
    }
  });
  const quedan = aBorrar.filter((id) => !borrado.borradas.includes(id));
  if (quedan.length > 0) {
    console.error("[importar] compras: TANDA INCOMPLETA (lote aplicado sin poder borrar); se conservan los proveedores nuevos", {
      compras: quedan,
      claves,
      proveedores: proveedorIds,
      cuits,
    });
    return fail(500, IMPORT_MESSAGES.comprasAplicadasSinBorrar(quedan, claves, cuits));
  }
  const rp = proveedorIds.length ? await proveedoresAlFinal() : { sinVerificar: [] };
  console.error("[importar] compras: cambio revertido (alta de compras fallida)", { compras: aBorrar, proveedores: proveedorIds });
  if (rp.sinVerificar.length > 0) return fail(500, IMPORT_MESSAGES.tandaIncompleta([], [], [], "compras", conCuit(rp.sinVerificar, cuitPorProveedor), claves));
  return fail(503, IMPORT_MESSAGES.revertido);
}

/** «recXXX (CUIT n)» para cada proveedor nuevo que aparece en un mensaje de error (CC-F6-05b-FIX2). */
const conCuit = (ids: readonly string[], cuitPorProveedor: ReadonlyMap<string, string>) => ids.map((id) => `${id} (CUIT ${cuitPorProveedor.get(id)})`);

/** El ID del proveedor de una fila de Compras: el existente o el creado en esta tanda (por CUIT). */
const proveedorDeFila = (f: FilaBase, provPorCuit: ReadonlyMap<string, string>): string | null =>
  f.proveedor?.id ?? (f.proveedor ? (provPorCuit.get(f.proveedor.cuit) ?? null) : null);

/** El asiento con el ID real del proveedor creado en esta tanda en lugar de `PROVEEDOR_A_CREAR` (Compras). */
export function conProveedorReal(asiento: AsientoArmado, proveedorId: string | null): AsientoArmado {
  if (!asiento.lineas.some((l) => l.proveedor === PROVEEDOR_A_CREAR)) return asiento;
  return { ...asiento, lineas: asiento.lineas.map((l) => (l.proveedor === PROVEEDOR_A_CREAR ? { ...l, proveedor: proveedorId } : l)) };
}

type DatosHuella = Readonly<Record<"fecha" | "cuit" | "moneda" | "tipoCambio" | "impTotal", unknown>>;
type Huella = Partial<Record<"fecha" | "cuit" | "moneda" | "tc" | "totalPesos", string | number>>;

const numero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const texto = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
/**
 * Moneda canónica: pesos («$», «PES», vacío) → ARS; los alias de dólar → USD (`monedaDeComprobante`, la misma
 * de Ventas y Compras, sin lista nueva); otra → su texto.
 */
const monedaCanonica = (v: unknown) => monedaDeComprobante(v) ?? texto(v).toUpperCase();

/** La fila del archivo, completa, normalizada con las MISMAS funciones de la importación. */
function huellaDeFila(d: DatosHuella): Required<Huella> {
  const tc = tcAplicado(numero(d.tipoCambio));
  return {
    fecha: texto(d.fecha).slice(0, 10),
    cuit: soloDigitos(texto(d.cuit)),
    moneda: monedaCanonica(d.moneda),
    tc,
    totalPesos: calcularImportes(numero(d.impTotal), null, null, tc, 1).total,
  };
}

/**
 * Lo que un comprobante guardado SABE (CC-F6-04b-FIX4): un campo vacío o ausente es DESCONOCIDO y no se
 * compara (uno viejo con solo la Clave no tiene nada que comparar). Fecha (AAAA-MM-DD), CUIT de la
 * contraparte (`soloDigitos`; receptor en Ventas, emisor en Compras), moneda canónica, TC aplicado
 * (`tcAplicado`) y total en pesos en centavos (`calcularImportes`, con el TC guardado; si no hay TC
 * guardado, con el de la fila). El Cliente / Proveedor vinculado no se compara.
 */
function huellaGuardada(d: DatosHuella, fila: Required<Huella>): Huella {
  const h: Huella = {};
  if (texto(d.fecha)) h.fecha = texto(d.fecha).slice(0, 10);
  if (soloDigitos(texto(d.cuit))) h.cuit = soloDigitos(texto(d.cuit));
  if (texto(d.moneda)) h.moneda = monedaCanonica(d.moneda);
  const tc = numero(d.tipoCambio);
  if (tc !== null) h.tc = tcAplicado(tc);
  const total = numero(d.impTotal);
  if (total !== null) h.totalPesos = calcularImportes(total, null, null, tc !== null ? tcAplicado(tc) : (fila.tc as number), 1).total;
  return h;
}

/** Los campos que el comprobante guardado conoce y que difieren de la fila. */
const camposDistintos = (guardada: Huella, fila: Required<Huella>) => (Object.keys(guardada) as (keyof Huella)[]).filter((k) => guardada[k] !== fila[k]);

/**
 * Reintento idempotente (CC-F6-04b-FIX3): la Clave de la primera fila «ya importada» cuyo comprobante
 * guardado NO coincide con la fila; null si todas coinciden; undefined si no se pudo leer (fail-closed).
 */
async function primeraYaImportadaDistinta(kind: Kind, filas: readonly FilaBase[]): Promise<string | null | undefined> {
  const T = TABLES[kind];
  const F = T.fields as Record<string, string>;
  const cuitKey = kind === "ventas" ? "nroDocReceptor" : "nroDocEmisor";
  let guardadas: Map<string, DatosHuella>;
  try {
    const claves = new Set(filas.map((f) => f.clave!));
    const rows = await getAirtableClient().list(T.id, { fields: [F.claveArca, F.fecha, F[cuitKey], F.moneda, F.tipoCambio, F.impTotal] });
    guardadas = new Map();
    for (const r of rows) {
      const clave = r.fields[F.claveArca];
      if (typeof clave === "string" && claves.has(clave))
        guardadas.set(clave, { fecha: r.fields[F.fecha], cuit: r.fields[F[cuitKey]], moneda: r.fields[F.moneda], tipoCambio: r.fields[F.tipoCambio], impTotal: r.fields[F.impTotal] });
    }
  } catch {
    console.error(`[importar] ${kind}: no se pudieron leer las ${kind === "ventas" ? "Ventas" : "Compras"} ya importadas para comparar`);
    return undefined;
  }
  for (const f of filas) {
    const guardada = guardadas.get(f.clave!);
    if (!guardada) {
      console.error(`[importar] ${kind}: clave «ya importada» que ya no está en la base (no se escribe nada)`, { clave: f.clave });
      return f.clave!;
    }
    const fila = huellaDeFila({ fecha: f.datos.fecha, cuit: f.datos[cuitKey], moneda: f.datos.moneda, tipoCambio: f.datos.tipoCambio, impTotal: f.datos.impTotal });
    const distintos = camposDistintos(huellaGuardada(guardada, fila), fila);
    if (distintos.length === 0) continue;
    console.error(`[importar] ${kind}: clave ya importada con datos distintos (no se escribe nada)`, { clave: f.clave, campos: distintos });
    return f.clave!;
  }
  return null;
}

/** B1/M1: lo que falta del archivo se calcula desde la base (nunca se acumula ni se confía en el cliente). */
async function conPendientes<R extends ResultadoImportacion & { clavesArchivo?: ReadonlySet<string> }>(kind: Kind, resultado: R, filas: readonly FilaBase[]): Promise<R> {
  const claves = clavesDelArchivo(filas);
  resultado.clavesArchivo = claves;
  try {
    resultado.pendientes = (await estadoDeClaves(kind, claves)).pendientes;
  } catch {
    console.error(`[importar] ${kind}: no se pudieron contar los pendientes del archivo`);
  }
  return resultado;
}

/**
 * createMany falló (CC-F6-04b-FIX, ambigüedad): un lote pudo haberse aplicado igual sin que su ID quedara
 * anotado, así que el rollback no lo cubre. Se CLASIFICA, no se borra a ciegas: se releen las Claves
 * pedidas y lo que exista (después del rollback de lo anotado) es un comprobante aplicado sin registrar, con
 * «Categoría cuenta» y sin asiento → se informa (log + 500) y la próxima vista previa lo muestra «Falta
 * asiento» (reimportar lo repara, no lo duplica). No se borra porque no se puede probar que lo creó este
 * pedido y no otra importación en paralelo. La relectura se intenta hasta 3 veces (CC-F6-04b-FIX2); si no
 * se puede, null: el llamador responde 500 con las Claves ARCA de la tanda (nunca éxito, nunca borra).
 */
async function aplicadasSinRegistro(
  kind: Kind,
  claves: readonly string[],
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  quedanFaltaAsiento = true,
): Promise<string[] | null> {
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const ids =
        kind === "ventas"
          ? [...(await leerVentasImportadas(new Set(claves))).values()].filter(faltaAsiento).map((v) => v.id)
          : [...(await leerComprasImportadas(new Set(claves))).values()].filter(faltaAsientoCompra).map((c) => c.id);
      if (ids.length > 0 && quedanFaltaAsiento) console.error(`[importar] ${kind}: lote aplicado sin registrar (quedan «Falta asiento»)`, { [kind]: ids });
      return ids;
    } catch {
      if (intento < 3) await sleep(500 * intento);
    }
  }
  console.error(`[importar] ${kind}: no se pudo verificar si el lote fallido se aplicó (3 intentos)`, { claves });
  return null;
}
