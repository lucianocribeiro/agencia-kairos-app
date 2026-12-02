/**
 * Mayores (CC-F6-03b). Client-safe y puro: filtros, saldo anterior, saldo acumulado, totales,
 * páginas y el modelo de filas que comparten la pantalla y el Excel. Solo lectura.
 *
 * - Una cuenta imputable, o un título: el Mayor de un título junta los movimientos de todas sus cuentas
 *   imputables (con una columna «Cuenta»).
 * - Saldo con la naturaleza de la cuenta elegida (`naturalezaDe`). Primera fila «Saldo anterior al
 *   período»: patrimoniales, todo lo anterior a «desde»; de resultado, solo desde el inicio del ejercicio
 *   de «desde». Por eso, para una cuenta de resultado (o un título con alguna), el período tiene que estar
 *   dentro de un mismo ejercicio: si no, el saldo debería volver a 0 en medio del período.
 * - Filtros de línea: UN, Proyecto, Cliente y Proveedor (la misma línea). Clase como en el Diario: filtra
 *   asientos (Normal por defecto, sin el rubro 6).
 * - Cuentas con Moneda USD: además, el saldo acumulado en USD (importe original de sus líneas en USD).
 */
import { formatNumber } from "@/lib/format";

import { CLASE_POR_DEFECTO, CLASES_FILTRO, type ClaseFiltro, type CeldaDiario } from "./diario";
import { ejercicioDe, inicioEjercicio, type CierreEjercicio } from "./numeracion";
import { compararCodigos, etiquetaCuenta, padreDe } from "./plan-de-cuentas";
import {
  esCuentaUsd,
  esDeResultado,
  esTituloMixto,
  esUsdSinOriginal,
  fila,
  naturalezaDe,
  saldoNatural,
  usdConNaturaleza,
  usdDeLinea,
  type ColumnaReporte,
  type CuentaSaldos,
  type FilaReporte,
  type Periodo,
} from "./saldos";

/** Movimientos por página (como el Diario y las listas: 50). */
export const MAYOR_POR_PAGINA = 50;
/** Tope de movimientos del período en el Excel (como el Diario). */
export const MAX_MOVIMIENTOS_EXCEL = 5000;

export const MAYORES_MESSAGES = {
  filtro: "Revisá los filtros: hay un valor que no es válido.",
  sinCuenta: "Elegí una cuenta para ver su Mayor.",
  cuentaNoExiste: "La cuenta elegida no existe en el Plan de cuentas.",
  noImputable: "La cuenta elegida no es imputable ni es un título con cuentas debajo: no tiene Mayor.",
  tituloMixto: (codigo: string, hijos: readonly string[]) =>
    `El título ${codigo} mezcla subgrupos con distinta naturaleza. Elegí ${hijos.length > 0 ? `${hijos.join(", ")} o una cuenta` : "una cuenta"}.`,
  unEjercicio: (desde: string, hasta: string) =>
    `Es una cuenta de resultado: su saldo vuelve a 0 en cada ejercicio. Elegí un período dentro de un mismo ejercicio (por ejemplo del ${desde} al ${hasta}).`,
  vacio: "No hay movimientos en el período para los filtros elegidos.",
  demasiados: `El Excel tendría más de ${formatNumber(MAX_MOVIMIENTOS_EXCEL)} movimientos. Achicá el período o sumá filtros.`,
  rubro6Normal: "Es una cuenta No documentada (rubro 6): con Clase «Normal» no muestra movimientos. Elegí «No documentado» o «Todas».",
  saldoAnterior: "Saldo anterior al período",
  transporte: "Saldo de la página anterior",
  totales: "Totales del período y saldo final",
} as const;

const RECORD_ID_RE = /^rec[A-Za-z0-9]{14}$/;

export interface FiltrosMayor {
  cuenta: string | null;
  clase: ClaseFiltro;
  un: string | null;
  proyecto: string | null;
  cliente: string | null;
  proveedor: string | null;
}

export interface QueryMayor {
  cuenta: string | null;
  desde: string | null;
  hasta: string | null;
  clase: string | null;
  un: string | null;
  proyecto: string | null;
  cliente: string | null;
  proveedor: string | null;
  pagina: string | null;
}

/** Los parámetros de la URL (iguales para la pantalla, la API y el Excel). */
export function queryMayor(get: (key: string) => string | null | undefined): QueryMayor {
  const v = (k: string) => {
    const x = get(k);
    return typeof x === "string" && x.trim() ? x.trim() : null;
  };
  return { cuenta: v("cuenta"), desde: v("desde"), hasta: v("hasta"), clase: v("clase"), un: v("un"), proyecto: v("proyecto"), cliente: v("cliente"), proveedor: v("proveedor"), pagina: v("pagina") };
}

/** Valida todo menos la Fecha y la existencia de la cuenta (eso lo hace el servidor). */
export function parseFiltrosMayor(q: QueryMayor): { ok: true; filtros: FiltrosMayor; pagina: number } | { ok: false; error: string } {
  const bad = { ok: false as const, error: MAYORES_MESSAGES.filtro };
  const clase = (q.clase ?? CLASE_POR_DEFECTO) as ClaseFiltro;
  if (!CLASES_FILTRO.some((c) => c.value === clase)) return bad;
  for (const id of [q.cuenta, q.un, q.proyecto, q.cliente, q.proveedor]) if (id && !RECORD_ID_RE.test(id)) return bad;
  const pagina = q.pagina === null ? 1 : Number(q.pagina);
  if (!/^\d+$/.test(q.pagina ?? "1") || !Number.isSafeInteger(pagina) || pagina < 1) return bad;
  return { ok: true, filtros: { cuenta: q.cuenta, clase, un: q.un, proyecto: q.proyecto, cliente: q.cliente, proveedor: q.proveedor }, pagina };
}

/** ¿El asiento entra por su Clase? (igual que el Diario: compara exacto con el Clase guardado). */
export function claseCumple(clase: string | null, filtro: ClaseFiltro): boolean {
  if (filtro === "todas") return true;
  return clase === (filtro === "normal" ? "Normal" : "No documentado");
}

/** Una línea del Mayor, ya con los datos de su asiento y los nombres. Centavos enteros. */
export interface LineaMayor {
  lineaId: string;
  asientoId: string;
  /** Orden del asiento: Fecha, createdTime e ID (el mismo de la numeración). */
  fecha: string;
  createdTime: string;
  ordenLinea: number | null;
  numero: string | null;
  concepto: string;
  origen: string;
  origenRuta: string | null;
  /** ID de la cuenta de la línea. */
  cuentaId: string;
  tercero: string;
  un: string;
  proyecto: string;
  moneda: string | null;
  original: number | null;
  tc: number | null;
  debe: number;
  haber: number;
}

/** Las cuentas imputables debajo de un título (por prefijo de código). */
export const imputablesDe = (raiz: Pick<CuentaSaldos, "codigo">, cuentas: readonly CuentaSaldos[]) => cuentas.filter((c) => c.imputable && c.codigo.startsWith(`${raiz.codigo}.`));

/** ¿Se puede pedir el Mayor de esta cuenta? Imputable, o título con imputables debajo que no sea mixto (`esTituloMixto`). */
export const tieneMayor = (c: CuentaSaldos, cuentas: readonly CuentaSaldos[]) => {
  if (c.imputable) return true;
  const sub = imputablesDe(c, cuentas);
  return sub.length > 0 && !esTituloMixto(c, sub);
};

/**
 * Validación de la cuenta elegida: existe, es imputable o es un título con cuentas debajo. Un título
 * mixto (hijas con distinta naturaleza o regla de acumulación, hoy el «6») no tiene Mayor: el mensaje
 * nombra sus subgrupos directos.
 */
export function validarCuentaMayor(cuentaId: string, cuentas: readonly CuentaSaldos[]): { ok: true; raiz: CuentaSaldos; subarbol: CuentaSaldos[] } | { ok: false; error: string } {
  const raiz = cuentas.find((c) => c.id === cuentaId);
  if (!raiz) return { ok: false, error: MAYORES_MESSAGES.cuentaNoExiste };
  if (raiz.imputable) return { ok: true, raiz, subarbol: [raiz] };
  const subarbol = imputablesDe(raiz, cuentas);
  if (subarbol.length === 0) return { ok: false, error: MAYORES_MESSAGES.noImputable };
  if (esTituloMixto(raiz, subarbol)) {
    const codigos = new Set(cuentas.map((c) => c.codigo));
    const hijos = cuentas.filter((c) => padreDe(c.codigo, codigos) === raiz.codigo).map((c) => c.codigo).sort(compararCodigos);
    return { ok: false, error: MAYORES_MESSAGES.tituloMixto(raiz.codigo, hijos) };
  }
  return { ok: true, raiz, subarbol };
}

/** ¿El período de este Mayor tiene que estar dentro de un ejercicio? (hay alguna cuenta de resultado) */
export function exigeUnEjercicio(subarbol: readonly CuentaSaldos[], periodo: Periodo, cierre: CierreEjercicio): string | null {
  if (!subarbol.some((c) => esDeResultado(c.codigo))) return null;
  if (ejercicioDe(periodo.desde, cierre) === ejercicioDe(periodo.hasta, cierre)) return null;
  const inicio = inicioEjercicio(periodo.hasta, cierre);
  return MAYORES_MESSAGES.unEjercicio(inicio.split("-").reverse().join("/"), periodo.hasta.split("-").reverse().join("/"));
}

/** ¿Esta línea suma al saldo anterior? Patrimoniales: todo lo anterior; de resultado: desde el inicio del ejercicio de «desde». */
export function cuentaEnAnterior(codigo: string, fecha: string, periodo: Periodo, cierre: CierreEjercicio): boolean {
  if (fecha >= periodo.desde) return false;
  return !esDeResultado(codigo) || fecha >= inicioEjercicio(periodo.desde, cierre);
}

export function columnasMayor(titulo: boolean, usd: boolean): ColumnaReporte[] {
  return [
    { key: "fecha", label: "Fecha", tipo: "text" },
    { key: "numero", label: "N° de asiento", tipo: "text" },
    ...(titulo ? [{ key: "cuenta", label: "Cuenta", tipo: "text" } as const] : []),
    { key: "concepto", label: "Concepto", tipo: "text" },
    { key: "origen", label: "Origen", tipo: "text" },
    { key: "tercero", label: "Cliente o proveedor", tipo: "text" },
    { key: "un", label: "UN", tipo: "text" },
    { key: "proyecto", label: "Proyecto", tipo: "text" },
    { key: "moneda", label: "Moneda", tipo: "text" },
    { key: "importeOriginal", label: "Importe original", tipo: "money" },
    { key: "tc", label: "TC", tipo: "rate" },
    { key: "debe", label: "Debe", tipo: "money" },
    { key: "haber", label: "Haber", tipo: "money" },
    { key: "saldo", label: "Saldo acumulado", tipo: "money" },
    ...(usd ? [{ key: "saldoUsd", label: "Saldo USD acumulado", tipo: "money" } as const] : []),
  ];
}

export interface Mayor {
  columnas: ColumnaReporte[];
  saldoAnterior: FilaReporte;
  /** Todos los movimientos del período, en orden, con el saldo acumulado. */
  movimientos: FilaReporte[];
  total: FilaReporte;
  resumen: { saldoAnterior: number; debe: number; haber: number; saldoFinal: number; usdAnterior: number | null; usdFinal: number | null };
  /** Líneas en USD sin importe original que sumaron (por ID de cuenta): en ARS sí, en USD no. */
  usdSinOriginal: Map<string, number>;
}

/**
 * El Mayor de `raiz` (sus `subarbol` de imputables) en el período, con las líneas ya filtradas por
 * UN, Proyecto, Cliente, Proveedor y Clase. Las líneas posteriores a «hasta» no cuentan.
 */
export function armarMayor(raiz: CuentaSaldos, subarbol: readonly CuentaSaldos[], lineas: readonly LineaMayor[], periodo: Periodo, cierre: CierreEjercicio): Mayor {
  const titulo = !raiz.imputable;
  const usd = !titulo && esCuentaUsd(raiz);
  const naturaleza = naturalezaDe(raiz.codigo);
  const porId = new Map(subarbol.map((c) => [c.id, c]));
  const columnas = columnasMayor(titulo, usd);
  const celdas = (v: Partial<Record<string, CeldaDiario>>): CeldaDiario[] => columnas.map((c) => v[c.key] ?? (c.tipo === "text" ? "" : null));

  let anterior = 0;
  let usdAnterior = 0;
  const usdSinOriginal = new Map<string, number>();
  const contarUsd = (l: LineaMayor) => {
    if (esUsdSinOriginal(l)) usdSinOriginal.set(l.cuentaId, (usdSinOriginal.get(l.cuentaId) ?? 0) + 1);
  };
  const delPeriodo: LineaMayor[] = [];
  for (const l of lineas) {
    const cuenta = porId.get(l.cuentaId);
    if (!cuenta || l.fecha > periodo.hasta) continue;
    if (l.fecha >= periodo.desde) {
      delPeriodo.push(l);
      contarUsd(l);
    } else if (cuentaEnAnterior(cuenta.codigo, l.fecha, periodo, cierre)) {
      anterior += saldoNatural(l.debe, l.haber, naturaleza);
      usdAnterior += usdConNaturaleza(usdDeLinea(l), raiz.codigo);
      contarUsd(l);
    }
  }
  delPeriodo.sort(
    (a, b) =>
      (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0) ||
      Date.parse(a.createdTime) - Date.parse(b.createdTime) ||
      (a.asientoId < b.asientoId ? -1 : a.asientoId > b.asientoId ? 1 : 0) ||
      (a.ordenLinea ?? Number.MAX_SAFE_INTEGER) - (b.ordenLinea ?? Number.MAX_SAFE_INTEGER) ||
      (a.lineaId < b.lineaId ? -1 : 1),
  );

  let saldo = anterior;
  let saldoUsd = usdAnterior;
  let debe = 0;
  let haber = 0;
  const movimientos = delPeriodo.map((l): FilaReporte => {
    saldo += saldoNatural(l.debe, l.haber, naturaleza);
    saldoUsd += usdConNaturaleza(usdDeLinea(l), raiz.codigo);
    debe += l.debe;
    haber += l.haber;
    const cuenta = porId.get(l.cuentaId)!;
    return fila(
      "cuenta",
      celdas({
        fecha: l.fecha.split("-").reverse().join("/"),
        numero: l.numero ?? "",
        cuenta: etiquetaCuenta(cuenta.codigo, cuenta.nombre),
        concepto: l.concepto,
        origen: l.origen,
        tercero: l.tercero,
        un: l.un,
        proyecto: l.proyecto,
        moneda: l.moneda ?? "",
        importeOriginal: l.original,
        tc: l.tc,
        debe: l.debe,
        haber: l.haber,
        saldo,
        saldoUsd: usd ? saldoUsd : null,
      }),
      { asientoId: l.asientoId, origenRuta: l.origenRuta, cuentaId: l.cuentaId, codigo: cuenta.codigo },
    );
  });
  return {
    columnas,
    saldoAnterior: fila("calculada", celdas({ concepto: MAYORES_MESSAGES.saldoAnterior, saldo: anterior, saldoUsd: usd ? usdAnterior : null })),
    movimientos,
    total: fila("total", celdas({ concepto: MAYORES_MESSAGES.totales, debe, haber, saldo, saldoUsd: usd ? saldoUsd : null })),
    resumen: { saldoAnterior: anterior, debe, haber, saldoFinal: saldo, usdAnterior: usd ? usdAnterior : null, usdFinal: usd ? saldoUsd : null },
    usdSinOriginal,
  };
}

export interface PaginaMayor {
  /** Página 1: el saldo anterior al período. Siguientes: el saldo que viene de la página anterior. */
  primera: FilaReporte;
  movimientos: FilaReporte[];
  total: FilaReporte;
  pagina: number;
  paginas: number;
  /** Movimientos del período (todas las páginas). */
  cantidad: number;
}

/** Una página de 50 movimientos (si se pide una que no existe, la última). */
export function paginarMayor(m: Mayor, pagina: number, porPagina = MAYOR_POR_PAGINA): PaginaMayor {
  const paginas = Math.max(1, Math.ceil(m.movimientos.length / porPagina));
  const p = Math.min(Math.max(1, pagina), paginas);
  const movimientos = m.movimientos.slice((p - 1) * porPagina, p * porPagina);
  let primera = m.saldoAnterior;
  if (p > 1) {
    const previo = m.movimientos[(p - 1) * porPagina - 1];
    const iConcepto = m.columnas.findIndex((c) => c.key === "concepto");
    const keep = new Set(["saldo", "saldoUsd"]);
    primera = { ...m.saldoAnterior, celdas: m.columnas.map((c, i) => (keep.has(c.key) ? previo.celdas[i] : i === iConcepto ? MAYORES_MESSAGES.transporte : c.tipo === "text" ? "" : null)) };
  }
  return { primera, movimientos, total: m.total, pagina: p, paginas, cantidad: m.movimientos.length };
}

/** Todas las filas (Excel): saldo anterior, todos los movimientos y los totales. */
export const filasMayor = (m: Mayor): FilaReporte[] => [m.saldoAnterior, ...m.movimientos, m.total];

/** «Mayor_1.1.1.01_20260701_20261130.xlsx». */
export const nombreArchivoMayor = (codigo: string, p: Periodo) => `Mayor_${codigo}_${p.desde.replace(/-/g, "")}_${p.hasta.replace(/-/g, "")}.xlsx`;

