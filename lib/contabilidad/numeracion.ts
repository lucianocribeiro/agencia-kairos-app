/**
 * Ejercicio y numeración de asientos (CC-F6-02b). Client-safe y puro. El número NO se guarda:
 * se calcula cada vez que se lee.
 *
 * - El ejercicio cierra el día del Parámetro «Fecha de cierre del ejercicio» (MM-DD, hoy 06-30) y
 *   empieza el día siguiente. Se identifica por el año en que cierra (cierre 06-30: 01/07/2026 a
 *   30/06/2027 es el ejercicio 2027).
 * - Solo los asientos Vigentes llevan número: correlativo dentro de cada ejercicio, desde 1.
 * - Orden: Fecha, después el createdTime del registro y, como desempate final determinístico, el
 *   ID del registro (createdTime tiene precisión de segundos).
 */

/** Concepto del Parámetro con el cierre del ejercicio (lo crea `npm run setup:asientos`). */
export const PARAM_CIERRE_EJERCICIO = "Fecha de cierre del ejercicio";

export interface CierreEjercicio {
  mes: number;
  dia: number;
}

export const NUMERACION_MESSAGES = {
  cierreInvalido: (valor: string) =>
    `El Parámetro «Fecha de cierre del ejercicio» tiene que ser MM-DD (por ejemplo 06-30) y es «${valor}». Corregilo en Maestros › Parámetros.`,
  cierre29Febrero:
    "El Parámetro «Fecha de cierre del ejercicio» no puede ser 02-29: el 29 de febrero no existe todos los años. Usá 02-28 u otra fecha.",
  fechaInvalida: (id: string) => `El asiento ${id} no tiene una fecha válida.`,
} as const;

const DIAS_POR_MES = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * "06-30" → { mes: 6, dia: 30 }. Inválido (formato, mes o día) → error, nunca un valor por defecto.
 * 02-29 se rechaza con su propio mensaje: el 29 de febrero no existe todos los años.
 */
export function parseCierreEjercicio(valor: unknown): { ok: true; data: CierreEjercicio } | { ok: false; error: string } {
  const texto = typeof valor === "string" ? valor.trim() : "";
  const m = /^(\d{2})-(\d{2})$/.exec(texto);
  const mes = m ? Number(m[1]) : 0;
  const dia = m ? Number(m[2]) : 0;
  if (mes === 2 && dia === 29) return { ok: false, error: NUMERACION_MESSAGES.cierre29Febrero };
  if (!m || mes < 1 || mes > 12 || dia < 1 || dia > DIAS_POR_MES[mes - 1]) return { ok: false, error: NUMERACION_MESSAGES.cierreInvalido(String(valor ?? "")) };
  return { ok: true, data: { mes, dia } };
}

const FECHA_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Fecha AAAA-MM-DD real (no 2026-02-30). */
export function esFechaIso(fecha: unknown): fecha is string {
  if (typeof fecha !== "string") return false;
  const m = FECHA_RE.exec(fecha);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** Año en que cierra el ejercicio de `fecha` (AAAA-MM-DD). */
export function ejercicioDe(fecha: string, cierre: CierreEjercicio): number {
  const [anio, mes, dia] = fecha.split("-").map(Number);
  const despuesDelCierre = mes > cierre.mes || (mes === cierre.mes && dia > cierre.dia);
  return despuesDelCierre ? anio + 1 : anio;
}

/**
 * Primer día (AAAA-MM-DD) del ejercicio de `fecha` (CC-F6-03a): el día siguiente al cierre del
 * ejercicio anterior. Con cierre 06-30: 2026-07-01 para toda fecha del ejercicio 2027.
 */
export function inicioEjercicio(fecha: string, cierre: CierreEjercicio): string {
  const anterior = ejercicioDe(fecha, cierre) - 1;
  const d = new Date(Date.UTC(anterior, cierre.mes - 1, cierre.dia + 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export interface AsientoParaNumerar {
  id: string;
  fecha: string | null;
  /** createdTime del registro de Airtable (ISO). */
  createdTime: string;
  estado: string | null;
}

export interface NumeroAsiento {
  ejercicio: number;
  numero: number;
}

/**
 * Número de cada asiento Vigente (por ID). Los no Vigentes no están en el resultado. Un
 * Parámetro inválido o un Vigente sin fecha válida → error (no se numera nada).
 */
export function numerarAsientos(
  asientos: readonly AsientoParaNumerar[],
  cierreDelEjercicio: unknown,
): { ok: true; data: Map<string, NumeroAsiento> } | { ok: false; error: string } {
  const cierre = parseCierreEjercicio(cierreDelEjercicio);
  if (!cierre.ok) return cierre;
  const vigentes = asientos.filter((a) => a.estado === "Vigente");
  const sinFecha = vigentes.find((a) => !esFechaIso(a.fecha));
  if (sinFecha) return { ok: false, error: NUMERACION_MESSAGES.fechaInvalida(sinFecha.id) };
  const ordenados = [...vigentes].sort(compararAsientos);
  const out = new Map<string, NumeroAsiento>();
  const ultimo = new Map<number, number>();
  for (const a of ordenados) {
    const ejercicio = ejercicioDe(a.fecha!, cierre.data);
    const numero = (ultimo.get(ejercicio) ?? 0) + 1;
    ultimo.set(ejercicio, numero);
    out.set(a.id, { ejercicio, numero });
  }
  return { ok: true, data: out };
}

/** Fecha, createdTime (como instante) e ID. */
export function compararAsientos(a: AsientoParaNumerar, b: AsientoParaNumerar): number {
  if (a.fecha !== b.fecha) return (a.fecha ?? "") < (b.fecha ?? "") ? -1 : 1;
  const ta = Date.parse(a.createdTime);
  const tb = Date.parse(b.createdTime);
  if (ta !== tb && !Number.isNaN(ta) && !Number.isNaN(tb)) return ta - tb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
