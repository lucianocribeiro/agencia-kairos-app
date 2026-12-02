import "server-only";

import type { ServiceResult } from "@/lib/abm/types";
import { getAirtableClient, type AirtableRecord } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import { isoToDisplayDate } from "@/lib/format";
import { todayInBuenosAires, type DateRange } from "@/lib/horas/dates";
import { resolveRange } from "@/lib/horas/server/write";
import { toCents } from "@/lib/ventas-compras/money";
import { writeXlsx, type XlsxSheet, type XlsxWriteCell } from "@/lib/xlsx/write";

import { numeroAsiento, rutaOrigen, type ClaseFiltro } from "../diario";
import { lineaActivaValida } from "../integridad";
import {
  armarMayor,
  claseCumple,
  cuentaEnAnterior,
  exigeUnEjercicio,
  MAX_MOVIMIENTOS_EXCEL,
  MAYORES_MESSAGES,
  nombreArchivoMayor,
  paginarMayor,
  parseFiltrosMayor,
  tieneMayor,
  validarCuentaMayor,
  type FiltrosMayor,
  type LineaMayor,
  type QueryMayor,
} from "../mayores";
import { inicioEjercicio } from "../numeracion";
import { compararCodigos, esCodigoValido, etiquetaCuenta } from "../plan-de-cuentas";
import {
  acumularSaldos,
  avisoUsdSinOriginal,
  BALANCE_MESSAGES,
  codigosDuplicados,
  cuentasSinMadre,
  estadoResultados,
  naturalezaDe,
  nombreArchivoBalance,
  parseFiltrosBalance,
  piePorBloques,
  seccionDe,
  seccionesDeClase,
  situacionPatrimonial,
  sumasYSaldos,
  textoPeriodo,
  VISTAS_BALANCE,
  type ColumnaReporte,
  type ControlCuadre,
  type CuentaSaldos,
  type FilaReporte,
  type MovimientoSaldos,
  type Naturaleza,
  type QueryBalance,
  type Seccion,
  type TablaReporte,
  type VistaBalance,
} from "../saldos";
import { leerAsientosNumerados, leerPorIds, type AsientoNumerado } from "./asientos";
import { cargarMaestros, lineasDeMaestro } from "./diario";

/**
 * Mayores y Balance (CC-F6-03b): lecturas de Airtable. Solo lee; nunca escribe.
 *
 * Costo (Airtable: 5 pedidos/s por base, páginas de 100; medido ≈ 0,26 s por página):
 * - Balance: la tabla entera de Asientos (`leerAsientosNumerados()`, 1 pedido cada 100), la tabla
 *   entera de Líneas de asiento con 6 campos (1 pedido cada 100 líneas) y el Plan de cuentas (2), en
 *   paralelo. No hay forma de filtrar las líneas por fecha en Airtable sin un lookup (no se agregan
 *   campos): se leen todas y se filtran en memoria. 5.000 líneas ≈ 14 s; 20.000 ≈ 55 s.
 * - Mayores: los Asientos (enteros, por la Fecha del saldo anterior), el Plan de cuentas con su link
 *   inverso «Líneas de asiento» (las líneas de la cuenta sin leer líneas), un pedido por filtro de
 *   línea (UN, Proyecto, Cliente, Proveedor) y SOLO las líneas de la cuenta hasta «hasta» que suman
 *   (por ID, 1 pedido cada 50). El tope del Excel se chequea antes de leer las líneas.
 */

const P = TABLES.planDeCuentas;
const L = TABLES.lineasAsiento;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const first = (v: unknown) => ids(v)[0] ?? null;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const cents = (v: unknown) => {
  const n = num(v);
  return n === null ? null : toCents(n);
};

const CAMPOS_PLAN = [P.fields.codigo, P.fields.nombre, P.fields.imputable, P.fields.moneda, P.fields.regularizadora, P.fields.rubroEr];

type PlanSaldos = { ok: true; cuentas: CuentaSaldos[]; lineasPorCuenta: Map<string, string[]> } | { ok: false; status: 409; error: string };

/**
 * El Plan de cuentas (solo códigos válidos). Con `conLineas`, también el link inverso «Líneas de asiento»
 * de cada cuenta. Falla cerrado: con un código repetido (comparado como texto) no devuelve cuentas,
 * así Mayores y Balance nunca muestran números armados con un plan ambiguo.
 */
async function leerPlanSaldos(conLineas: boolean): Promise<PlanSaldos> {
  const records = await getAirtableClient().list(P.id, { fields: conLineas ? [...CAMPOS_PLAN, P.fields.lineasDeAsiento] : CAMPOS_PLAN });
  const cuentas: CuentaSaldos[] = [];
  const lineasPorCuenta = new Map<string, string[]>();
  for (const r of records) {
    const codigo = text(r.fields[P.fields.codigo]);
    if (!esCodigoValido(codigo)) continue;
    cuentas.push({
      id: r.id,
      codigo,
      nombre: text(r.fields[P.fields.nombre]),
      imputable: r.fields[P.fields.imputable] === true,
      moneda: text(r.fields[P.fields.moneda]) || null,
      regularizadora: r.fields[P.fields.regularizadora] === true,
      rubroEr: text(r.fields[P.fields.rubroEr]) || null,
    });
    if (conLineas) lineasPorCuenta.set(r.id, ids(r.fields[P.fields.lineasDeAsiento]));
  }
  const repetidos = codigosDuplicados(cuentas);
  if (repetidos.length > 0) return { ok: false, status: 409, error: BALANCE_MESSAGES.codigosDuplicados(repetidos) };
  cuentas.sort((a, b) => compararCodigos(a.codigo, b.codigo));
  return { ok: true, cuentas, lineasPorCuenta };
}

/** Vigentes con Fecha, por ID. */
const vigentes = (asientos: readonly AsientoNumerado[]) => new Map(asientos.filter((a) => a.estado === "Vigente" && a.fecha).map((a) => [a.id, a]));

// ── Balance ─────────────────────────────────────────────────────────────────

export interface BalanceData {
  range: DateRange;
  clase: ClaseFiltro;
  vista: VistaBalance;
  secciones: Seccion[];
  /** Primer día del ejercicio de «hasta». */
  inicioEjercicio: string;
  /** Del inicio del ejercicio de hoy a hoy (el atajo «Ejercicio actual» y el período por defecto). */
  ejercicioActual: DateRange;
  sumasYSaldos: TablaReporte;
  situacion: TablaReporte;
  resultados: TablaReporte;
  /** Los tres controles de cuadre (por sección), siempre calculados. */
  controles: ControlCuadre[];
  avisos: string[];
}

const CAMPOS_LINEA_BALANCE = [L.fields.asiento, L.fields.cuenta, L.fields.debe, L.fields.haber, L.fields.monedaOriginal, L.fields.importeMonedaOriginal];

/**
 * Las tres vistas del Balance con los mismos filtros (período y Clase), los controles de cuadre y los
 * avisos. Sin Fecha: del inicio del ejercicio actual a hoy. El período tiene que estar dentro de un
 * ejercicio (las cuentas de resultado vuelven a 0 en cada uno). La pantalla y el Excel salen de acá.
 */
export async function cargarBalance(q: QueryBalance, now = new Date()): Promise<ServiceResult<BalanceData>> {
  const parsed = parseFiltrosBalance(q);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const today = todayInBuenosAires(now);
  let pedido: DateRange | null = null;
  if (q.desde || q.hasta) {
    const resolved = resolveRange(q.desde, q.hasta, today);
    if ("error" in resolved) return { ok: false, status: 400, error: resolved.error };
    pedido = resolved.range;
  }

  const [numerados, plan, lineas] = await Promise.all([leerAsientosNumerados(), leerPlanSaldos(false), getAirtableClient().list(L.id, { fields: CAMPOS_LINEA_BALANCE })]);
  if (!numerados.ok) return { ok: false, status: 500, error: numerados.error };
  if (!plan.ok) return plan;
  const { cierre } = numerados;
  const ejercicioActual: DateRange = { desde: inicioEjercicio(today, cierre), hasta: today };
  const range: DateRange = pedido ?? ejercicioActual;
  const inicio = inicioEjercicio(range.hasta, cierre);
  if (range.desde < inicio) return { ok: false, status: 400, error: BALANCE_MESSAGES.unEjercicio(isoToDisplayDate(inicio), isoToDisplayDate(range.hasta)) };

  const { movimientos, invalidas } = movimientosVigentes(lineas, vigentes(numerados.data), range.hasta);
  const { cuentas } = plan;
  const acumulado = acumularSaldos(cuentas, movimientos, range, cierre);
  const secciones = seccionesDeClase(parsed.clase);
  const sys = sumasYSaldos(cuentas, acumulado, secciones);
  const esp = situacionPatrimonial(cuentas, acumulado, secciones);
  const er = estadoResultados(cuentas, acumulado, secciones);

  const avisos: string[] = [];
  const sinMadre = cuentasSinMadre(cuentas);
  if (sinMadre.length > 0) avisos.push(BALANCE_MESSAGES.sinMadre(sinMadre));
  if (acumulado.desconocidas.size > 0) avisos.push(BALANCE_MESSAGES.desconocidas(acumulado.desconocidas.size));
  if (invalidas > 0) avisos.push(BALANCE_MESSAGES.lineasInvalidas(invalidas));
  if (er.sinRubro.length > 0) avisos.push(BALANCE_MESSAGES.sinRubroEr(er.sinRubro));
  const usd = avisoUsdSinOriginal(
    cuentas.filter((c) => secciones.includes(seccionDe(c.codigo))),
    acumulado.usdSinOriginal,
  );
  if (usd) avisos.push(usd);

  return {
    ok: true,
    data: {
      range,
      clase: parsed.clase,
      vista: parsed.vista,
      secciones,
      inicioEjercicio: inicio,
      ejercicioActual,
      sumasYSaldos: sys.tabla,
      situacion: esp.tabla,
      resultados: er.tabla,
      controles: [...sys.controles, ...esp.controles],
      avisos,
    },
  };
}

/**
 * Las líneas de asientos Vigentes con Fecha ≤ `hasta`, en centavos. Una línea que no cumple
 * `lineaActivaValida` (el predicado de --verify) no se suma y se cuenta para el aviso.
 */
function movimientosVigentes(lineas: readonly AirtableRecord[], porId: ReadonlyMap<string, AsientoNumerado>, hasta: string): { movimientos: MovimientoSaldos[]; invalidas: number } {
  const F = L.fields;
  const movimientos: MovimientoSaldos[] = [];
  let invalidas = 0;
  for (const r of lineas) {
    const asiento = porId.get(first(r.fields[F.asiento]) ?? "");
    if (!asiento || !asiento.fecha || asiento.fecha > hasta) continue;
    const cuenta = first(r.fields[F.cuenta]);
    if (!cuenta || !lineaActivaValida({ debe: r.fields[F.debe], haber: r.fields[F.haber] })) {
      invalidas++;
      continue;
    }
    movimientos.push({
      cuenta,
      fecha: asiento.fecha,
      debe: cents(r.fields[F.debe])!,
      haber: cents(r.fields[F.haber])!,
      moneda: text(r.fields[F.monedaOriginal]) || null,
      original: cents(r.fields[F.importeMonedaOriginal]),
    });
  }
  return { movimientos, invalidas };
}

export function tablaDeBalance(d: BalanceData, vista: VistaBalance): TablaReporte {
  return vista === "situacion" ? d.situacion : vista === "resultados" ? d.resultados : d.sumasYSaldos;
}

// ── Excel ───────────────────────────────────────────────────────────────────

const ANCHO: Record<string, number> = { cuenta: 48, concepto: 40, fecha: 12, numero: 12, origen: 12, tercero: 28, un: 18, proyecto: 24, moneda: 9, tc: 10 };
const FILAS_NEGRITA = new Set<FilaReporte["tipo"]>(["seccion", "titulo", "subtotal", "total"]);

/**
 * Una tabla (el mismo modelo que la pantalla) → hoja de Excel: título, subtítulos (cuenta y período),
 * encabezado, las filas y, DESPUÉS de las filas, el pie: todos los avisos y todos los controles
 * (`piePorBloques`). La primera columna de texto lleva la sangría de la jerarquía (dos espacios por nivel).
 */
export function tablaToSheet(
  titulo: string,
  subtitulos: readonly string[],
  columnas: readonly ColumnaReporte[],
  filas: readonly FilaReporte[],
  nombre: string,
  pie: readonly { titulo: string; lineas: readonly string[] }[] = [],
): XlsxSheet {
  const encabezado: XlsxWriteCell[] = columnas.map((c) => ({ v: c.label, s: "bold" as const }));
  const rows = filas.map((f): XlsxWriteCell[] =>
    f.celdas.map((v, i) => {
      if (v === null || v === "") return null;
      const negrita = FILAS_NEGRITA.has(f.tipo);
      const tipo = columnas[i].tipo;
      if (typeof v === "string") return { v: i === 0 && f.profundidad > 0 ? `${"  ".repeat(f.profundidad)}${v}` : v, s: negrita ? "bold" : "text" };
      if (tipo === "money") return { v: v / 100, s: negrita ? "moneyBold" : "money" };
      return { v, s: "text" };
    }),
  );
  return {
    name: nombre,
    widths: columnas.map((c) => ANCHO[c.key] ?? 16),
    rows: [
      [{ v: titulo, s: "title" }],
      ...subtitulos.map((s) => [s]),
      [],
      encabezado,
      ...rows,
      ...pie.flatMap((b): XlsxWriteCell[][] => [[], [{ v: b.titulo, s: "bold" }], ...b.lineas.map((l) => [l])]),
    ],
  };
}

export function balanceXlsx(d: BalanceData, vista: VistaBalance): { bytes: Buffer; filename: string } {
  const v = VISTAS_BALANCE.find((x) => x.value === vista)!;
  const tabla = tablaDeBalance(d, vista);
  const periodo = vista === "situacion" ? `Al ${isoToDisplayDate(d.range.hasta)}` : textoPeriodo(d.range);
  const sheet = tablaToSheet(v.titulo, [periodo], tabla.columnas, tabla.filas, tabla.nombre, piePorBloques(d.avisos, d.controles));
  return { bytes: writeXlsx(sheet), filename: nombreArchivoBalance(v.archivo, d.range) };
}

// ── Mayores ─────────────────────────────────────────────────────────────────

interface Opcion {
  value: string;
  label: string;
}

export interface OpcionesMayor {
  cuentas: Opcion[];
  unidades: Opcion[];
  proyectos: Opcion[];
  clientes: Opcion[];
  proveedores: Opcion[];
}

export interface MayorCuenta {
  id: string;
  codigo: string;
  label: string;
  titulo: boolean;
  usd: boolean;
  naturaleza: Naturaleza;
}

export interface MayorData {
  range: DateRange;
  filtros: FiltrosMayor;
  /** null: todavía no se eligió una cuenta (la pantalla muestra solo los filtros). */
  cuenta: MayorCuenta | null;
  columnas: ColumnaReporte[];
  /** Página 1: el saldo anterior; las siguientes: el saldo que viene de la página anterior. */
  primera: FilaReporte | null;
  movimientos: FilaReporte[];
  total: FilaReporte | null;
  /** Saldo anterior al período (siempre el del período, en cualquier página). */
  saldoAnterior: FilaReporte | null;
  pagina: number;
  paginas: number;
  cantidad: number;
  avisos: string[];
  opciones: OpcionesMayor;
}

const CAMPOS_LINEA_MAYOR = [L.fields.asiento, L.fields.orden, L.fields.cuenta, L.fields.debe, L.fields.haber, L.fields.monedaOriginal, L.fields.importeMonedaOriginal, L.fields.tc, L.fields.unidadNegocio, L.fields.proyecto, L.fields.cliente, L.fields.proveedor];

/**
 * El Mayor de una cuenta. `alcance`: «pagina» (pantalla y API: 50 movimientos por página, con el saldo
 * acumulado de todo el período) o «todo» (Excel: todos los movimientos, tope MAX_MOVIMIENTOS_EXCEL,
 * chequeado antes de leer las líneas). Sin Fecha → mes actual (como el Diario).
 */
export async function cargarMayor(q: QueryMayor, alcance: "pagina" | "todo" = "pagina", now = new Date()): Promise<ServiceResult<MayorData>> {
  const resolved = resolveRange(q.desde, q.hasta, todayInBuenosAires(now));
  if ("error" in resolved) return { ok: false, status: 400, error: resolved.error };
  const parsed = parseFiltrosMayor(q);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const { range } = resolved;
  const { filtros } = parsed;
  if (!filtros.cuenta && alcance === "todo") {
    // El plan se valida ANTES de «Elegí una cuenta»: con códigos repetidos, 409 primero (como Balance y Mayores).
    // Es la única lectura de este camino.
    const plan = await leerPlanSaldos(false);
    if (!plan.ok) return plan;
    return { ok: false, status: 400, error: MAYORES_MESSAGES.sinCuenta };
  }

  const T = TABLES;
  const [numerados, plan, maestros, un, proyecto, cliente, proveedor] = await Promise.all([
    filtros.cuenta ? leerAsientosNumerados() : null,
    leerPlanSaldos(Boolean(filtros.cuenta)),
    cargarMaestros(),
    lineasDeMaestro(T.unidadesNegocio.id, T.unidadesNegocio.fields.lineasDeAsiento, filtros.un),
    lineasDeMaestro(T.proyectos.id, T.proyectos.fields.lineasDeAsiento, filtros.proyecto),
    lineasDeMaestro(T.clientes.id, T.clientes.fields.lineasDeAsiento, filtros.cliente),
    lineasDeMaestro(T.proveedores.id, T.proveedores.fields.lineasDeAsiento, filtros.proveedor),
  ]);
  if (!plan.ok) return plan;
  const opciones = opcionesMayor(plan.cuentas, maestros.opciones, maestros.refs);
  const vacio: MayorData = { range, filtros, cuenta: null, columnas: [], primera: null, movimientos: [], total: null, saldoAnterior: null, pagina: 1, paginas: 1, cantidad: 0, avisos: [], opciones };
  if (!filtros.cuenta || !numerados) return { ok: true, data: vacio };
  if (!numerados.ok) return { ok: false, status: 500, error: numerados.error };
  const { cierre } = numerados;

  const valida = validarCuentaMayor(filtros.cuenta, plan.cuentas);
  if (!valida.ok) return { ok: false, status: 400, error: valida.error };
  const { raiz, subarbol } = valida;
  const unEjercicio = exigeUnEjercicio(subarbol, range, cierre);
  if (unEjercicio) return { ok: false, status: 400, error: unEjercicio };

  // Las líneas candidatas sin leer líneas: el inverso de cada cuenta ∩ los filtros de línea ∩ las líneas
  // de asientos Vigentes (Clase) con Fecha ≤ hasta (el inverso de cada asiento).
  const cuentaDeLinea = new Map<string, CuentaSaldos>();
  for (const c of subarbol) for (const id of plan.lineasPorCuenta.get(c.id) ?? []) cuentaDeLinea.set(id, c);
  const filtrosLinea = [un, proyecto, cliente, proveedor].filter((s): s is Set<string> => s !== null);
  const asientoDeLinea = new Map<string, AsientoNumerado>();
  for (const a of vigentes(numerados.data).values()) {
    if (a.fecha! > range.hasta || !claseCumple(a.clase, filtros.clase)) continue;
    for (const id of a.lineas) asientoDeLinea.set(id, a);
  }
  const necesarias: string[] = [];
  let enPeriodo = 0;
  for (const [id, c] of cuentaDeLinea) {
    const a = asientoDeLinea.get(id);
    if (!a || !filtrosLinea.every((s) => s.has(id))) continue;
    if (a.fecha! >= range.desde) enPeriodo++;
    else if (!cuentaEnAnterior(c.codigo, a.fecha!, range, cierre)) continue;
    necesarias.push(id);
  }
  if (alcance === "todo" && enPeriodo > MAX_MOVIMIENTOS_EXCEL) return { ok: false, status: 400, error: MAYORES_MESSAGES.demasiados };

  const F = L.fields;
  const refs = maestros.refs;
  let invalidas = 0;
  const lineas: LineaMayor[] = [];
  for (const r of await leerPorIds(L.id, necesarias, CAMPOS_LINEA_MAYOR)) {
    const a = asientoDeLinea.get(r.id)!;
    const cuentaId = first(r.fields[F.cuenta]);
    // La línea tiene que seguir siendo de esa cuenta y de ese asiento (releída).
    if (cuentaId !== cuentaDeLinea.get(r.id)?.id || first(r.fields[F.asiento]) !== a.id) continue;
    if (!lineaActivaValida({ debe: r.fields[F.debe], haber: r.fields[F.haber] })) {
      invalidas++;
      continue;
    }
    const cli = first(r.fields[F.cliente]);
    const prov = first(r.fields[F.proveedor]);
    const unId = first(r.fields[F.unidadNegocio]);
    const proyId = first(r.fields[F.proyecto]);
    lineas.push({
      lineaId: r.id,
      asientoId: a.id,
      fecha: a.fecha!,
      createdTime: a.createdTime,
      ordenLinea: num(r.fields[F.orden]),
      numero: numeroAsiento(a.ejercicio, a.numero),
      concepto: a.concepto,
      origen: a.origen ?? "",
      origenRuta: rutaOrigen(a.origen, a.venta[0] ?? a.compra[0] ?? a.tesoreria[0] ?? null),
      cuentaId,
      tercero: (cli && refs.clientes.get(cli)) || (prov && refs.proveedores.get(prov)) || "",
      un: (unId && refs.unidades.get(unId)) || "",
      proyecto: (proyId && refs.proyectos.get(proyId)) || "",
      moneda: text(r.fields[F.monedaOriginal]) || null,
      original: cents(r.fields[F.importeMonedaOriginal]),
      tc: num(r.fields[F.tc]),
      debe: cents(r.fields[F.debe])!,
      haber: cents(r.fields[F.haber])!,
    });
  }

  const mayor = armarMayor(raiz, subarbol, lineas, range, cierre);
  const pagina = alcance === "todo" ? { primera: mayor.saldoAnterior, movimientos: mayor.movimientos, total: mayor.total, pagina: 1, paginas: 1, cantidad: mayor.movimientos.length } : paginarMayor(mayor, parsed.pagina);
  const avisos: string[] = [];
  if (invalidas > 0) avisos.push(BALANCE_MESSAGES.lineasInvalidas(invalidas));
  if (seccionDe(raiz.codigo) === "noDocumentado" && filtros.clase === "normal") avisos.push(MAYORES_MESSAGES.rubro6Normal);
  const usd = avisoUsdSinOriginal(subarbol, mayor.usdSinOriginal);
  if (usd) avisos.push(usd);
  return {
    ok: true,
    data: {
      ...vacio,
      cuenta: { id: raiz.id, codigo: raiz.codigo, label: etiquetaCuenta(raiz.codigo, raiz.nombre), titulo: !raiz.imputable, usd: !raiz.imputable ? false : raiz.moneda === "USD", naturaleza: naturalezaDe(raiz.codigo) },
      columnas: mayor.columnas,
      primera: pagina.primera,
      movimientos: pagina.movimientos,
      total: pagina.total,
      saldoAnterior: mayor.saldoAnterior,
      pagina: pagina.pagina,
      paginas: pagina.paginas,
      cantidad: pagina.cantidad,
      avisos,
    },
  };
}

/** Cuentas para elegir: imputables y títulos con alguna imputable debajo que no sean mixtos (`tieneMayor`), en orden de código. */
function opcionesMayor(cuentas: readonly CuentaSaldos[], base: { unidades: Opcion[]; proyectos: Opcion[] }, refs: { clientes: ReadonlyMap<string, string>; proveedores: ReadonlyMap<string, string> }): OpcionesMayor {
  const porLabel = (a: Opcion, b: Opcion) => a.label.localeCompare(b.label, "es");
  return {
    cuentas: cuentas
      .filter((c) => tieneMayor(c, cuentas))
      .map((c) => ({ value: c.id, label: `${etiquetaCuenta(c.codigo, c.nombre)}${c.imputable ? "" : " (título)"}` })),
    unidades: base.unidades,
    proyectos: base.proyectos,
    clientes: [...refs.clientes].map(([value, label]) => ({ value, label })).sort(porLabel),
    proveedores: [...refs.proveedores].map(([value, label]) => ({ value, label })).sort(porLabel),
  };
}

export function mayorXlsx(d: MayorData): { bytes: Buffer; filename: string } {
  const filas = [d.saldoAnterior!, ...d.movimientos, d.total!];
  const avisos = [...(d.movimientos.length === 0 ? [MAYORES_MESSAGES.vacio] : []), ...d.avisos];
  const sheet = tablaToSheet("Mayor", [d.cuenta!.label, textoPeriodo(d.range)], d.columnas, filas, "Mayor", piePorBloques(avisos, []));
  return { bytes: writeXlsx(sheet), filename: nombreArchivoMayor(d.cuenta!.codigo, d.range) };
}
