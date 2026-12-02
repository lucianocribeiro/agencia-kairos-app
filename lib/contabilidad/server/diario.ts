import "server-only";

import type { ServiceResult } from "@/lib/abm/types";
import { getAirtableClient, type AirtableRecord } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import { todayInBuenosAires, type DateRange } from "@/lib/horas/dates";
import { resolveRange } from "@/lib/horas/server/write";
import { toCents } from "@/lib/ventas-compras/money";
import { writeXlsx, type XlsxSheet, type XlsxWriteCell } from "@/lib/xlsx/write";

import { ORIGENES_ASIENTO, type OrigenAsiento } from "../asientos";
import {
  agruparLineas,
  armarAsiento,
  COLUMNAS_DIARIO,
  DIARIO_MESSAGES,
  filasDiario,
  filtrarAsientos,
  lineasQueCumplen,
  MAX_ASIENTOS_EXCEL,
  nombreArchivoDiario,
  paginar,
  parseFiltrosDiario,
  tieneFiltroDeLinea,
  type AsientoVista,
  type CabeceraAsiento,
  type FiltrosDiario,
  type LineaLeidaDiario,
  type QueryDiario,
  type RefsDiario,
} from "../diario";
import { compararCodigos, etiquetaCuenta } from "../plan-de-cuentas";
import { leerAsientosNumerados, leerPorIds, type AsientoNumerado } from "./asientos";

/**
 * Diario (CC-F6-03a): lecturas de Airtable. Solo lee; nunca escribe.
 *
 * Costo por pedido (Airtable: 5 pedidos/s por base, el cliente los espacia):
 * - el Parámetro del cierre (1) y los asientos desde el primer día del ejercicio de «desde» hasta
 *   «hasta» (`leerAsientosNumerados(rango)`: 1 pedido cada 100 asientos);
 * - un filtro de línea (Cuenta, UN, Proyecto): 1 pedido por filtro (el link inverso «Líneas de
 *   asiento» del Maestro da las líneas; las del asiento salen de su propio inverso, sin leer líneas);
 * - las líneas SOLO de los asientos de la página (1 pedido cada 50 líneas) o, en el Excel, de todos
 *   los asientos filtrados (tope MAX_ASIENTOS_EXCEL);
 * - los Maestros con los nombres (Plan de cuentas, UN, Proyectos, Clientes, Proveedores: 1 pedido cada
 *   100 registros, en paralelo).
 */

const L = TABLES.lineasAsiento;
const P = TABLES.planDeCuentas;
const UN = TABLES.unidadesNegocio;
const PR = TABLES.proyectos;
const CL = TABLES.clientes;
const PV = TABLES.proveedores;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const first = (v: unknown) => ids(v)[0] ?? null;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const cents = (v: unknown) => {
  const n = num(v);
  return n === null ? null : toCents(n);
};

export interface OpcionDiario {
  value: string;
  label: string;
}

export interface OpcionesDiario {
  origenes: readonly OrigenAsiento[];
  cuentas: OpcionDiario[];
  unidades: OpcionDiario[];
  proyectos: OpcionDiario[];
}

export interface DiarioData {
  range: DateRange;
  filtros: FiltrosDiario;
  /** Los asientos de la página (o todos, en el Excel), con sus líneas. */
  items: AsientoVista[];
  pagina: number;
  paginas: number;
  /** Asientos del conjunto filtrado (no solo la página). */
  cantidad: number;
  opciones: OpcionesDiario;
}

export interface Maestros {
  refs: RefsDiario;
  opciones: OpcionesDiario;
}

/** Los Maestros que nombran las líneas y arman las opciones de los filtros (en paralelo). */
export async function cargarMaestros(): Promise<Maestros> {
  const client = getAirtableClient();
  const [cuentas, unidades, proyectos, clientes, proveedores] = await Promise.all([
    client.list(P.id, { fields: [P.fields.codigo, P.fields.nombre, P.fields.imputable] }),
    client.list(UN.id, { fields: [UN.fields.nombre] }),
    client.list(PR.id, { fields: [PR.fields.codigo, PR.fields.nombreCorto] }),
    client.list(CL.id, { fields: [CL.fields.nombre, CL.fields.sigla] }),
    client.list(PV.id, { fields: [PV.fields.nombre] }),
  ]);
  const proyecto = (r: AirtableRecord) => {
    const codigo = text(r.fields[PR.fields.codigo]);
    const nombre = text(r.fields[PR.fields.nombreCorto]);
    return codigo && nombre ? `${codigo} ${nombre}` : codigo || nombre || "(sin código)";
  };
  const refs: RefsDiario = {
    cuentas: new Map(cuentas.map((r) => [r.id, { codigo: text(r.fields[P.fields.codigo]), nombre: text(r.fields[P.fields.nombre]) }])),
    unidades: new Map(unidades.map((r) => [r.id, text(r.fields[UN.fields.nombre]) || "(sin nombre)"])),
    proyectos: new Map(proyectos.map((r) => [r.id, proyecto(r)])),
    clientes: new Map(clientes.map((r) => [r.id, text(r.fields[CL.fields.nombre]) || text(r.fields[CL.fields.sigla]) || "(sin nombre)"])),
    proveedores: new Map(proveedores.map((r) => [r.id, text(r.fields[PV.fields.nombre]) || "(sin nombre)"])),
  };
  const porLabel = (a: OpcionDiario, b: OpcionDiario) => a.label.localeCompare(b.label, "es");
  return {
    refs,
    opciones: {
      origenes: ORIGENES_ASIENTO,
      // Solo imputables (las únicas que llevan líneas), activas o no; orden por código.
      cuentas: cuentas
        .filter((r) => r.fields[P.fields.imputable] === true && text(r.fields[P.fields.codigo]))
        .sort((a, b) => compararCodigos(text(a.fields[P.fields.codigo]), text(b.fields[P.fields.codigo])))
        .map((r) => ({ value: r.id, label: etiquetaCuenta(text(r.fields[P.fields.codigo]), text(r.fields[P.fields.nombre])) })),
      unidades: [...refs.unidades].map(([value, label]) => ({ value, label })).sort(porLabel),
      proyectos: [...refs.proyectos].map(([value, label]) => ({ value, label })).sort(porLabel),
    },
  };
}

/** Las líneas de un Maestro, por su link inverso «Líneas de asiento». Maestro inexistente → ninguna. */
export async function lineasDeMaestro(tableId: string, inverso: string, id: string | null): Promise<Set<string> | null> {
  if (!id) return null;
  const r = await getAirtableClient().get(tableId, id, { fields: [inverso] });
  return new Set(ids(r?.fields[inverso]));
}

const CAMPOS_LINEA = [L.fields.asiento, L.fields.orden, L.fields.cuenta, L.fields.debe, L.fields.haber, L.fields.monedaOriginal, L.fields.importeMonedaOriginal, L.fields.tc, L.fields.unidadNegocio, L.fields.proyecto, L.fields.cliente, L.fields.proveedor];

/** Las líneas por ID (1 pedido cada 50), con los importes en centavos enteros. */
async function leerLineasDiario(lineaIds: readonly string[]): Promise<LineaLeidaDiario[]> {
  if (lineaIds.length === 0) return [];
  const F = L.fields;
  return (await leerPorIds(L.id, lineaIds, CAMPOS_LINEA)).map((r) => ({
    id: r.id,
    asiento: ids(r.fields[F.asiento]),
    orden: num(r.fields[F.orden]),
    cuenta: first(r.fields[F.cuenta]),
    debe: cents(r.fields[F.debe]),
    haber: cents(r.fields[F.haber]),
    moneda: text(r.fields[F.monedaOriginal]) || null,
    importeOriginal: cents(r.fields[F.importeMonedaOriginal]),
    tc: num(r.fields[F.tc]),
    un: first(r.fields[F.unidadNegocio]),
    proyecto: first(r.fields[F.proyecto]),
    cliente: first(r.fields[F.cliente]),
    proveedor: first(r.fields[F.proveedor]),
  }));
}

const cabecera = (a: AsientoNumerado): CabeceraAsiento => ({
  id: a.id,
  createdTime: a.createdTime,
  fecha: a.fecha,
  concepto: a.concepto,
  origen: a.origen,
  estado: a.estado,
  clase: a.clase,
  lineas: a.lineas,
  origenId: a.venta[0] ?? a.compra[0] ?? a.tesoreria[0] ?? null,
  numero: a.numero,
  ejercicio: a.ejercicio,
});

/** Asientos con sus líneas (solo las de esos asientos) → vistas, en el mismo orden. */
async function conLineas(asientos: readonly CabeceraAsiento[], refs: RefsDiario): Promise<AsientoVista[]> {
  const lineas = await leerLineasDiario(asientos.flatMap((a) => a.lineas));
  const porAsiento = agruparLineas(lineas);
  return asientos.map((a) => armarAsiento(a, porAsiento.get(a.id) ?? [], refs));
}

/**
 * El Diario. `alcance`: «pagina» (la pantalla y la API: las líneas solo de los asientos de la página)
 * o «todo» (el Excel: todos los asientos filtrados, con tope). La pantalla y el Excel salen de ESTA
 * función con los mismos filtros. Sin Fecha → mes actual.
 */
export async function cargarDiario(q: QueryDiario, alcance: "pagina" | "todo" = "pagina", now = new Date()): Promise<ServiceResult<DiarioData>> {
  const resolved = resolveRange(q.desde, q.hasta, todayInBuenosAires(now));
  if ("error" in resolved) return { ok: false, status: 400, error: resolved.error };
  const parsed = parseFiltrosDiario(q);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const { range } = resolved;
  const { filtros } = parsed;

  const [numerados, maestros, cuenta, un, proyecto] = await Promise.all([
    leerAsientosNumerados(range),
    cargarMaestros(),
    lineasDeMaestro(P.id, P.fields.lineasDeAsiento, filtros.cuenta),
    lineasDeMaestro(UN.id, UN.fields.lineasDeAsiento, filtros.un),
    lineasDeMaestro(PR.id, PR.fields.lineasDeAsiento, filtros.proyecto),
  ]);
  if (!numerados.ok) return { ok: false, status: 500, error: numerados.error };
  const cumplen = tieneFiltroDeLinea(filtros) ? lineasQueCumplen([cuenta, un, proyecto]) : null;
  const filtrados = filtrarAsientos(numerados.data.map(cabecera), range, filtros, cumplen);

  if (alcance === "todo" && filtrados.length > MAX_ASIENTOS_EXCEL) return { ok: false, status: 400, error: DIARIO_MESSAGES.demasiados };
  const pagina = alcance === "todo" ? { items: filtrados, pagina: 1, paginas: 1, cantidad: filtrados.length } : paginar(filtrados, parsed.pagina);
  const asientos = await conLineas(pagina.items, maestros.refs);
  return { ok: true, data: { range, filtros, items: asientos, pagina: pagina.pagina, paginas: pagina.paginas, cantidad: pagina.cantidad, opciones: maestros.opciones } };
}

// ── Excel ───────────────────────────────────────────────────────────────────

const ANCHOS: Record<(typeof COLUMNAS_DIARIO)[number]["key"], number> = {
  numero: 10,
  fecha: 12,
  concepto: 36,
  origen: 12,
  clase: 16,
  cuenta: 40,
  un: 20,
  proyecto: 24,
  tercero: 28,
  moneda: 9,
  importeOriginal: 16,
  tc: 10,
  debe: 16,
  haber: 16,
};

/** Filas del Diario (filasDiario, el mismo modelo de la pantalla) → hoja de Excel. */
export function diarioToSheet(d: DiarioData): XlsxSheet {
  const titulo: XlsxWriteCell[] = [{ v: "Diario", s: "title" }];
  const periodo: XlsxWriteCell[] = [`Del ${d.range.desde.split("-").reverse().join("/")} al ${d.range.hasta.split("-").reverse().join("/")}`];
  const encabezado: XlsxWriteCell[] = COLUMNAS_DIARIO.map((c) => ({ v: c.label, s: "bold" as const }));
  const filas = filasDiario(d.items).map((f): XlsxWriteCell[] =>
    f.celdas.map((v, i) => {
      if (v === null || v === "") return null;
      const tipo = COLUMNAS_DIARIO[i].tipo;
      const total = f.tipo === "total";
      if (typeof v === "string") return { v, s: total ? "bold" : "text" };
      if (tipo === "money") return { v: v / 100, s: total ? "moneyBold" : "money" };
      return { v, s: "text" }; // TC: número con formato General (hasta 4 decimales)
    }),
  );
  const vacio: XlsxWriteCell[][] = d.items.length === 0 ? [[DIARIO_MESSAGES.vacio]] : [];
  return { name: "Diario", widths: COLUMNAS_DIARIO.map((c) => ANCHOS[c.key]), rows: [titulo, periodo, [], encabezado, ...filas, ...vacio] };
}

export function diarioXlsx(d: DiarioData): { bytes: Buffer; filename: string } {
  return { bytes: writeXlsx(diarioToSheet(d)), filename: nombreArchivoDiario(d.range.desde, d.range.hasta) };
}

// ── Un asiento ──────────────────────────────────────────────────────────────

export interface AsientoDetalleData {
  asiento: AsientoVista;
}

const RECORD_ID_RE = /^rec[A-Za-z0-9]{14}$/;
const CAMPOS_ASIENTO_DETALLE = Object.freeze([
  TABLES.asientos.fields.concepto,
  TABLES.asientos.fields.fecha,
  TABLES.asientos.fields.origen,
  TABLES.asientos.fields.estado,
  TABLES.asientos.fields.clase,
  TABLES.asientos.fields.venta,
  TABLES.asientos.fields.compra,
  TABLES.asientos.fields.tesoreria,
  TABLES.asientos.fields.lineas,
]);

/**
 * Un asiento con sus líneas y su número (Vigente: se numera leyendo su ejercicio hasta su Fecha;
 * Anulado: se muestra sin número). No existe → 404.
 */
export async function cargarAsiento(id: string): Promise<ServiceResult<AsientoDetalleData>> {
  if (!RECORD_ID_RE.test(id)) return { ok: false, status: 404, error: DIARIO_MESSAGES.noEncontrado };
  const A = TABLES.asientos.fields;
  const [r] = await leerPorIds(TABLES.asientos.id, [id], CAMPOS_ASIENTO_DETALLE);
  if (!r) return { ok: false, status: 404, error: DIARIO_MESSAGES.noEncontrado };
  const fecha = typeof r.fields[A.fecha] === "string" ? (r.fields[A.fecha] as string) : null;
  const estado = text(r.fields[A.estado]) || null;
  const [numerados, maestros] = await Promise.all([estado === "Vigente" && fecha ? leerAsientosNumerados({ desde: fecha, hasta: fecha }) : null, cargarMaestros()]);
  if (numerados && !numerados.ok) return { ok: false, status: 500, error: numerados.error };
  const propio = numerados?.data.find((a) => a.id === id);
  const numero = { numero: propio?.numero ?? null, ejercicio: propio?.ejercicio ?? null };
  const cab: CabeceraAsiento = {
    id,
    createdTime: r.createdTime,
    fecha,
    concepto: text(r.fields[A.concepto]),
    origen: text(r.fields[A.origen]) || null,
    estado,
    clase: text(r.fields[A.clase]) || null,
    lineas: ids(r.fields[A.lineas]),
    origenId: first(r.fields[A.venta]) ?? first(r.fields[A.compra]) ?? first(r.fields[A.tesoreria]),
    ...numero,
  };
  const [asiento] = await conLineas([cab], maestros.refs);
  return { ok: true, data: { asiento } };
}
