/**
 * Diario (CC-F6-03a · Contabilidad, parte A). Client-safe y puro: filtros, orden, paginación,
 * agrupado de líneas por asiento, totales en centavos enteros de ARS y el modelo de filas que usan
 * la pantalla y el Excel. Solo lectura: el Diario nunca escribe.
 *
 * - Solo asientos Vigentes, ordenados por Fecha, createdTime e ID (`compararAsientos`, el mismo
 *   orden de la numeración). El número se calcula al leer (`numerarAsientos`) y se muestra como
 *   «ejercicio/número» (2027/1).
 * - Filtros de asiento: Fecha (desde/hasta), Origen y Clase. Clase: «Normal» por defecto (los libros
 *   formales: sin el rubro 6), «No documentado» o «Todas»; compara exactamente con el Clase guardado.
 * - Filtros de línea: Cuenta, UN y Proyecto. Un asiento entra si tiene al menos UNA línea que cumple
 *   TODOS los filtros de línea elegidos (la misma línea). Se muestra el asiento entero (todas sus
 *   líneas), así los totales siguen balanceando.
 */
import { formatNumber, isoToDisplayDate } from "@/lib/format";

import { ORIGENES_ASIENTO, type OrigenAsiento } from "./asientos";
import { compararAsientos } from "./numeracion";
import { etiquetaCuenta } from "./plan-de-cuentas";

/** Asientos por página (misma convención que Ventas, Compras y Tesorería: PAGE_SIZE = 50). */
export const DIARIO_POR_PAGINA = 50;
/** Tope de asientos del Excel (como MAX_FILAS_LISTA de Ventas y Compras). */
export const MAX_ASIENTOS_EXCEL = 5000;

export const CLASES_FILTRO = [
  { value: "normal", label: "Normal" },
  { value: "no-documentado", label: "No documentado" },
  { value: "todas", label: "Todas" },
] as const;
export type ClaseFiltro = (typeof CLASES_FILTRO)[number]["value"];
export const CLASE_POR_DEFECTO: ClaseFiltro = "normal";
const CLASE_GUARDADA: Record<Exclude<ClaseFiltro, "todas">, string> = { normal: "Normal", "no-documentado": "No documentado" };

export const DIARIO_MESSAGES = {
  filtro: "Revisá los filtros: hay un valor que no es válido.",
  vacio: "No hay asientos para los filtros elegidos.",
  noEncontrado: "No encontramos ese asiento.",
  anulado: "Este asiento está anulado: no forma parte del Diario y no tiene número.",
  demasiados: `El Excel tendría más de ${formatNumber(MAX_ASIENTOS_EXCEL)} asientos. Achicá el período o sumá filtros.`,
  lineasIncompletas: "No pudimos leer todas las líneas de este asiento. Probá de nuevo en unos minutos.",
} as const;

const RECORD_ID_RE = /^rec[A-Za-z0-9]{14}$/;

/** Filtros del Diario sin la Fecha (la Fecha la valida el servidor con `resolveRange`). */
export interface FiltrosDiario {
  origen: OrigenAsiento | null;
  clase: ClaseFiltro;
  cuenta: string | null;
  un: string | null;
  proyecto: string | null;
}

export interface QueryDiario {
  desde: string | null;
  hasta: string | null;
  origen: string | null;
  clase: string | null;
  cuenta: string | null;
  un: string | null;
  proyecto: string | null;
  pagina: string | null;
}

/** Los parámetros de la URL (iguales para la pantalla, la API y el Excel). */
export function queryDiario(get: (key: string) => string | null | undefined): QueryDiario {
  const v = (k: string) => {
    const x = get(k);
    return typeof x === "string" && x.trim() ? x.trim() : null;
  };
  return { desde: v("desde"), hasta: v("hasta"), origen: v("origen"), clase: v("clase"), cuenta: v("cuenta"), un: v("un"), proyecto: v("proyecto"), pagina: v("pagina") };
}

/** Valida todo menos la Fecha. Vacío = sin filtro; Clase vacía = «Normal». */
export function parseFiltrosDiario(q: QueryDiario): { ok: true; filtros: FiltrosDiario; pagina: number } | { ok: false; error: string } {
  const bad = { ok: false as const, error: DIARIO_MESSAGES.filtro };
  if (q.origen && !(ORIGENES_ASIENTO as readonly string[]).includes(q.origen)) return bad;
  const clase = (q.clase ?? CLASE_POR_DEFECTO) as ClaseFiltro;
  if (!CLASES_FILTRO.some((c) => c.value === clase)) return bad;
  for (const id of [q.cuenta, q.un, q.proyecto]) if (id && !RECORD_ID_RE.test(id)) return bad;
  const pagina = q.pagina === null ? 1 : Number(q.pagina);
  if (!/^\d+$/.test(q.pagina ?? "1") || !Number.isSafeInteger(pagina) || pagina < 1) return bad;
  return { ok: true, filtros: { origen: (q.origen as OrigenAsiento | null) ?? null, clase, cuenta: q.cuenta, un: q.un, proyecto: q.proyecto }, pagina };
}

/** ¿Hay algún filtro de línea (Cuenta, UN, Proyecto)? */
export const tieneFiltroDeLinea = (f: FiltrosDiario) => Boolean(f.cuenta || f.un || f.proyecto);

/** La cabecera de un asiento, como la lee el servidor (con su número ya calculado). */
export interface CabeceraAsiento {
  id: string;
  createdTime: string;
  fecha: string | null;
  concepto: string;
  origen: string | null;
  estado: string | null;
  clase: string | null;
  /** IDs de sus líneas (link inverso del asiento). */
  lineas: readonly string[];
  /** ID del registro de origen (Venta, Compra o Tesorería), si tiene. */
  origenId: string | null;
  numero: number | null;
  ejercicio: number | null;
}

/**
 * Los asientos del Diario: Vigentes, Fecha en [desde, hasta], Origen y Clase, y (si hay filtro de
 * línea) con alguna línea en `lineasQueCumplen`. Ordenados por Fecha, createdTime e ID.
 */
export function filtrarAsientos<T extends CabeceraAsiento>(
  asientos: readonly T[],
  rango: { desde: string; hasta: string },
  filtros: FiltrosDiario,
  lineasQueCumplen: ReadonlySet<string> | null,
): T[] {
  const clase = filtros.clase === "todas" ? null : CLASE_GUARDADA[filtros.clase];
  return asientos
    .filter((a) => a.estado === "Vigente")
    .filter((a) => typeof a.fecha === "string" && a.fecha >= rango.desde && a.fecha <= rango.hasta)
    .filter((a) => !filtros.origen || a.origen === filtros.origen)
    .filter((a) => clase === null || a.clase === clase)
    .filter((a) => lineasQueCumplen === null || a.lineas.some((id) => lineasQueCumplen.has(id)))
    .sort(compararAsientos);
}

/**
 * Las líneas que cumplen TODOS los filtros de línea elegidos: intersección de las líneas de la
 * Cuenta, la UN y el Proyecto (cada conjunto sale del link inverso de su Maestro). null = sin
 * filtro de línea.
 */
export function lineasQueCumplen(conjuntos: readonly (ReadonlySet<string> | null)[]): Set<string> | null {
  const elegidos = conjuntos.filter((c): c is ReadonlySet<string> => c !== null);
  if (elegidos.length === 0) return null;
  const [primero, ...resto] = elegidos;
  return new Set([...primero].filter((id) => resto.every((c) => c.has(id))));
}

export interface Pagina<T> {
  items: T[];
  /** Página mostrada (si se pidió una que no existe, la última). */
  pagina: number;
  paginas: number;
  /** Cantidad total del conjunto filtrado. */
  cantidad: number;
}

export function paginar<T>(items: readonly T[], pagina: number, porPagina = DIARIO_POR_PAGINA): Pagina<T> {
  const paginas = Math.max(1, Math.ceil(items.length / porPagina));
  const p = Math.min(Math.max(1, pagina), paginas);
  return { items: items.slice((p - 1) * porPagina, p * porPagina), pagina: p, paginas, cantidad: items.length };
}

// ── Líneas ──────────────────────────────────────────────────────────────────

/** Una línea leída (importes en centavos enteros: Debe/Haber en ARS, el original en su moneda). */
export interface LineaLeidaDiario {
  id: string;
  asiento: readonly string[];
  orden: number | null;
  cuenta: string | null;
  /** null = Debe/Haber faltante o no numérico (nunca se toma como 0 en silencio: se marca). */
  debe: number | null;
  haber: number | null;
  moneda: string | null;
  importeOriginal: number | null;
  tc: number | null;
  un: string | null;
  proyecto: string | null;
  cliente: string | null;
  proveedor: string | null;
}

/** Nombres de los Maestros que muestran las líneas (por ID). */
export interface RefsDiario {
  cuentas: ReadonlyMap<string, { codigo: string; nombre: string }>;
  unidades: ReadonlyMap<string, string>;
  proyectos: ReadonlyMap<string, string>;
  clientes: ReadonlyMap<string, string>;
  proveedores: ReadonlyMap<string, string>;
}

/** Una línea como la muestran la pantalla y el Excel. */
export interface LineaVista {
  id: string;
  cuenta: string;
  /** Centavos de ARS. */
  debe: number;
  haber: number;
  moneda: string;
  /** Centavos de la moneda original. */
  importeOriginal: number | null;
  tc: number | null;
  un: string;
  proyecto: string;
  /** Cliente o Proveedor de la línea. */
  tercero: string;
}

/** Un asiento como lo muestran la lista, el panel, la página de detalle y el Excel. */
export interface AsientoVista {
  id: string;
  /** «2027/1»; null si no es Vigente. */
  numero: string | null;
  /** AAAA-MM-DD */
  fecha: string | null;
  concepto: string;
  origen: string;
  /** Ruta de detalle del registro de origen, si existe (hoy ninguna: ver RUTA_DETALLE_ORIGEN). */
  origenRuta: string | null;
  clase: string;
  estado: string;
  lineas: LineaVista[];
  /** Σ Debe y Σ Haber del asiento, en centavos de ARS. */
  totalDebe: number;
  totalHaber: number;
  /** Faltan líneas o alguna tiene un importe faltante: el asiento no se puede mostrar completo. */
  incompleto: boolean;
}

export const numeroAsiento = (ejercicio: number | null, numero: number | null): string | null =>
  ejercicio !== null && numero !== null ? `${ejercicio}/${numero}` : null;

const SIN_REF = "";

/** Líneas por asiento (solo las que de verdad apuntan a ese asiento), en orden de «Orden». */
export function agruparLineas(lineas: readonly LineaLeidaDiario[]): Map<string, LineaLeidaDiario[]> {
  const out = new Map<string, LineaLeidaDiario[]>();
  for (const l of lineas) {
    for (const a of l.asiento) {
      if (!out.has(a)) out.set(a, []);
      out.get(a)!.push(l);
    }
  }
  for (const ls of out.values()) ls.sort((x, y) => (x.orden ?? Number.MAX_SAFE_INTEGER) - (y.orden ?? Number.MAX_SAFE_INTEGER) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return out;
}

/** Σ Debe y Σ Haber en centavos enteros (un importe faltante no suma). */
export function totalesLineas(lineas: readonly { debe: number | null; haber: number | null }[]): { debe: number; haber: number } {
  return { debe: lineas.reduce((s, l) => s + (l.debe ?? 0), 0), haber: lineas.reduce((s, l) => s + (l.haber ?? 0), 0) };
}

/** Cabecera + sus líneas → la vista del asiento. */
export function armarAsiento(a: CabeceraAsiento, lineas: readonly LineaLeidaDiario[], refs: RefsDiario): AsientoVista {
  const propias = lineas.filter((l) => l.asiento.includes(a.id));
  const vistas: LineaVista[] = propias.map((l) => {
    const cuenta = l.cuenta ? refs.cuentas.get(l.cuenta) : undefined;
    return {
      id: l.id,
      cuenta: cuenta ? etiquetaCuenta(cuenta.codigo, cuenta.nombre) : SIN_REF,
      debe: l.debe ?? 0,
      haber: l.haber ?? 0,
      moneda: l.moneda ?? SIN_REF,
      importeOriginal: l.importeOriginal,
      tc: l.tc,
      un: (l.un && refs.unidades.get(l.un)) || SIN_REF,
      proyecto: (l.proyecto && refs.proyectos.get(l.proyecto)) || SIN_REF,
      tercero: (l.cliente && refs.clientes.get(l.cliente)) || (l.proveedor && refs.proveedores.get(l.proveedor)) || SIN_REF,
    };
  });
  const t = totalesLineas(propias);
  const leidas = new Set(propias.map((l) => l.id));
  return {
    id: a.id,
    numero: a.estado === "Vigente" ? numeroAsiento(a.ejercicio, a.numero) : null,
    fecha: a.fecha,
    concepto: a.concepto,
    origen: a.origen ?? SIN_REF,
    origenRuta: rutaOrigen(a.origen, a.origenId),
    clase: a.clase ?? SIN_REF,
    estado: a.estado ?? SIN_REF,
    lineas: vistas,
    totalDebe: t.debe,
    totalHaber: t.haber,
    incompleto: a.lineas.some((id) => !leidas.has(id)) || propias.some((l) => l.debe === null || l.haber === null),
  };
}

// ── Modelo de filas (pantalla y Excel) ──────────────────────────────────────

/** money: centavos · rate: número con hasta 4 decimales · text. */
export type TipoColumnaDiario = "text" | "money" | "rate";

export const COLUMNAS_DIARIO = [
  { key: "numero", label: "Número", tipo: "text" },
  { key: "fecha", label: "Fecha", tipo: "text" },
  { key: "concepto", label: "Concepto", tipo: "text" },
  { key: "origen", label: "Origen", tipo: "text" },
  { key: "clase", label: "Clase", tipo: "text" },
  { key: "cuenta", label: "Cuenta", tipo: "text" },
  { key: "debe", label: "Debe", tipo: "money" },
  { key: "haber", label: "Haber", tipo: "money" },
  { key: "moneda", label: "Moneda", tipo: "text" },
  { key: "importeOriginal", label: "Importe original", tipo: "money" },
  { key: "tc", label: "TC", tipo: "rate" },
  { key: "un", label: "UN", tipo: "text" },
  { key: "proyecto", label: "Proyecto", tipo: "text" },
  { key: "tercero", label: "Cliente o proveedor", tipo: "text" },
] as const satisfies readonly { key: string; label: string; tipo: TipoColumnaDiario }[];

export type CeldaDiario = string | number | null;
export interface FilaDiario {
  asiento: string;
  /** «linea»: una línea del asiento; «total»: el total del asiento (Debe y Haber). */
  tipo: "linea" | "total";
  celdas: CeldaDiario[];
}

/**
 * Las filas del Diario: por cada asiento, una fila por línea (con los datos del asiento repetidos,
 * así el Excel se puede filtrar) y una fila «Total» con Σ Debe y Σ Haber. Es EL modelo de la pantalla
 * y del Excel: los dos salen de acá.
 */
export function filasDiario(asientos: readonly AsientoVista[]): FilaDiario[] {
  type Clave = (typeof COLUMNAS_DIARIO)[number]["key"];
  const celdas = (v: Partial<Record<Clave, CeldaDiario>>): CeldaDiario[] => COLUMNAS_DIARIO.map((c) => v[c.key] ?? (c.tipo === "text" ? "" : null));
  const filas: FilaDiario[] = [];
  for (const a of asientos) {
    const cabecera = { numero: a.numero ?? "", fecha: isoToDisplayDate(a.fecha), concepto: a.concepto, origen: a.origen, clase: a.clase };
    for (const l of a.lineas) {
      filas.push({
        asiento: a.id,
        tipo: "linea",
        celdas: celdas({ ...cabecera, cuenta: l.cuenta, debe: l.debe, haber: l.haber, moneda: l.moneda, importeOriginal: l.importeOriginal, tc: l.tc, un: l.un, proyecto: l.proyecto, tercero: l.tercero }),
      });
    }
    filas.push({ asiento: a.id, tipo: "total", celdas: celdas({ numero: a.numero ?? "", fecha: isoToDisplayDate(a.fecha), cuenta: `Total ${a.numero ?? ""}`.trim(), debe: a.totalDebe, haber: a.totalHaber }) });
  }
  return filas;
}

/** Valor de una celda en pantalla (es-AR). */
export function mostrarCelda(tipo: TipoColumnaDiario, v: CeldaDiario): string {
  if (v === null || v === "") return "";
  if (typeof v === "string") return v;
  if (tipo === "money") return formatNumber(v / 100, { decimals: 2 });
  if (tipo === "rate") return formatNumber(v, { maxDecimals: 4 });
  return String(v);
}

/** «Diario_20261101_20261130.xlsx». */
export const nombreArchivoDiario = (desde: string, hasta: string) => `Diario_${desde.replace(/-/g, "")}_${hasta.replace(/-/g, "")}.xlsx`;

/**
 * Ruta de detalle del registro de origen, por Origen. Hoy ninguna: Ventas, Compras y Tesorería solo
 * tienen listas (sin ruta de detalle por registro) y Migración, Apertura y Cierre no tienen registro de
 * origen. Por eso el origen se muestra como texto. Cuando exista una ruta, se suma acá.
 */
export const RUTA_DETALLE_ORIGEN: Record<OrigenAsiento, ((id: string) => string) | null> = {
  Venta: null,
  Compra: null,
  Tesorería: null,
  Migración: null,
  Apertura: null,
  Cierre: null,
};

export function rutaOrigen(origen: string | null, origenId: string | null): string | null {
  if (!origen || !origenId || !Object.hasOwn(RUTA_DETALLE_ORIGEN, origen)) return null;
  const ruta = RUTA_DETALLE_ORIGEN[origen as OrigenAsiento];
  return ruta ? ruta(origenId) : null;
}
