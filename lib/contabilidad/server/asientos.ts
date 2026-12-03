import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

import { getAirtableClient, type AirtableRecord, type Fields } from "@/lib/airtable/client";
import { and, field, formula, or, recordIdIs } from "@/lib/airtable/formula";
import { pedidoNoAplicado } from "@/lib/airtable/errors";
import { invalidFieldIds } from "@/lib/airtable/payload";
import { TABLES } from "@/lib/airtable/schema";
import { WRITE_MESSAGES } from "@/lib/abm/server/compensation";
import { addDays } from "@/lib/horas/dates";
import { toCents } from "@/lib/ventas-compras/money";

import {
  claseDeLineas,
  validarAsiento,
  validarCuentas,
  validarVinculosAsiento,
  type CuentaContable,
  type Linea,
  type Origen,
  type ReglaAsiento,
  type VinculosAsiento,
} from "../asientos";
import { elegirVigenteSano, esVigenteSano, type Candidato, type LineaEstado } from "../integridad";
import { esFechaIso, inicioEjercicio, numerarAsientos, PARAM_CIERRE_EJERCICIO, parseCierreEjercicio, type CierreEjercicio } from "../numeracion";
import { verificarMesAbierto } from "./cierre";

/**
 * Escritura de asientos (CC-F6-02b, CC-F6-02b-FIX).
 *
 * Invariante: un registro de origen (Venta, Compra o movimiento de Tesorería) tiene a lo sumo UN
 * asiento Vigente. Airtable no tiene transacciones ni locks, y NO se asume que un PATCH de varios
 * registros se aplique entero o nada (no está documentado). Por eso:
 *
 * - Las tres escrituras se serializan por origen dentro del proceso (`porOrigen`). Eso cubre solo los
 *   pedidos que atiende la misma instancia; dos instancias en el mismo instante todavía pueden
 *   intercalarse.
 * - Después de cada escritura que cambia qué asiento es Vigente se RELEE el origen y se actúa según lo
 *   que de verdad quedó (no según lo que se mandó). Si hay más de un Vigente se converge con «gana el
 *   más nuevo SANO» (`reconciliarOrigen`, regla pura `elegirVigenteSano`; si ninguno es sano no se anula nada).
 * - Nunca se restaura a ciegas: antes de volver a Vigente un asiento anterior se relee el origen, y si
 *   hay otro Vigente (que no sea el que se deshace) no se restaura → 409.
 *
 * Cómo se arma un asiento (CC-F6-02b-FIX2: todo se verifica ANTES de activar):
 * 1. se crea el asiento como «Anulado» y SIN el link al origen (un borrador: no cuenta en los libros);
 * 2. se crean las líneas en lotes de 10, a no más de 4 pedidos por segundo;
 * 3. se verifica el BORRADOR: sigue Anulado y sin vincular, y CADA línea es igual a lo que se mandó
 *    (Cuenta, Debe, Haber, Moneda original, Importe en moneda original, TC, Orden, UN, Proyecto,
 *    Cliente y Proveedor) y balancea. Si no → se descarta el borrador (el origen queda como estaba);
 * 4. se releen las cuentas usadas y se vuelven a correr sus reglas (3 a 6): si cambiaron → 409;
 * 5. se lo pasa a Vigente y se lo vincula (al regenerar, en el mismo pedido el anterior pasa a Anulado
 *    y se desvincula; cualquier combinación aplicada se resuelve releyendo);
 * 6. después de activar se relee SOLO el asiento (Vigente, vinculado solo con su origen, cantidad de
 *    líneas) y el origen converge; una última relectura del origen confirma antes de responder OK.
 *
 * Una línea distinta de la enviada termina siempre en «descartar el borrador», nunca en «anular un
 * Vigente». Si después de activar hay que anular un Vigente (mal vinculado, sin poder confirmarlo), se
 * intenta 3 veces; si no se confirma → 500 con los IDs del asiento y del origen (nunca OK) y lo
 * detecta --verify.
 *
 * Riesgo residual ACEPTADO: una cuenta puede cambiar (pasar a Inactiva, cambiar Moneda o Imputable)
 * entre la relectura del paso 4 y el pedido de activación. No se puede cerrar sin un lock compartido
 * con las escrituras del Plan de cuentas, y desactivar una cuenta con líneas está permitido a
 * propósito. Ver AGENTS.md («Motor contable»).
 *
 * Contrato ante fallas (fail-closed): se deshace lo que se SABE que se creó (también las líneas que un
 * create aplicó aunque respondió con error: se releen desde el borrador); si el borrador no se puede
 * releer, no se borra nada (borrador huérfano); todo borrado de un asiento pasa por
 * `borrarAsientosConfirmados` (relee por ID y exige exactamente Anulado y sin links); lo que no
 * se puede deshacer se loguea solo por ID de registro y queda detectable con
 * `npm run setup:asientos -- --verify`. No se promete un rollback total.
 *
 * Todo pasa antes por verificarMesAbierto (server/cierre.ts).
 */

const A = TABLES.asientos;
const L = TABLES.lineasAsiento;
const P = TABLES.planDeCuentas;
const PARAM = TABLES.parametros;

export const MIN_INTERVALO_LINEAS_MS = 250;
const IDS_POR_LECTURA = 50;
const LOTE = 10;

export type TablaOrigen = "ventas" | "compras" | "tesoreria";
export interface OrigenRef {
  tabla: TablaOrigen;
  id: string;
}

/** Por tabla de origen: el link en Asientos y el inverso en la tabla de origen. */
const LINK: Record<TablaOrigen, { enAsiento: string; inverso: string; clave: keyof VinculosAsiento }> = {
  ventas: { enAsiento: A.fields.venta, inverso: TABLES.ventas.fields.asientos, clave: "venta" },
  compras: { enAsiento: A.fields.compra, inverso: TABLES.compras.fields.asientos, clave: "compra" },
  tesoreria: { enAsiento: A.fields.tesoreria, inverso: TABLES.tesoreria.fields.asientos, clave: "tesoreria" },
};
const LINKS_ASIENTO = [A.fields.venta, A.fields.compra, A.fields.tesoreria];
const SIN_VINCULOS: Fields = { [A.fields.venta]: [], [A.fields.compra]: [], [A.fields.tesoreria]: [] };
/** El Origen que corresponde a cada tabla de origen. */
const ORIGEN_DE_TABLA: Record<TablaOrigen, string> = { ventas: "Venta", compras: "Compra", tesoreria: "Tesorería" };
/** Lo que se escribe al volver un asiento a Vigente: los TRES links explícitos (solo el de `ref`). */
const restaurarComoVigente = (ref: OrigenRef): Fields => ({ [A.fields.estado]: "Vigente", ...SIN_VINCULOS, [LINK[ref.tabla].enAsiento]: [ref.id] });

export interface AsientoInput {
  /** AAAA-MM-DD */
  fecha: string;
  concepto: string;
  origen: Origen;
  vinculos: VinculosAsiento;
  lineas: Linea[];
}

export interface Actor {
  email: string;
}

export interface Deps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type CodigoError =
  | "noVinculado"
  | "validacion"
  | "vinculos"
  | "mesCerrado"
  | "sinOrigen"
  | "yaTieneAsiento"
  | "sinAsiento"
  | "cuentaModificada"
  | "concurrente"
  | "revertido"
  | "noVerificado"
  | "incompleto";

export type FalloAsiento = {
  ok: false;
  status: 400 | 404 | 409 | 500 | 503;
  codigo: CodigoError;
  error: string;
  regla?: ReglaAsiento;
  linea?: number;
  /** CC-F6-06c1: pudo quedar un asiento Anulado y sin vincular (alta sin respuesta o descarte sin confirmar). */
  posibleBorrador?: true;
};
export type ResultadoAsiento<T> = { ok: true; data: T } | FalloAsiento;

export const ASIENTO_SERVER_MESSAGES = {
  fecha: "La fecha del asiento no es válida.",
  concepto: "El asiento necesita un concepto.",
  sinOrigen: "No encontramos el registro de origen. Puede que lo hayan borrado.",
  yaTieneAsiento: "Este registro ya tiene un asiento vigente. Para cambiarlo hay que regenerarlo.",
  sinAsiento: "Este registro no tiene un asiento vigente para regenerar.",
  origenDistinto: "El asiento nuevo tiene que estar vinculado con el mismo registro de origen.",
  concurrente: "Otra operación cambió este registro al mismo tiempo. Recargá y probá de nuevo.",
  noVinculado: "El asiento ya no está vinculado a este registro y no se puede probar que le pertenece: no se borró. Avisá a un administrador (queda para la verificación de asientos).",
  cuentaCambio: (codigo: string, detalle: string) =>
    `La cuenta ${codigo} cambió mientras se guardaba el asiento (${detalle}). Revisala y probá de nuevo.`,
  ...WRITE_MESSAGES,
} as const;

const fallo = (status: FalloAsiento["status"], codigo: CodigoError, error: string, extra: Partial<FalloAsiento> = {}): FalloAsiento => ({
  ok: false,
  status,
  codigo,
  error,
  ...extra,
});
/** Logs solo con IDs de registro (nunca importes, cuentas por nombre ni datos personales). */
const log = (msg: string, data: Record<string, unknown>) => console.error(`[contabilidad] ${msg}`, data);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const chunk = <T>(items: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));
const incompleto = (label: string, data: Record<string, unknown>): FalloAsiento => {
  log(`${label}: ASIENTO INCOMPLETO (queda para --verify)`, data);
  return fallo(500, "incompleto", ASIENTO_SERVER_MESSAGES.incompleto);
};

/** Espacia pedidos de escritura en lote: como máximo 4 por segundo. */
function ritmo(deps: Deps): () => Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  let siguiente = 0;
  return async () => {
    const t = now();
    const turno = Math.max(t, siguiente);
    siguiente = turno + MIN_INTERVALO_LINEAS_MS;
    if (turno > t) await sleep(turno - t);
  };
}

/** Una lectura con un reintento; null si falla las dos veces. */
async function conReintento<T>(leer: () => Promise<T>): Promise<T | null> {
  for (let intento = 0; intento < 2; intento++) {
    try {
      return await leer();
    } catch {
      // se reintenta una vez
    }
  }
  return null;
}

// ── Candado por origen (solo dentro de esta instancia) ───────────────────────

const colas = new Map<string, Promise<void>>();
/** Los candados que tiene la cadena asíncrona en curso (CC-F6-04c: el candado es reentrante). */
const tomados = new AsyncLocalStorage<ReadonlySet<string>>();

/** Cantidad de orígenes con operaciones en curso (para tests: se limpia al quedar libre). */
export function origenesOcupados(): number {
  return colas.size;
}

/**
 * Serializa las operaciones sobre un mismo origen dentro de ESTE proceso: una cadena de promesas por
 * «tabla:ID». Dos instancias distintas no se ven entre sí (riesgo residual, ver AGENTS.md).
 *
 * Reentrante (CC-F6-04c): si la cadena asíncrona que llama YA tiene el candado de ese origen (está
 * dentro de `enExclusivaDeOrigen`), `fn` corre directo, sin esperar a sí misma. Así la edición y el
 * borrado de una Venta toman el candado una vez y adentro llaman a `regenerarAsiento`,
 * `guardarAsiento` o `borrarAsientoDeOrigen` del mismo origen. Lo que corre adentro va EN SECUENCIA
 * (nunca dos escrituras del motor del mismo origen en paralelo dentro del mismo candado).
 */
async function porOrigen<T>(ref: OrigenRef | null, fn: () => Promise<T>): Promise<T> {
  if (!ref) return fn();
  const clave = `${ref.tabla}:${ref.id}`;
  const propios = tomados.getStore();
  if (propios?.has(clave)) return fn();
  const conCandado = () => tomados.run(new Set([...(propios ?? []), clave]), fn);
  const previa = colas.get(clave) ?? Promise.resolve();
  const actual = previa.then(conCandado);
  const cola = actual.then(
    () => undefined,
    () => undefined,
  );
  colas.set(clave, cola);
  try {
    return await actual;
  } finally {
    if (colas.get(clave) === cola) colas.delete(clave);
  }
}

// ── Lecturas ────────────────────────────────────────────────────────────────

export const CAMPOS_CUENTA = [P.fields.codigo, P.fields.imputable, P.fields.estado, P.fields.moneda, P.fields.requiereUn, P.fields.requiereProyecto];

export function toCuenta(r: AirtableRecord): CuentaContable {
  const F = P.fields;
  return {
    id: r.id,
    codigo: text(r.fields[F.codigo]).trim(),
    imputable: r.fields[F.imputable] === true,
    estado: r.fields[F.estado] === "Activa" ? "Activa" : "Inactiva",
    moneda: text(r.fields[F.moneda]) as CuentaContable["moneda"],
    requiereUN: r.fields[F.requiereUn] === true,
    requiereProyecto: r.fields[F.requiereProyecto] === true,
  };
}

/** Cuentas del Plan de cuentas como las necesita validarAsiento. */
export async function cargarCuentas(): Promise<CuentaContable[]> {
  return (await getAirtableClient().list(P.id, { fields: CAMPOS_CUENTA })).map(toCuenta);
}

export interface AsientoLeido {
  id: string;
  createdTime: string;
  fecha: string | null;
  concepto: string;
  origen: string | null;
  estado: string | null;
  clase: string | null;
  venta: string[];
  compra: string[];
  tesoreria: string[];
  lineas: string[];
}

const CAMPOS_ASIENTO = [A.fields.concepto, A.fields.fecha, A.fields.origen, A.fields.estado, A.fields.clase, ...LINKS_ASIENTO, A.fields.lineas];

function toAsiento(r: AirtableRecord): AsientoLeido {
  const f = r.fields;
  return {
    id: r.id,
    createdTime: r.createdTime,
    fecha: typeof f[A.fields.fecha] === "string" ? (f[A.fields.fecha] as string) : null,
    concepto: text(f[A.fields.concepto]),
    origen: typeof f[A.fields.origen] === "string" ? (f[A.fields.origen] as string) : null,
    estado: typeof f[A.fields.estado] === "string" ? (f[A.fields.estado] as string) : null,
    clase: typeof f[A.fields.clase] === "string" ? (f[A.fields.clase] as string) : null,
    venta: ids(f[A.fields.venta]),
    compra: ids(f[A.fields.compra]),
    tesoreria: ids(f[A.fields.tesoreria]),
    lineas: ids(f[A.fields.lineas]),
  };
}

/** Registros por ID (fórmula por ID y otra vez en código), en tandas. */
export async function leerPorIds(tableId: string, recordIds: readonly string[], fields: readonly string[]): Promise<AirtableRecord[]> {
  const out: AirtableRecord[] = [];
  for (const tanda of chunk([...new Set(recordIds)], IDS_POR_LECTURA)) {
    const pedidos = new Set(tanda);
    const records = await getAirtableClient().list(tableId, { fields, filterByFormula: or(...tanda.map(recordIdIs)) });
    out.push(...records.filter((r) => pedidos.has(r.id)));
  }
  return out;
}

async function leerAsiento(id: string): Promise<AsientoLeido | null> {
  const [r] = await leerPorIds(A.id, [id], CAMPOS_ASIENTO);
  return r ? toAsiento(r) : null;
}

/**
 * Los asientos vinculados con un registro de origen (cualquier Estado), por el link inverso del
 * origen y confirmando el link en cada asiento. null = el registro de origen no existe.
 */
export async function leerAsientosDeOrigen(ref: OrigenRef): Promise<AsientoLeido[] | null> {
  const link = LINK[ref.tabla];
  const origen = await getAirtableClient().get(TABLES[ref.tabla].id, ref.id, { fields: [link.inverso] });
  if (!origen) return null;
  const candidatos = ids(origen.fields[link.inverso]);
  if (candidatos.length === 0) return [];
  return (await leerPorIds(A.id, candidatos, CAMPOS_ASIENTO)).map(toAsiento).filter((a) => a[link.clave].includes(ref.id));
}

interface LineaLeida {
  id: string;
  asiento: string[];
  cuenta: string[];
  debe: number;
  haber: number;
  monedaOriginal: unknown;
  importeOriginal: number | null;
  tc: unknown;
  orden: unknown;
  unidadNegocio: string[];
  proyecto: string[];
  cliente: string[];
  proveedor: string[];
}

async function leerLineas(lineaIds: readonly string[]): Promise<LineaLeida[]> {
  const F = L.fields;
  const records = await leerPorIds(L.id, lineaIds, [F.asiento, F.cuenta, F.debe, F.haber, F.monedaOriginal, F.importeMonedaOriginal, F.tc, F.orden, F.unidadNegocio, F.proyecto, F.cliente, F.proveedor]);
  const cents = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? toCents(v) : null);
  return records.map((r) => ({
    id: r.id,
    asiento: ids(r.fields[F.asiento]),
    cuenta: ids(r.fields[F.cuenta]),
    debe: cents(r.fields[F.debe]) ?? 0,
    haber: cents(r.fields[F.haber]) ?? 0,
    monedaOriginal: r.fields[F.monedaOriginal],
    importeOriginal: cents(r.fields[F.importeMonedaOriginal]),
    tc: r.fields[F.tc],
    orden: r.fields[F.orden],
    unidadNegocio: ids(r.fields[F.unidadNegocio]),
    proyecto: ids(r.fields[F.proyecto]),
    cliente: ids(r.fields[F.cliente]),
    proveedor: ids(r.fields[F.proveedor]),
  }));
}

export interface AsientoNumerado extends AsientoLeido {
  /** null si no es Vigente. */
  numero: number | null;
  ejercicio: number | null;
}

/** Fechas (AAAA-MM-DD, las dos incluidas) que se leen con `leerAsientosNumerados(rango)`. */
export interface RangoAsientos {
  desde: string;
  hasta: string;
}

/**
 * Todos los asientos con su número calculado (numerarAsientos): ordenados por Fecha, createdTime
 * e ID. El Parámetro «Fecha de cierre del ejercicio» inválido o ausente → error (no se numera).
 *
 * Con `rango` (CC-F6-03a, Diario) no se lee la tabla entera: solo los asientos desde el PRIMER DÍA
 * DEL EJERCICIO de `rango.desde` hasta `rango.hasta` (más los que no tienen Fecha, para que un Vigente
 * sin fecha siga siendo un error). La numeración es la misma que con la tabla entera: el número de un
 * asiento depende solo de los Vigentes anteriores de su ejercicio. Sin `rango`, igual que siempre.
 */
export async function leerAsientosNumerados(rango?: RangoAsientos): Promise<{ ok: true; data: AsientoNumerado[]; cierre: CierreEjercicio } | { ok: false; error: string }> {
  const client = getAirtableClient();
  const leerParametros = () => client.list(PARAM.id, { fields: [PARAM.fields.concepto, PARAM.fields.valor] });
  const cierreDe = (parametros: AirtableRecord[]) =>
    parametros.find((r) => text(r.fields[PARAM.fields.concepto]).trim() === PARAM_CIERRE_EJERCICIO)?.fields[PARAM.fields.valor];
  let asientos: AirtableRecord[];
  let cierre: unknown;
  if (!rango) {
    const [todos, parametros] = await Promise.all([client.list(A.id, { fields: CAMPOS_ASIENTO }), leerParametros()]);
    asientos = todos;
    cierre = cierreDe(parametros);
  } else {
    if (!esFechaIso(rango.desde) || !esFechaIso(rango.hasta) || rango.desde > rango.hasta) throw new TypeError("leerAsientosNumerados: rango inválido");
    cierre = cierreDe(await leerParametros());
    const parsed = parseCierreEjercicio(cierre ?? "");
    if (!parsed.ok) return parsed;
    const inicio = inicioEjercicio(rango.desde, parsed.data);
    const f = field(A.fields.fecha);
    // Fecha vacía o dentro de [inicio, hasta]; se vuelve a filtrar en código.
    const formulaRango = or(formula`${f} = BLANK()`, and(formula`IS_AFTER(${f}, ${addDays(inicio, -1)})`, formula`IS_BEFORE(${f}, ${addDays(rango.hasta, 1)})`));
    asientos = (await client.list(A.id, { fields: CAMPOS_ASIENTO, filterByFormula: formulaRango })).filter((r) => {
      const fecha = r.fields[A.fields.fecha];
      return typeof fecha !== "string" || (fecha >= inicio && fecha <= rango.hasta);
    });
  }
  const leidos = asientos.map(toAsiento);
  const numeros = numerarAsientos(leidos, cierre ?? "");
  if (!numeros.ok) return numeros;
  // numerarAsientos ya validó el Parámetro: acá no puede fallar (CC-F6-03b lo devuelve para los saldos).
  const cierreOk = parseCierreEjercicio(cierre ?? "");
  if (!cierreOk.ok) return cierreOk;
  const data = leidos.map((a) => ({ ...a, numero: numeros.data.get(a.id)?.numero ?? null, ejercicio: numeros.data.get(a.id)?.ejercicio ?? null }));
  data.sort((a, b) => ((a.fecha ?? "") !== (b.fecha ?? "") ? ((a.fecha ?? "") < (b.fecha ?? "") ? -1 : 1) : Date.parse(a.createdTime) - Date.parse(b.createdTime) || (a.id < b.id ? -1 : 1)));
  return { ok: true, data, cierre: cierreOk.data };
}

// ── Convergencia ────────────────────────────────────────────────────────────

export type Reconciliacion = { ok: true; vigente: string | null; anulados: string[] } | { ok: false; anulados: string[] };

/** Una lectura necesaria que no estuvo disponible (incertidumbre, no evidencia de nada). */
class LecturaNoDisponible extends Error {
  constructor(readonly ids: string[]) {
    super("lectura no disponible");
  }
}

/** Exactamente Anulado y sin ningún link de origen: lo único que se puede borrar. */
const anuladoSinVincular = (a: AsientoLeido) => a.estado === "Anulado" && a.venta.length + a.compra.length + a.tesoreria.length === 0;

/**
 * Las líneas de un asiento (por su inverso), para el chequeo de salud. Se reintenta como una unidad.
 * null = la lectura no estuvo disponible. Si se leyó pero faltan líneas del inverso, `completas: false`
 * (eso sí es evidencia: el candidato no es sano).
 */
async function leerLineasDe(a: AsientoLeido): Promise<{ lineas: LineaEstado[]; completas: boolean } | null> {
  if (a.lineas.length === 0) return { lineas: [], completas: true };
  return conReintento(async () => {
    const leidas = await leerPorIds(L.id, a.lineas, [L.fields.asiento, L.fields.debe, L.fields.haber]);
    return {
      lineas: leidas.map((r) => ({
        id: r.id,
        asiento: ids(r.fields[L.fields.asiento]),
        debe: typeof r.fields[L.fields.debe] === "number" ? (r.fields[L.fields.debe] as number) : null,
        haber: typeof r.fields[L.fields.haber] === "number" ? (r.fields[L.fields.haber] as number) : null,
      })),
      completas: leidas.length === new Set(a.lineas).size,
    };
  });
}

/**
 * Los Vigentes de un origen con sus líneas. Todo o nada: si la lectura de las líneas de algún candidato
 * sigue sin estar disponible después del reintento, lanza `LecturaNoDisponible` (no se clasifica a nadie).
 * Solo una lectura EXITOSA que muestra líneas faltantes o inválidas deja a un candidato como no sano.
 */
async function candidatosDe(asientos: readonly AsientoLeido[], turno: () => Promise<void>): Promise<Candidato[]> {
  const out: Candidato[] = [];
  const noDisponibles: string[] = [];
  for (const a of asientos.filter((x) => x.estado === "Vigente")) {
    await turno();
    const lectura = await leerLineasDe(a);
    if (lectura === null) {
      noDisponibles.push(a.id);
      continue;
    }
    out.push({ asiento: a, lineas: lectura.completas ? lectura.lineas : null });
  }
  if (noDisponibles.length > 0) throw new LecturaNoDisponible(noDisponibles);
  return out;
}

/**
 * Converge un origen al invariante con «gana el más nuevo SANO» (CC-F6-02b-FIX3/FIX4). Lee las líneas
 * de cada Vigente (pausado, en tandas, reintentando cada candidato como una unidad) y elige con
 * `elegirVigenteSano`: el sano más nuevo queda y todos los demás Vigentes pasan a Anulado y se
 * desvinculan (lotes de 10, ≤ 4 pedidos/s). **Todo o nada con las lecturas**: si alguna lectura
 * necesaria sigue sin estar disponible, ok: false y no se escribe NADA. Si ningún candidato es sano,
 * ok: false y no se anula nada. Con un solo Vigente también se chequea su salud: ok: true solo si está
 * sano. Con ninguno: { ok: true, vigente: null } sin leer candidatos. Nunca lanza.
 */
export async function reconciliarOrigen(ref: OrigenRef, deps: Deps = {}): Promise<Reconciliacion> {
  const link = LINK[ref.tabla].enAsiento;
  const turno = ritmo(deps);
  const anulados: string[] = [];
  for (let intento = 0; intento < 3; intento++) {
    const asientos = await conReintento(() => leerAsientosDeOrigen(ref));
    if (asientos === null) {
      log("reconciliarOrigen: no se pudo leer el origen; no se escribe nada", { origen: ref.id });
      return { ok: false, anulados };
    }
    const vigentes = asientos.filter((a) => a.estado === "Vigente");
    if (vigentes.length === 0) return { ok: true, vigente: null, anulados };
    let candidatos: Candidato[];
    try {
      candidatos = await candidatosDe(asientos, turno);
    } catch (e) {
      log("reconciliarOrigen: una lectura necesaria no está disponible; no se escribe nada", { origen: ref.id, asientos: e instanceof LecturaNoDisponible ? e.ids : vigentes.map((a) => a.id) });
      return { ok: false, anulados };
    }
    const { ganador, perdedores, noSanos, sinSanos } = elegirVigenteSano(candidatos, ref.id);
    if (sinSanos || !ganador) {
      log("reconciliarOrigen: ningún Vigente sano; no se anula nada (queda para --verify y reparación manual)", { origen: ref.id, vigentes: vigentes.map((a) => a.id) });
      return { ok: false, anulados };
    }
    if (perdedores.length === 0) return { ok: true, vigente: ganador, anulados };
    if (intento === 2) {
      log("reconciliarOrigen: siguen quedando varios Vigentes", { origen: ref.id, vigentes: vigentes.map((a) => a.id) });
      return { ok: false, anulados };
    }
    log("reconciliarOrigen: más de un Vigente, gana el más nuevo sano", { origen: ref.id, ganador, perdedores, noSanos });
    for (const lote of chunk(perdedores, LOTE)) {
      await turno();
      try {
        await getAirtableClient().update(
          A.id,
          lote.map((id) => ({ id, fields: { [A.fields.estado]: "Anulado", [link]: [] } })),
          { returnFields: [] },
        );
        anulados.push(...lote);
      } catch {
        // lo decide la relectura
      }
    }
  }
  return { ok: false, anulados };
}

/** Converge y, si no se pudo, lo deja en el log (lo detecta --verify). */
async function converger(ref: OrigenRef | null, deps: Deps, label: string): Promise<Reconciliacion | null> {
  if (!ref) return null;
  const r = await reconciliarOrigen(ref, deps);
  if (!r.ok) log(`${label}: el origen no convergió (queda para --verify)`, { origen: ref.id, anulados: r.anulados });
  return r;
}

// ── Armado y validación ─────────────────────────────────────────────────────

function origenDe(v: VinculosAsiento | undefined): OrigenRef | null {
  if (v?.venta?.[0]) return { tabla: "ventas", id: v.venta[0] };
  if (v?.compra?.[0]) return { tabla: "compras", id: v.compra[0] };
  if (v?.tesoreria?.[0]) return { tabla: "tesoreria", id: v.tesoreria[0] };
  return null;
}

const pesos = (centavos: number) => centavos / 100;

function camposLinea(asientoId: string, l: Linea): Fields {
  const F = L.fields;
  const fields: Fields = {
    [F.orden]: l.orden,
    [F.asiento]: [asientoId],
    [F.cuenta]: [l.cuenta],
    [F.debe]: pesos(l.debe),
    [F.haber]: pesos(l.haber),
    [F.monedaOriginal]: l.monedaOriginal,
    [F.importeMonedaOriginal]: pesos(l.importeOriginal),
    [F.tc]: l.tc,
  };
  if (l.unidadNegocio) fields[F.unidadNegocio] = [l.unidadNegocio];
  if (l.proyecto) fields[F.proyecto] = [l.proyecto];
  if (l.cliente) fields[F.cliente] = [l.cliente];
  if (l.proveedor) fields[F.proveedor] = [l.proveedor];
  return fields;
}

interface Preparado {
  ref: OrigenRef | null;
  asiento: Fields;
  /** Lo que pasa el asiento a Vigente y lo vincula. */
  activar: Fields;
  /** Las cuentas como se validaron (para comparar con la relectura). */
  cuentas: Map<string, CuentaContable>;
}

/** Valida todo (sin escribir) y arma los payloads. */
async function preparar(input: AsientoInput, actor: Actor): Promise<Preparado | FalloAsiento> {
  if (!esFechaIso(input.fecha)) return fallo(400, "validacion", ASIENTO_SERVER_MESSAGES.fecha);
  if (!input.concepto?.trim()) return fallo(400, "validacion", ASIENTO_SERVER_MESSAGES.concepto);
  const vinculos = validarVinculosAsiento(input.origen.origen, input.vinculos);
  if (vinculos) return fallo(400, "vinculos", vinculos);
  const cuentas = await cargarCuentas();
  const v = validarAsiento(input.lineas, input.origen, cuentas);
  if (!v.ok) return fallo(400, "validacion", v.error, { regla: v.regla, ...(v.linea ? { linea: v.linea } : {}) });

  const ref = origenDe(input.vinculos);
  const asiento: Fields = {
    [A.fields.concepto]: input.concepto.trim(),
    [A.fields.fecha]: input.fecha,
    [A.fields.origen]: input.origen.origen,
    [A.fields.estado]: "Anulado",
    [A.fields.clase]: claseDeLineas(input.lineas, cuentas),
    [A.fields.creadoPor]: actor.email,
  };
  const activar: Fields = ref ? { [A.fields.estado]: "Vigente", [LINK[ref.tabla].enAsiento]: [ref.id] } : { [A.fields.estado]: "Vigente" };
  const lineas = input.lineas.map((l) => camposLinea("recXXXXXXXXXXXXXX", l));
  const bad = [...invalidFieldIds(A.id, asiento), ...invalidFieldIds(A.id, activar), ...invalidFieldIds(A.id, SIN_VINCULOS), ...lineas.flatMap((f) => invalidFieldIds(L.id, f))];
  if (bad.length > 0) {
    log("Payload inválido (bug del servidor)", { campos: [...new Set(bad)] });
    return fallo(500, "incompleto", ASIENTO_SERVER_MESSAGES.incompleto);
  }
  const usadas = new Set(input.lineas.map((l) => l.cuenta));
  return { ref, asiento, activar, cuentas: new Map(cuentas.filter((c) => usadas.has(c.id)).map((c) => [c.id, c])) };
}

/**
 * Relee las cuentas que usan las líneas y vuelve a correr las reglas 3 a 6 con esos datos. Si alguna
 * cambió y ya no cumple → 409 con el código de la cuenta. Si no se pueden leer → 503.
 */
async function revalidarCuentas(p: Preparado, input: AsientoInput): Promise<FalloAsiento | null> {
  const frescas = await conReintento(async () => (await leerPorIds(P.id, [...p.cuentas.keys()], CAMPOS_CUENTA)).map(toCuenta));
  if (frescas === null) return fallo(503, "noVerificado", ASIENTO_SERVER_MESSAGES.noVerificado);
  const r = validarCuentas(input.lineas, input.origen, frescas);
  if (r.ok) return null;
  const porId = new Map(frescas.map((c) => [c.id, c]));
  const cambiada = [...p.cuentas.values()].find((c) => JSON.stringify(c) !== JSON.stringify(porId.get(c.id) ?? null));
  const deLinea = r.linea ? p.cuentas.get(input.lineas[r.linea - 1].cuenta) : undefined;
  const codigo = deLinea?.codigo ?? cambiada?.codigo ?? [...p.cuentas.values()].map((c) => c.codigo).join(", ");
  return fallo(409, "cuentaModificada", ASIENTO_SERVER_MESSAGES.cuentaCambio(codigo, r.error));
}

// ── Borrador ────────────────────────────────────────────────────────────────

/** Lo que se SABE que se creó (los IDs que Airtable devolvió). */
interface Borrador {
  asiento: string | null;
  lineas: string[];
}

/** Crea el asiento (Anulado, sin vincular) y sus líneas. Si falla, lanza (los IDs conocidos quedan en `b`). */
async function crearBorrador(b: Borrador, p: Preparado, input: AsientoInput, deps: Deps): Promise<void> {
  const client = getAirtableClient();
  const [creado] = await client.create(A.id, [p.asiento], { returnFields: [] });
  b.asiento = creado.id;
  const turno = ritmo(deps);
  for (const lote of chunk(
    input.lineas.map((l) => camposLinea(creado.id, l)),
    LOTE,
  )) {
    await turno();
    const creadas = await client.create(L.id, lote, { returnFields: [] });
    b.lineas.push(...creadas.map((r) => r.id));
  }
}

type Descarte = "ok" | "incompleto";

/**
 * Borra un borrador SOLO con `borrarAsientosConfirmados` (relee por ID justo antes de borrar y exige
 * exactamente Anulado y sin links). Si el borrador no se puede releer, o no está exactamente Anulado y
 * sin vincular, no borra NADA (ni líneas ni asiento): «incompleto» con los IDs; queda para --verify
 * como borrador huérfano. Nunca lanza.
 */
async function descartarBorrador(b: Borrador, deps: Deps, label: string): Promise<Descarte> {
  if (!b.asiento) {
    log(`${label}: el alta del asiento falló; si Airtable igual lo creó, queda como borrador huérfano (Anulado, sin vincular: lo informa --verify)`, { asiento: null });
    return "incompleto";
  }
  const leido = await conReintento(() => leerAsiento(b.asiento!));
  if (!leido) {
    log(`${label}: no se pudo releer el borrador; no se borra nada (borrador huérfano para --verify)`, { asiento: b.asiento, lineas: b.lineas });
    return "incompleto";
  }
  if (!anuladoSinVincular(leido)) {
    log(`${label}: el borrador no está Anulado y sin vincular; no se borra nada`, { asiento: b.asiento, estado: leido.estado, lineas: b.lineas });
    return "incompleto";
  }
  const r = await borrarAsientosConfirmados([b.asiento], deps, label, null, new Map([[b.asiento, b.lineas]]));
  return r.ok ? "ok" : "incompleto";
}

/**
 * Pasa un asiento propio a Anulado y lo desvincula (un registro por pedido), con hasta 3 intentos
 * espaciados (≤ 4 pedidos/s) y relectura después de cada uno. true solo si la relectura lo confirma.
 */
async function anular(id: string, deps: Deps): Promise<boolean> {
  const turno = ritmo(deps);
  for (let intento = 0; intento < 3; intento++) {
    await turno();
    try {
      await getAirtableClient().update(A.id, [{ id, fields: { [A.fields.estado]: "Anulado", ...SIN_VINCULOS } }], { returnFields: [] });
    } catch {
      // lo decide la relectura
    }
    const a = await conReintento(() => leerAsiento(id));
    // Confirmado solo si quedó exactamente «Anulado» y sin links (vacío u otro Estado = no confirmado).
    if (a && anuladoSinVincular(a)) return true;
  }
  return false;
}

type Restauracion = "intacto" | "restaurado" | "conflicto" | "fallo";

/**
 * Precondición estricta para restaurar (CC-F6-02b-FIX5): el Origen es exactamente el de la tabla de
 * `ref`, y los tres links están vacíos o tienen solo `ref.id` en el link de su tabla (el estado de un
 * cambio aplicado a medias). Cualquier otro valor, en cualquiera de los tres, no es seguro.
 */
function restaurable(a: AsientoLeido, ref: OrigenRef): boolean {
  if (a.origen !== ORIGEN_DE_TABLA[ref.tabla]) return false;
  return (Object.keys(LINK) as TablaOrigen[]).every((t) => {
    const v = a[LINK[t].clave];
    return v.length === 0 || (t === ref.tabla && v.length === 1 && v[0] === ref.id);
  });
}

/**
 * ¿El asiento quedaría sano si se lo vuelve a Vigente vinculado a `ref`? Relee el asiento por ID y sus
 * líneas. «ilegible» si alguna lectura no estuvo disponible (no se adivina). «noSano» si no cumple la
 * precondición de `restaurable` (Origen y links) o sus líneas no están sanas. El candidato se arma con
 * un juego de links limpio (solo el de `ref`): no hereda nada de lo guardado.
 */
async function saludComoVigente(ref: OrigenRef, id: string): Promise<"sano" | "noSano" | "ilegible"> {
  const a = await conReintento(() => leerAsiento(id));
  if (!a) return "ilegible";
  if (!restaurable(a, ref)) {
    log("restaurar: el Origen o los links del asiento no coinciden con el origen; no se restaura", { asiento: id, origen: ref.id });
    return "noSano";
  }
  const lectura = await leerLineasDe(a);
  if (lectura === null) return "ilegible";
  const comoVigente = { ...a, estado: "Vigente", venta: [], compra: [], tesoreria: [], [LINK[ref.tabla].clave]: [ref.id] };
  return esVigenteSano({ asiento: comoVigente, lineas: lectura.completas ? lectura.lineas : null }, ref.id) ? "sano" : "noSano";
}

/**
 * Vuelve a Vigente el asiento anterior de un origen SOLO si es seguro: relee el origen y, si hay algún
 * Vigente que no sea el anterior ni el que se está deshaciendo, no restaura («conflicto»). Si el
 * anterior sigue Vigente no hace nada («intacto»).
 */
async function restaurarSiSeguro(ref: OrigenRef, anteriorId: string, deshaciendo: string, label: string): Promise<Restauracion> {
  const asientos = await conReintento(() => leerAsientosDeOrigen(ref));
  if (asientos === null) {
    log(`${label}: no se pudo releer el origen antes de restaurar; no se restaura`, { origen: ref.id, anterior: anteriorId });
    return "fallo";
  }
  const vigentes = asientos.filter((a) => a.estado === "Vigente" && a.id !== deshaciendo);
  if (vigentes.some((a) => a.id !== anteriorId)) {
    log(`${label}: otro asiento Vigente apareció en el origen; no se restaura el anterior`, { origen: ref.id, anterior: anteriorId, vigentes: vigentes.map((a) => a.id) });
    return "conflicto";
  }
  if (vigentes.some((a) => a.id === anteriorId)) return "intacto";
  // Restaurar es una activación: el anterior tiene que estar sano como Vigente (CC-F6-02b-FIX4), con su
  // Origen y sus links exactamente como corresponde (FIX5); el PATCH escribe los tres links.
  const salud = await saludComoVigente(ref, anteriorId);
  if (salud !== "sano") {
    log(`${label}: el asiento anterior no se puede restaurar (${salud === "ilegible" ? "no se pudo leer" : "no está sano"}); no se restaura`, { origen: ref.id, anterior: anteriorId });
    return "fallo";
  }
  for (let intento = 0; intento < 2; intento++) {
    try {
      await getAirtableClient().update(A.id, [{ id: anteriorId, fields: restaurarComoVigente(ref) }], { returnFields: [] });
    } catch {
      // lo decide la relectura
    }
    const ahora = await conReintento(() => leerAsientosDeOrigen(ref));
    const v = (ahora ?? []).filter((a) => a.estado === "Vigente" && a.id !== deshaciendo);
    if (ahora && v.length === 1 && v[0].id === anteriorId) return "restaurado";
    if (v.some((a) => a.id !== anteriorId)) return "conflicto";
  }
  log(`${label}: no se pudo restaurar el asiento anterior`, { origen: ref.id, anterior: anteriorId });
  return "fallo";
}

/** Un link opcional de la línea: sin valor enviado tiene que volver vacío; con valor, exactamente ese. */
const mismoLink = (leido: readonly string[], esperado: string | null | undefined) => (esperado ? leido.length === 1 && leido[0] === esperado : leido.length === 0);

/** ¿La línea guardada es exactamente la que se mandó? (todos los campos escritos, también los 4 links opcionales) */
function lineaIgual(l: LineaLeida, e: Linea, asientoId: string): boolean {
  return (
    mismoLink(l.asiento, asientoId) &&
    mismoLink(l.cuenta, e.cuenta) &&
    l.debe === e.debe &&
    l.haber === e.haber &&
    l.monedaOriginal === e.monedaOriginal &&
    l.importeOriginal === e.importeOriginal &&
    l.tc === e.tc &&
    l.orden === e.orden &&
    mismoLink(l.unidadNegocio, e.unidadNegocio) &&
    mismoLink(l.proyecto, e.proyecto) &&
    mismoLink(l.cliente, e.cliente) &&
    mismoLink(l.proveedor, e.proveedor)
  );
}

/**
 * Verifica el BORRADOR antes de activarlo: sigue Anulado y sin vincular, tiene exactamente las líneas
 * creadas y cada una es igual a lo que se mandó (Cuenta, Debe, Haber, Moneda original, Importe en
 * moneda original, TC, Orden, UN, Proyecto, Cliente y Proveedor), y balancea. Devuelve el motivo o
 * null. Si una lectura falla, lanza.
 */
async function verificarBorrador(b: Borrador, esperadas: readonly Linea[]): Promise<string | null> {
  const id = b.asiento!;
  const a = await leerAsiento(id);
  if (!a) return "asiento";
  // Exactamente «Anulado» (no vacío ni otro valor) y sin ningún link de origen (CC-F6-02b-FIX3).
  if (a.estado !== "Anulado" || a.venta.length + a.compra.length + a.tesoreria.length > 0) return "estado";
  if (b.lineas.length !== esperadas.length || a.lineas.length !== b.lineas.length || a.lineas.some((x) => !b.lineas.includes(x))) return "lineas";
  const leidas = await leerLineas(b.lineas);
  if (leidas.length !== esperadas.length) return "lineas";
  const porId = new Map(b.lineas.map((x, i) => [x, esperadas[i]]));
  for (const l of leidas) {
    const e = porId.get(l.id);
    if (!e) return "lineas";
    if (!lineaIgual(l, e, id)) return `linea:${e.orden}`;
  }
  if (leidas.reduce((s, l) => s + l.debe, 0) !== leidas.reduce((s, l) => s + l.haber, 0)) return "balance";
  return null;
}

/** verificarBorrador con un reintento si la lectura falla; si sigue fallando, «lectura». */
async function comprobarBorrador(b: Borrador, esperadas: readonly Linea[]): Promise<string | null> {
  for (let intento = 0; intento < 2; intento++) {
    try {
      return await verificarBorrador(b, esperadas);
    } catch {
      // se reintenta una vez
    }
  }
  return "lectura";
}

/**
 * Todo lo que va antes de activar: crear el borrador, verificarlo línea por línea y releer las
 * cuentas. Cualquier falla descarta el borrador y deja el origen exactamente como estaba. Si el
 * descarte queda incompleto (restos Anulados y sin vincular), se loguea y se responde igual con el
 * error de origen: el origen no cambió y los restos los informa --verify.
 */
async function armarYVerificar(p: Preparado, input: AsientoInput, deps: Deps, label: string): Promise<{ ok: true; b: Borrador } | FalloAsiento> {
  const b: Borrador = { asiento: null, lineas: [] };
  /** Descarta lo creado y marca la falla si pudo quedar un borrador. */
  const descartar = async (f: FalloAsiento, sinId = false): Promise<FalloAsiento> => {
    const d = await descartarBorrador(b, deps, label);
    return (b.asiento ? d === "incompleto" : sinId) ? { ...f, posibleBorrador: true } : f;
  };
  try {
    await crearBorrador(b, p, input, deps);
  } catch (err) {
    // Sin ID: solo un rechazo definitivo asegura que Airtable no creó el borrador.
    return descartar(fallo(503, "revertido", ASIENTO_SERVER_MESSAGES.revertido), !pedidoNoAplicado(err));
  }
  const motivo = await comprobarBorrador(b, input.lineas);
  if (motivo) {
    log(`${label}: el borrador no quedó como se mandó; no se activa`, { asiento: b.asiento, motivo });
    return descartar(fallo(503, "noVerificado", ASIENTO_SERVER_MESSAGES.noVerificado));
  }
  const cambio = await revalidarCuentas(p, input);
  if (cambio) return descartar(cambio);
  return { ok: true, b };
}

/**
 * Después del pedido que activa el asiento (y, al regenerar, anula el anterior) se relee SOLO el
 * asiento (las líneas ya se verificaron en el borrador) y se resuelve según lo que de verdad quedó, sin
 * suponer que el pedido se aplicó entero o nada:
 * - no se puede releer: en un alta se intenta anular lo propio (3 intentos) y descartarlo; si no se
 *   confirma → 500. Al regenerar no se toca nada (no se restaura a ciegas) → 500;
 * - el propio no quedó Vigente (no se aplicó, o solo se aplicó lo del anterior): se restaura el
 *   anterior si hace falta y es seguro, y se descarta el borrador → 503 (409 si otra operación ganó);
 * - el propio quedó Vigente pero mal vinculado o con otra cantidad de líneas: se anula (3 intentos;
 *   si no se confirma → 500 con los IDs), se restaura el anterior si es seguro y se descarta → 503;
 * - el propio quedó Vigente y bien: el origen converge (gana el más nuevo sano); si no converge → 500; si
 *   ganó otro más nuevo, el propio quedó anulado y se descarta → 409.
 */
async function resolverActivacion(b: Borrador, p: Preparado, n: number, deps: Deps, anteriorId: string | null, label: string): Promise<ResultadoAsiento<{ id: string }>> {
  const id = b.asiento!;
  const ref = p.ref;
  const ids = { asiento: id, origen: ref?.id ?? null, anterior: anteriorId };

  const deshacer = async (codigo: "revertido" | "noVerificado", activado: boolean): Promise<FalloAsiento> => {
    const restauracion: Restauracion = ref && anteriorId ? await restaurarSiSeguro(ref, anteriorId, id, label) : "intacto";
    const descarte = await descartarBorrador(b, deps, label);
    const conv = await converger(ref, deps, label);
    if (restauracion === "conflicto") return fallo(409, "concurrente", ASIENTO_SERVER_MESSAGES.concurrente);
    if (restauracion === "fallo" || (conv && !conv.ok) || (activado && descarte === "incompleto")) return incompleto(label, ids);
    return { ...fallo(503, codigo, ASIENTO_SERVER_MESSAGES[codigo]), ...(descarte === "incompleto" ? { posibleBorrador: true as const } : {}) };
  };

  const propio = await conReintento(() => leerAsiento(id));
  if (!propio) {
    if (anteriorId || !(await anular(id, deps))) return incompleto(label, ids);
    return deshacer("noVerificado", true);
  }
  if (propio.estado !== "Vigente") return deshacer("revertido", false);

  const vinculos = [...propio.venta, ...propio.compra, ...propio.tesoreria];
  const malVinculado = ref ? vinculos.length !== 1 || propio[LINK[ref.tabla].clave][0] !== ref.id : vinculos.length !== 0;
  if (malVinculado || propio.lineas.length !== n) {
    log(`${label}: el asiento activado no quedó como se esperaba`, { ...ids, motivo: malVinculado ? "vinculo" : "lineas" });
    if (!(await anular(id, deps))) return incompleto(label, ids);
    return deshacer("noVerificado", true);
  }

  if (ref) {
    const conv = await converger(ref, deps, label);
    if (!conv || !conv.ok) return incompleto(label, ids);
    if (conv.vigente !== id) {
      // Ganó otro asiento (otra instancia). El propio se anula con confirmación y se CONSERVA (Anulado,
      // sin vincular) para revisión: no se borra un registro que alguien más pudo tocar.
      log(`${label}: otra operación ganó en el mismo origen`, { ...ids, vigente: conv.vigente });
      if (!(await anular(id, deps))) return incompleto(label, ids);
      return fallo(409, "concurrente", ASIENTO_SERVER_MESSAGES.concurrente);
    }
  }
  return { ok: true, data: { id } };
}

/**
 * Última relectura del origen antes de responder OK: tiene que quedar exactamente un Vigente, el
 * propio. Si hay más de uno converge; si el propio no ganó o ya no aparece en el origen → se anula con
 * confirmación y se conserva (Anulado, sin vincular) → 409; si no se confirma la anulación → 500 y no
 * se borra nada. Sin poder releer no se responde OK → 500.
 */
async function confirmarAntesDeOk(ref: OrigenRef | null, b: Borrador, deps: Deps, label: string): Promise<FalloAsiento | null> {
  if (!ref) return null;
  const id = b.asiento!;
  const asientos = await conReintento(() => leerAsientosDeOrigen(ref));
  if (asientos === null) return incompleto(label, { asiento: id, origen: ref.id, motivo: "relectura final" });
  const vigentes = asientos.filter((a) => a.estado === "Vigente").map((a) => a.id);
  if (vigentes.length === 1 && vigentes[0] === id) return null;
  if (vigentes.length > 1) {
    const conv = await converger(ref, deps, label);
    if (!conv?.ok) return incompleto(label, { asiento: id, origen: ref.id, motivo: "relectura final" });
    if (conv.vigente === id) return null;
  }
  log(`${label}: en la relectura final otra operación cambió el origen`, { asiento: id, origen: ref.id, vigentes });
  // El propio puede seguir Vigente aunque su link haya cambiado (p. ej. editado a mano en Airtable): se
  // anula con confirmación (3 intentos) y se CONSERVA para revisión; nunca se borra. Sin confirmar → 500.
  if (!(await anular(id, deps))) return incompleto(label, { asiento: id, origen: ref.id, motivo: "relectura final" });
  return fallo(409, "concurrente", ASIENTO_SERVER_MESSAGES.concurrente);
}

// ── Escrituras ──────────────────────────────────────────────────────────────

/**
 * Guarda un asiento nuevo. Valida todo antes de escribir (400). Si el origen ya tiene un asiento
 * Vigente → 409 `yaTieneAsiento` sin escribir nada. El borrador se verifica línea por línea ANTES de
 * activarlo; si una cuenta cambió en el medio → 409 `cuentaModificada`. Fail-closed: un asiento con
 * líneas distintas de las enviadas nunca se activa.
 */
export async function guardarAsiento(input: AsientoInput, actor: Actor, deps: Deps = {}): Promise<ResultadoAsiento<{ id: string; lineas: number }>> {
  return porOrigen(origenDe(input.vinculos), () => guardar(input, actor, deps));
}

async function guardar(input: AsientoInput, actor: Actor, deps: Deps): Promise<ResultadoAsiento<{ id: string; lineas: number }>> {
  const label = "guardarAsiento";
  const mes = await verificarMesAbierto(input.fecha);
  if (!mes.ok) return fallo(409, "mesCerrado", mes.error);
  const p = await preparar(input, actor);
  if ("ok" in p) return p;
  if (p.ref) {
    const existentes = await leerAsientosDeOrigen(p.ref);
    if (existentes === null) return fallo(404, "sinOrigen", ASIENTO_SERVER_MESSAGES.sinOrigen);
    if (existentes.some((a) => a.estado === "Vigente")) return fallo(409, "yaTieneAsiento", ASIENTO_SERVER_MESSAGES.yaTieneAsiento);
  }

  const armado = await armarYVerificar(p, input, deps, label);
  if (!armado.ok) return armado;
  const { b } = armado;
  try {
    await getAirtableClient().update(A.id, [{ id: b.asiento!, fields: p.activar }], { returnFields: [] });
  } catch {
    // puede haberse aplicado igual: lo decide la relectura
  }
  const r = await resolverActivacion(b, p, input.lineas.length, deps, null, label);
  if (!r.ok) return r;
  const final = await confirmarAntesDeOk(p.ref, b, deps, label);
  if (final) return final;
  return { ok: true, data: { id: r.data.id, lineas: input.lineas.length } };
}

/**
 * Reemplaza el asiento Vigente de un origen por uno nuevo. El nuevo se arma como borrador y se
 * verifica línea por línea; después, en un pedido, el anterior pasa a Anulado y se desvincula y el
 * nuevo pasa a Vigente y se vincula. Ese pedido puede aplicarse entero, en parte o nada (y responder
 * con error igual): se relee y se resuelve (`resolverActivacion`). Si el origen tenía varios
 * Vigentes, primero converge. Se borran el anterior y sus líneas (si falla, quedan Anulados y
 * desvinculados: log + --verify) y una última relectura del origen confirma el resultado.
 */
export async function regenerarAsiento(
  ref: OrigenRef,
  input: AsientoInput,
  actor: Actor,
  deps: Deps = {},
): Promise<ResultadoAsiento<{ id: string; anterior: string; limpieza: "ok" | "pendiente" }>> {
  return porOrigen(ref, () => regenerar(ref, input, actor, deps));
}

async function regenerar(ref: OrigenRef, input: AsientoInput, actor: Actor, deps: Deps): Promise<ResultadoAsiento<{ id: string; anterior: string; limpieza: "ok" | "pendiente" }>> {
  const label = "regenerarAsiento";
  const destino = origenDe(input.vinculos);
  if (!destino || destino.tabla !== ref.tabla || destino.id !== ref.id) return fallo(400, "vinculos", ASIENTO_SERVER_MESSAGES.origenDistinto);
  let existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return fallo(404, "sinOrigen", ASIENTO_SERVER_MESSAGES.sinOrigen);
  if (existentes.filter((a) => a.estado === "Vigente").length > 1) {
    const conv = await converger(ref, deps, label);
    if (!conv?.ok) return incompleto(label, { origen: ref.id });
    existentes = (await leerAsientosDeOrigen(ref)) ?? [];
  }
  const vigentes = existentes.filter((a) => a.estado === "Vigente");
  if (vigentes.length === 0) return fallo(404, "sinAsiento", ASIENTO_SERVER_MESSAGES.sinAsiento);
  if (vigentes.length > 1) return fallo(409, "concurrente", ASIENTO_SERVER_MESSAGES.concurrente);
  const anterior = vigentes[0];
  for (const fecha of [anterior.fecha ?? "", input.fecha]) {
    const mes = await verificarMesAbierto(fecha);
    if (!mes.ok) return fallo(409, "mesCerrado", mes.error);
  }
  const p = await preparar(input, actor);
  if ("ok" in p) return p;

  const armado = await armarYVerificar(p, input, deps, label);
  if (!armado.ok) return armado;
  const { b } = armado;
  const link = LINK[ref.tabla].enAsiento;
  try {
    await getAirtableClient().update(
      A.id,
      [
        { id: anterior.id, fields: { [A.fields.estado]: "Anulado", [link]: [] } },
        { id: b.asiento!, fields: p.activar },
      ],
      { returnFields: [] },
    );
  } catch {
    // entero, en parte o nada: lo decide la relectura
  }
  const r = await resolverActivacion(b, p, input.lineas.length, deps, anterior.id, label);
  if (!r.ok) return r;

  // El anterior perdió (está Anulado y desvinculado): se borra con sus líneas.
  const borrado = await borrarAsientosConfirmados([anterior.id], deps, label, ref.id);
  const limpio = borrado.ok;
  if (!borrado.ok) log(`${label}: el asiento anterior no se borró (queda para --verify)`, { anterior: anterior.id });
  const final = await confirmarAntesDeOk(ref, b, deps, label);
  if (final) return final;
  return { ok: true, data: { id: r.data.id, anterior: anterior.id, limpieza: limpio ? "ok" : "pendiente" } };
}

/**
 * Borra los asientos de un origen y sus líneas. Primero los pasa a Anulado y los desvincula (lotes,
 * relectura y un reintento de lo que quedó). Si no se pudo desvincular todo, vuelve atrás SOLO si es
 * seguro (ningún otro Vigente apareció: si apareció → 409) → 503. Después borra líneas y asientos con
 * relectura y un reintento; si queda algo → 500 con los IDs (quedan Anulados y desvinculados). Si
 * mientras tanto otra operación dejó un asiento Vigente nuevo en el origen → 409 (ese no se toca).
 */
export async function borrarAsientoDeOrigen(ref: OrigenRef, deps: Deps = {}): Promise<ResultadoAsiento<{ ids: string[] }>> {
  return porOrigen(ref, () => borrar(ref, deps, null));
}

/**
 * Borra UN asiento por ID (CC-F6-04b-FIX3), con el mismo protocolo que `borrarAsientoDeOrigen` y bajo el
 * mismo candado del origen: Anulado + desvincular, relectura, `borrarAsientosConfirmados` (con su
 * reintento dentro de la misma llamada). Los demás asientos del origen (Vigentes o no) NUNCA se tocan;
 * uno que ya estaba vinculado antes no cuenta como «apareció otro Vigente». Sirve para un asiento propio
 * Vigente o que otra operación dejó Anulado, pero SOLO si al empezar la llamada está vinculado al origen.
 * Si no lo está (CC-F6-04b-FIX4): no existe → OK; existe → NO se borra, 500 `noVinculado` (fail-closed). Para revertir lo que creó
 * un pedido: el llamador pasa el ID que le devolvió `guardarAsiento`.
 */
export async function borrarAsientoPorId(ref: OrigenRef, asientoId: string, deps: Deps = {}): Promise<ResultadoAsiento<{ ids: string[] }>> {
  return porOrigen(ref, () => borrar(ref, deps, asientoId));
}

/**
 * El candado por origen del motor, para que un llamador relea y escriba EL ORIGEN (p. ej. borrar una
 * Venta recién creada en un rollback) sin que un `guardarAsiento` de la misma instancia se intercale
 * (CC-F6-04b-FIX3). Solo dentro de este proceso (ver `porOrigen`). Desde CC-F6-04c es reentrante:
 * dentro de `fn` se puede llamar a una escritura del motor del MISMO origen (corre sin esperar, en
 * secuencia); la edición y el borrado de una Venta sostienen el candado durante toda la secuencia.
 */
export function enExclusivaDeOrigen<T>(ref: OrigenRef, fn: () => Promise<T>): Promise<T> {
  return porOrigen(ref, fn);
}

async function borrar(ref: OrigenRef, deps: Deps, soloId: string | null): Promise<ResultadoAsiento<{ ids: string[] }>> {
  const label = soloId ? "borrarAsientoPorId" : "borrarAsientoDeOrigen";
  const leidos = await leerAsientosDeOrigen(ref);
  if (leidos === null) return fallo(404, "sinOrigen", ASIENTO_SERVER_MESSAGES.sinOrigen);
  // Por ID: solo ese; los que ya estaban vinculados (`previos`) no son «nuevos» ni se tocan.
  const existentes = soloId ? leidos.filter((a) => a.id === soloId) : leidos;
  const previos = new Set(leidos.map((a) => a.id));
  if (soloId && existentes.length === 0) return noVinculado(soloId, label, ref.id);
  for (const a of existentes) {
    const mes = await verificarMesAbierto(a.fecha ?? "");
    if (!mes.ok) return fallo(409, "mesCerrado", mes.error);
  }
  if (existentes.length === 0) return { ok: true, data: { ids: [] } };

  const link = LINK[ref.tabla].enAsiento;
  const nuestros = new Set(existentes.map((a) => a.id));
  const turno = ritmo(deps);
  const desvincular = async (idsADesvincular: string[]) => {
    for (const lote of chunk(idsADesvincular, LOTE)) {
      await turno();
      try {
        await getAirtableClient().update(
          A.id,
          lote.map((id) => ({ id, fields: { [A.fields.estado]: "Anulado", [link]: [] } })),
          { returnFields: [] },
        );
      } catch {
        // entero, en parte o nada: lo decide la relectura
      }
    }
  };

  await desvincular([...nuestros]);
  let ahora = await conReintento(() => leerAsientosDeOrigen(ref));
  if (ahora === null) return incompleto(label, { origen: ref.id, asientos: [...nuestros] });
  let quedan = ahora.filter((a) => nuestros.has(a.id));
  if (quedan.length > 0) {
    await desvincular(quedan.map((a) => a.id));
    ahora = await conReintento(() => leerAsientosDeOrigen(ref));
    if (ahora === null) return incompleto(label, { origen: ref.id, asientos: [...nuestros] });
    quedan = ahora.filter((a) => nuestros.has(a.id));
  }
  const ajenos = ahora.filter((a) => !nuestros.has(a.id) && !previos.has(a.id) && a.estado === "Vigente");

  if (quedan.length > 0) {
    // No se pudo desvincular todo: se vuelve atrás solo si ningún otro Vigente apareció.
    if (ajenos.length > 0) {
      log(`${label}: otro asiento Vigente apareció en el origen; no se restaura`, { origen: ref.id, ajenos: ajenos.map((a) => a.id) });
      await converger(ref, deps, label);
      return fallo(409, "concurrente", ASIENTO_SERVER_MESSAGES.concurrente);
    }
    const restaurar = existentes.filter((a) => !quedan.some((q) => q.id === a.id));
    // Volver un asiento a Vigente es una activación: cada uno tiene que estar sano (CC-F6-02b-FIX4).
    for (const a of restaurar.filter((x) => x.estado === "Vigente")) {
      const salud = await saludComoVigente(ref, a.id);
      if (salud !== "sano") {
        log(`${label}: un asiento a restaurar no está sano o no se pudo leer; no se restaura nada`, { origen: ref.id, asiento: a.id, salud });
        return incompleto(label, { origen: ref.id, asientos: [...nuestros] });
      }
    }
    for (const lote of chunk(restaurar, LOTE)) {
      await turno();
      try {
        await getAirtableClient().update(
          A.id,
          lote.map((a) => ({ id: a.id, fields: a.estado === "Vigente" ? restaurarComoVigente(ref) : { [A.fields.estado]: a.estado, [link]: [ref.id] } })),
          { returnFields: [] },
        );
      } catch {
        // lo decide la relectura
      }
    }
    // Restaurar puede dejar varios Vigentes (si había duplicados): converge (gana el más nuevo sano). Vuelve
    // atrás bien si el origen quedó con exactamente un Vigente (o ninguno, si no tenía).
    const conv = await converger(ref, deps, label);
    const habiaVigente = existentes.some((a) => a.estado === "Vigente");
    if (!conv?.ok || (habiaVigente && conv.vigente === null)) return incompleto(label, { origen: ref.id, asientos: [...nuestros] });
    return fallo(503, "revertido", ASIENTO_SERVER_MESSAGES.revertido);
  }

  // Los nuestros salieron del origen: se borran SOLO los que, releídos por ID justo antes del borrado,
  // están exactamente Anulados y sin vincular (CC-F6-02b-FIX4). El resto no se toca.
  const resultado = await borrarAsientosConfirmados([...nuestros], deps, label, ref.id, new Map(existentes.map((a) => [a.id, a.lineas])));
  // Relectura final: si apareció un Vigente que no es nuestro (antes o durante el borrado), no se toca → 409.
  const final = await conReintento(() => leerAsientosDeOrigen(ref));
  if (final === null) return incompleto(label, { origen: ref.id, motivo: "relectura final", asientos: [...nuestros] });
  const ajenosFinal = final.filter((a) => !nuestros.has(a.id) && !previos.has(a.id) && a.estado === "Vigente");
  if (!resultado.ok && ajenos.length === 0 && ajenosFinal.length === 0) {
    return incompleto(label, { origen: ref.id, noConfirmados: resultado.noConfirmados, quedan: resultado.quedan });
  }
  if (ajenos.length > 0 || ajenosFinal.length > 0) {
    log(`${label}: otra operación dejó un asiento Vigente nuevo en el origen (no se toca)`, { origen: ref.id, ajenos: [...new Set([...ajenos, ...ajenosFinal].map((a) => a.id))] });
    return fallo(409, "concurrente", ASIENTO_SERVER_MESSAGES.concurrente);
  }
  return { ok: true, data: { ids: [...nuestros] } };
}

/**
 * `borrarAsientoPorId` con un ID que NO está vinculado al origen (CC-F6-04b-FIX4): fail-closed. Si no
 * existe → OK (no hay nada que borrar). Si existe, NO se borra: «Anulado y sin vínculos» no prueba que
 * sea de este origen (puede ser el huérfano de otro). → 500 `noVinculado` + log con el ID; lo marca
 * `npm run setup:asientos -- --verify`. Si no se puede leer → 500 incompleto (tampoco se borra).
 */
async function noVinculado(asientoId: string, label: string, origenId: string): Promise<ResultadoAsiento<{ ids: string[] }>> {
  const leido = await conReintento(async () => (await leerPorIds(A.id, [asientoId], [A.fields.estado])).length);
  if (leido === null) return incompleto(label, { origen: origenId, asiento: asientoId, motivo: "no se pudo leer" });
  if (leido === 0) return { ok: true, data: { ids: [] } };
  log(`${label}: el asiento existe pero no está vinculado al origen; no se borra`, { origen: origenId, asiento: asientoId });
  return fallo(500, "noVinculado", ASIENTO_SERVER_MESSAGES.noVinculado);
}

/**
 * El ÚNICO camino para borrar asientos (CC-F6-02b-FIX4). Para cada objetivo, justo antes del borrado:
 * 1. relee los objetivos POR ID y confirma que están exactamente «Anulado» y con los tres links de
 *    origen vacíos; lo que no se puede confirmar (no se pudo leer, o en otro estado) NO se borra;
 * 2. borra los asientos confirmados (lotes de 10, ≤ 4 pedidos/s), relee y reintenta una vez solo los
 *    que siguen confirmados;
 * 3. borra las líneas SOLO de los asientos que ya no existen (las conocidas por la relectura más las
 *    `extras` conocidas por el llamador), relee y reintenta una vez.
 * Loguea los IDs no confirmados y lo que quedó, con el origen. Nunca lanza.
 */
async function borrarAsientosConfirmados(
  objetivos: readonly string[],
  deps: Deps,
  label: string,
  origenId: string | null,
  extras: ReadonlyMap<string, readonly string[]> = new Map(),
): Promise<{ ok: true } | { ok: false; noConfirmados: string[]; quedan: string[] }> {
  const client = getAirtableClient();
  const turno = ritmo(deps);
  const unicos = [...new Set(objetivos)];
  if (unicos.length === 0) return { ok: true };
  const noConfirmados = new Set<string>();
  const lineasDe = new Map<string, string[]>();

  /** Relee por ID y devuelve los que siguen confirmados (los que ya no existen se dan por borrados). */
  const confirmar = async (ids: readonly string[]): Promise<{ confirmados: string[]; existentes: Set<string> } | null> => {
    const leidos = await conReintento(async () => (await leerPorIds(A.id, ids, CAMPOS_ASIENTO)).map(toAsiento));
    if (leidos === null) return null;
    const confirmados: string[] = [];
    for (const a of leidos) {
      if (anuladoSinVincular(a)) {
        confirmados.push(a.id);
        lineasDe.set(a.id, [...new Set([...(lineasDe.get(a.id) ?? []), ...a.lineas, ...(extras.get(a.id) ?? [])])]);
      } else noConfirmados.add(a.id);
    }
    return { confirmados, existentes: new Set(leidos.map((a) => a.id)) };
  };
  const borrarLotes = async (tableId: string, ids: readonly string[]) => {
    for (const lote of chunk(ids, LOTE)) {
      await turno();
      try {
        await client.delete(tableId, lote);
      } catch {
        // lo decide la relectura
      }
    }
  };

  // 1-2. Asientos confirmados, con un reintento (que vuelve a confirmar antes de borrar).
  let pendientes = unicos;
  const borrados: string[] = [];
  for (let intento = 0; intento < 2 && pendientes.length > 0; intento++) {
    const c = await confirmar(pendientes);
    if (c === null) {
      pendientes.forEach((id) => noConfirmados.add(id));
      break;
    }
    pendientes.filter((id) => !c.existentes.has(id) && !noConfirmados.has(id)).forEach((id) => borrados.push(id));
    await borrarLotes(A.id, c.confirmados);
    const despues = await conReintento(async () => new Set((await leerPorIds(A.id, c.confirmados, [A.fields.estado])).map((r) => r.id)));
    if (despues === null) {
      c.confirmados.forEach((id) => noConfirmados.add(id));
      break;
    }
    c.confirmados.filter((id) => !despues.has(id)).forEach((id) => borrados.push(id));
    pendientes = c.confirmados.filter((id) => despues.has(id));
  }
  const asientosQuedan = pendientes.filter((id) => !noConfirmados.has(id));

  // 3. Líneas solo de los asientos que ya no existen.
  const lineas = [...new Set(borrados.flatMap((id) => [...(lineasDe.get(id) ?? []), ...(extras.get(id) ?? [])]))];
  let lineasQuedan: string[] = [];
  if (lineas.length > 0) {
    await borrarLotes(L.id, lineas);
    let resto = await conReintento(async () => (await leerPorIds(L.id, lineas, [L.fields.asiento])).map((r) => r.id));
    if (resto === null || resto.length > 0) {
      await borrarLotes(L.id, resto ?? lineas);
      resto = await conReintento(async () => (await leerPorIds(L.id, lineas, [L.fields.asiento])).map((r) => r.id));
    }
    lineasQuedan = resto ?? lineas;
  }

  if (noConfirmados.size > 0) log(`${label}: asientos que no se pudieron confirmar como Anulados y sin vincular; no se borran`, { origen: origenId, asientos: [...noConfirmados] });
  const quedan = [...asientosQuedan, ...lineasQuedan];
  if (quedan.length > 0) log(`${label}: quedaron registros sin borrar`, { origen: origenId, ids: quedan });
  if (noConfirmados.size === 0 && quedan.length === 0) return { ok: true };
  return { ok: false, noConfirmados: [...noConfirmados], quedan };
}
