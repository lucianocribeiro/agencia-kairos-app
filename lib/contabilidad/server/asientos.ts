import "server-only";

import { getAirtableClient, type AirtableRecord, type Fields } from "@/lib/airtable/client";
import { or, recordIdIs } from "@/lib/airtable/formula";
import { invalidFieldIds } from "@/lib/airtable/payload";
import { TABLES } from "@/lib/airtable/schema";
import { Compensation, WRITE_MESSAGES } from "@/lib/abm/server/compensation";
import { toCents } from "@/lib/ventas-compras/money";

import {
  claseDeLineas,
  validarAsiento,
  validarVinculosAsiento,
  type CuentaContable,
  type Linea,
  type Origen,
  type ReglaAsiento,
  type VinculosAsiento,
} from "../asientos";
import { esFechaIso, numerarAsientos, PARAM_CIERRE_EJERCICIO } from "../numeracion";
import { verificarMesAbierto } from "./cierre";

/**
 * Escritura de asientos (CC-F6-02b). Airtable no tiene transacciones: se usa la compensación de
 * lib/abm/server/compensation.ts (cada paso anota cómo deshacerse) y una verificación posterior
 * fail-closed, como en Maestros y en las transferencias de Tesorería.
 *
 * Invariante: un registro de origen (Venta, Compra o movimiento de Tesorería) tiene a lo sumo UN
 * asiento Vigente, y regenerarlo nunca lo deja con cero ni con dos.
 *
 * Cómo se arma un asiento, en este orden:
 * 1. se crea el asiento como «Anulado» y SIN el link al origen (si el proceso se corta, lo que
 *    queda es un Anulado suelto: no cuenta en los libros ni para el origen);
 * 2. se crean las líneas en lotes de 10, a no más de 4 pedidos por segundo;
 * 3. en UN pedido se lo pasa a Vigente y se lo vincula con el origen (al regenerar, en el mismo
 *    pedido el anterior pasa a Anulado y se desvincula);
 * 4. verificación: se relee el asiento, sus líneas y el origen. Si no cierra, se deshace todo.
 *
 * Todo pasa antes por verificarMesAbierto (server/cierre.ts).
 */

const A = TABLES.asientos;
const L = TABLES.lineasAsiento;
const P = TABLES.planDeCuentas;
const PARAM = TABLES.parametros;

export const MIN_INTERVALO_LINEAS_MS = 250;
const IDS_POR_LECTURA = 50;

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
  | "validacion"
  | "vinculos"
  | "mesCerrado"
  | "sinOrigen"
  | "yaTieneAsiento"
  | "sinAsiento"
  | "inconsistente"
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
};
export type ResultadoAsiento<T> = { ok: true; data: T } | FalloAsiento;

export const ASIENTO_SERVER_MESSAGES = {
  fecha: "La fecha del asiento no es válida.",
  concepto: "El asiento necesita un concepto.",
  sinOrigen: "No encontramos el registro de origen. Puede que lo hayan borrado.",
  yaTieneAsiento: "Este registro ya tiene un asiento vigente. Para cambiarlo hay que regenerarlo.",
  sinAsiento: "Este registro no tiene un asiento vigente para regenerar.",
  inconsistente: "Este registro tiene más de un asiento vigente. Avisá a un administrador.",
  origenDistinto: "El asiento nuevo tiene que estar vinculado con el mismo registro de origen.",
  ...WRITE_MESSAGES,
} as const;

const fallo = (status: FalloAsiento["status"], codigo: CodigoError, error: string, extra: Partial<FalloAsiento> = {}): FalloAsiento => ({
  ok: false,
  status,
  codigo,
  error,
  ...extra,
});
const log = (msg: string, data: Record<string, unknown>) => console.error(`[contabilidad] ${msg}`, data);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const chunk = <T>(items: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

/** Espacia los pedidos de líneas: como máximo 4 por segundo. */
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

// ── Lecturas ────────────────────────────────────────────────────────────────

/** Cuentas del Plan de cuentas como las necesita validarAsiento. */
export async function cargarCuentas(): Promise<CuentaContable[]> {
  const F = P.fields;
  const records = await getAirtableClient().list(P.id, { fields: [F.codigo, F.imputable, F.estado, F.moneda, F.requiereUn, F.requiereProyecto] });
  return records.map((r) => ({
    id: r.id,
    codigo: text(r.fields[F.codigo]).trim(),
    imputable: r.fields[F.imputable] === true,
    estado: r.fields[F.estado] === "Activa" ? "Activa" : "Inactiva",
    moneda: text(r.fields[F.moneda]) as CuentaContable["moneda"],
    requiereUN: r.fields[F.requiereUn] === true,
    requiereProyecto: r.fields[F.requiereProyecto] === true,
  }));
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
async function leerPorIds(tableId: string, recordIds: readonly string[], fields: readonly string[]): Promise<AirtableRecord[]> {
  const out: AirtableRecord[] = [];
  for (const tanda of chunk([...new Set(recordIds)], IDS_POR_LECTURA)) {
    const pedidos = new Set(tanda);
    const records = await getAirtableClient().list(tableId, { fields, filterByFormula: or(...tanda.map(recordIdIs)) });
    out.push(...records.filter((r) => pedidos.has(r.id)));
  }
  return out;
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
  debe: number;
  haber: number;
}

async function leerLineas(lineaIds: readonly string[]): Promise<LineaLeida[]> {
  const records = await leerPorIds(L.id, lineaIds, [L.fields.asiento, L.fields.debe, L.fields.haber]);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? toCents(v) : 0);
  return records.map((r) => ({ id: r.id, asiento: ids(r.fields[L.fields.asiento]), debe: num(r.fields[L.fields.debe]), haber: num(r.fields[L.fields.haber]) }));
}

export interface AsientoNumerado extends AsientoLeido {
  /** null si no es Vigente. */
  numero: number | null;
  ejercicio: number | null;
}

/**
 * Todos los asientos con su número calculado (numerarAsientos): ordenados por Fecha, createdTime
 * e ID. El Parámetro «Fecha de cierre del ejercicio» inválido o ausente → error (no se numera).
 */
export async function leerAsientosNumerados(): Promise<{ ok: true; data: AsientoNumerado[] } | { ok: false; error: string }> {
  const client = getAirtableClient();
  const [asientos, parametros] = await Promise.all([
    client.list(A.id, { fields: CAMPOS_ASIENTO }),
    client.list(PARAM.id, { fields: [PARAM.fields.concepto, PARAM.fields.valor] }),
  ]);
  const cierre = parametros.find((r) => text(r.fields[PARAM.fields.concepto]).trim() === PARAM_CIERRE_EJERCICIO)?.fields[PARAM.fields.valor];
  const leidos = asientos.map(toAsiento);
  const numeros = numerarAsientos(leidos, cierre ?? "");
  if (!numeros.ok) return numeros;
  const data = leidos.map((a) => ({ ...a, numero: numeros.data.get(a.id)?.numero ?? null, ejercicio: numeros.data.get(a.id)?.ejercicio ?? null }));
  data.sort((a, b) => ((a.fecha ?? "") !== (b.fecha ?? "") ? ((a.fecha ?? "") < (b.fecha ?? "") ? -1 : 1) : Date.parse(a.createdTime) - Date.parse(b.createdTime) || (a.id < b.id ? -1 : 1)));
  return { ok: true, data };
}

// ── Armado y validación ─────────────────────────────────────────────────────

function origenDe(v: VinculosAsiento): OrigenRef | null {
  if (v.venta[0]) return { tabla: "ventas", id: v.venta[0] };
  if (v.compra[0]) return { tabla: "compras", id: v.compra[0] };
  if (v.tesoreria[0]) return { tabla: "tesoreria", id: v.tesoreria[0] };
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
  lineas: Fields[];
  /** Lo que pasa el asiento a Vigente y lo vincula (y cómo volver atrás). */
  activar: { fields: Fields; previous: Fields };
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
  const activar = ref
    ? { fields: { [A.fields.estado]: "Vigente", [LINK[ref.tabla].enAsiento]: [ref.id] }, previous: { [A.fields.estado]: "Anulado", [LINK[ref.tabla].enAsiento]: [] } }
    : { fields: { [A.fields.estado]: "Vigente" }, previous: { [A.fields.estado]: "Anulado" } };
  const lineas = input.lineas.map((l) => camposLinea("recXXXXXXXXXXXXXX", l));
  const bad = [...invalidFieldIds(A.id, asiento), ...invalidFieldIds(A.id, activar.fields), ...lineas.flatMap((f) => invalidFieldIds(L.id, f))];
  if (bad.length > 0) {
    log("Payload inválido (bug del servidor)", { campos: [...new Set(bad)] });
    return fallo(500, "incompleto", ASIENTO_SERVER_MESSAGES.incompleto);
  }
  return { ref, asiento, lineas, activar };
}

/** Crea el asiento (Anulado, sin vincular) y sus líneas, anotando cada paso en `tx`. Devuelve el ID. */
async function crearBorrador(tx: Compensation, p: Preparado, input: AsientoInput, deps: Deps): Promise<string> {
  const asientoId = await tx.create(A.id, p.asiento);
  const turno = ritmo(deps);
  const lineas = input.lineas.map((l) => camposLinea(asientoId, l));
  for (const lote of chunk(lineas, 10)) {
    await turno();
    await tx.createMany(L.id, lote);
  }
  return asientoId;
}

/**
 * Verificación posterior: el asiento es Vigente, está vinculado con el origen (y con nada más), tiene
 * exactamente las `n` líneas esperadas, todas suyas y balanceadas, y el origen tiene exactamente UN
 * asiento Vigente: este. Devuelve el motivo del fallo o null. Si la lectura falla, lanza.
 */
async function verificar(asientoId: string, ref: OrigenRef | null, n: number): Promise<string | null> {
  const [record] = await leerPorIds(A.id, [asientoId], CAMPOS_ASIENTO);
  if (!record) return "asiento";
  const a = toAsiento(record);
  if (a.estado !== "Vigente") return "estado";
  const vinculos = [...a.venta, ...a.compra, ...a.tesoreria];
  if (ref ? vinculos.length !== 1 || a[LINK[ref.tabla].clave][0] !== ref.id : vinculos.length !== 0) return "vinculo";
  if (a.lineas.length !== n) return "lineas";
  const lineas = await leerLineas(a.lineas);
  if (lineas.length !== n || lineas.some((l) => l.asiento.length !== 1 || l.asiento[0] !== asientoId)) return "lineas";
  if (lineas.reduce((s, l) => s + l.debe, 0) !== lineas.reduce((s, l) => s + l.haber, 0)) return "balance";
  if (ref) {
    const delOrigen = await leerAsientosDeOrigen(ref);
    const vigentes = (delOrigen ?? []).filter((x) => x.estado === "Vigente");
    if (vigentes.length !== 1 || vigentes[0].id !== asientoId) return "unVigente";
  }
  return null;
}

/** Deshace `tx` y responde 503 (revertido) o 500 (incompleto, con los IDs en el log). */
async function deshacer(tx: Compensation, motivo: string, codigo: "revertido" | "noVerificado"): Promise<FalloAsiento> {
  const recordIds = tx.recordIds;
  const ok = await tx.rollback();
  if (ok) {
    log(`${motivo}: revertido`, { ids: recordIds });
    return fallo(503, codigo, codigo === "revertido" ? ASIENTO_SERVER_MESSAGES.revertido : ASIENTO_SERVER_MESSAGES.noVerificado);
  }
  log(`${motivo}: ASIENTO INCOMPLETO, falló la compensación (registros huérfanos)`, { ids: recordIds });
  return fallo(500, "incompleto", ASIENTO_SERVER_MESSAGES.incompleto);
}

async function correrVerificacion(tx: Compensation, asientoId: string, ref: OrigenRef | null, n: number, label: string): Promise<FalloAsiento | null> {
  let motivo: string | null;
  try {
    motivo = await verificar(asientoId, ref, n);
  } catch {
    motivo = "lectura";
  }
  if (!motivo) return null;
  log(`${label}: verificación posterior fallida`, { asiento: asientoId, motivo });
  return deshacer(tx, label, "noVerificado");
}

// ── Escrituras ──────────────────────────────────────────────────────────────

/**
 * Guarda un asiento nuevo. Valida todo antes de escribir (400). Si el origen ya tiene un asiento
 * Vigente → 409 `yaTieneAsiento` sin escribir nada. Fail-closed: cualquier error o verificación
 * fallida deshace todo.
 */
export async function guardarAsiento(input: AsientoInput, actor: Actor, deps: Deps = {}): Promise<ResultadoAsiento<{ id: string; lineas: number }>> {
  const mes = await verificarMesAbierto(input.fecha);
  if (!mes.ok) return fallo(409, "mesCerrado", mes.error);
  const p = await preparar(input, actor);
  if ("ok" in p) return p;
  if (p.ref) {
    const existentes = await leerAsientosDeOrigen(p.ref);
    if (existentes === null) return fallo(404, "sinOrigen", ASIENTO_SERVER_MESSAGES.sinOrigen);
    if (existentes.some((a) => a.estado === "Vigente")) return fallo(409, "yaTieneAsiento", ASIENTO_SERVER_MESSAGES.yaTieneAsiento);
  }

  const tx = new Compensation();
  let asientoId: string;
  try {
    asientoId = await crearBorrador(tx, p, input, deps);
    await tx.update(A.id, [{ id: asientoId, ...p.activar }]);
  } catch {
    return deshacer(tx, "guardarAsiento", "revertido");
  }
  const fallido = await correrVerificacion(tx, asientoId, p.ref, input.lineas.length, "guardarAsiento");
  if (fallido) return fallido;
  return { ok: true, data: { id: asientoId, lineas: input.lineas.length } };
}

/**
 * Reemplaza el asiento Vigente de un origen por uno nuevo. El nuevo se arma completo (Anulado, sin
 * vincular; si falla, se borra y el anterior ni se tocó). Después, en UN pedido, el anterior pasa a
 * Anulado y se desvincula y el nuevo pasa a Vigente y se vincula. Si ese pedido o la verificación
 * fallan, se vuelve al anterior y se relee: el nuevo se borra solo si el anterior quedó como único
 * Vigente; si no se puede confirmar, no se borra nada (500). El origen queda siempre con exactamente
 * un Vigente. Al final se borran el anterior y sus líneas; si eso falla quedan Anulados y
 * desvinculados (se loguean).
 */
export async function regenerarAsiento(
  ref: OrigenRef,
  input: AsientoInput,
  actor: Actor,
  deps: Deps = {},
): Promise<ResultadoAsiento<{ id: string; anterior: string; limpieza: "ok" | "pendiente" }>> {
  const destino = origenDe(input.vinculos);
  if (!destino || destino.tabla !== ref.tabla || destino.id !== ref.id) return fallo(400, "vinculos", ASIENTO_SERVER_MESSAGES.origenDistinto);
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return fallo(404, "sinOrigen", ASIENTO_SERVER_MESSAGES.sinOrigen);
  const vigentes = existentes.filter((a) => a.estado === "Vigente");
  if (vigentes.length === 0) return fallo(404, "sinAsiento", ASIENTO_SERVER_MESSAGES.sinAsiento);
  if (vigentes.length > 1) return fallo(409, "inconsistente", ASIENTO_SERVER_MESSAGES.inconsistente);
  const anterior = vigentes[0];
  for (const fecha of [anterior.fecha ?? "", input.fecha]) {
    const mes = await verificarMesAbierto(fecha);
    if (!mes.ok) return fallo(409, "mesCerrado", mes.error);
  }
  const p = await preparar(input, actor);
  if ("ok" in p) return p;

  const link = LINK[ref.tabla].enAsiento;
  // 1-2. El nuevo, completo, como Anulado y sin vincular: si falla, el anterior ni se tocó.
  const tx = new Compensation();
  let asientoId: string;
  try {
    asientoId = await crearBorrador(tx, p, input, deps);
  } catch {
    return deshacer(tx, "regenerarAsiento", "revertido");
  }

  // 3-4. El cambio de Vigente en UN pedido, y la verificación.
  const client = getAirtableClient();
  let motivo: string | null = null;
  try {
    await client.update(
      A.id,
      [
        { id: anterior.id, fields: { [A.fields.estado]: "Anulado", [link]: [] } },
        { id: asientoId, fields: p.activar.fields },
      ],
      { returnFields: [] },
    );
    try {
      motivo = await verificar(asientoId, ref, input.lineas.length);
    } catch {
      motivo = "lectura";
    }
  } catch {
    motivo = "cambio"; // puede haberse aplicado igual: lo decide la relectura
  }
  if (motivo) return volverAlAnterior(tx, ref, anterior.id, asientoId, p, motivo);

  const limpio = await borrarRegistros(anterior.lineas, [anterior.id], deps);
  if (!limpio.ok) log("regenerarAsiento: el asiento anterior quedó Anulado y desvinculado sin borrar", { ids: limpio.quedan });
  return { ok: true, data: { id: asientoId, anterior: anterior.id, limpieza: limpio.ok ? "ok" : "pendiente" } };
}

/**
 * Falló el cambio de Vigente o su verificación: se vuelve al anterior (idempotente) y se relee el
 * origen. Solo si el anterior quedó como ÚNICO Vigente se borra el nuevo (→ 503). Si no se puede
 * confirmar, no se borra nada: con el cambio aplicado el único Vigente es el nuevo, sin aplicar es el
 * anterior; nunca cero ni dos. → 500 con los IDs en el log.
 */
async function volverAlAnterior(tx: Compensation, ref: OrigenRef, anteriorId: string, nuevoId: string, p: Preparado, motivo: string): Promise<FalloAsiento> {
  const link = LINK[ref.tabla].enAsiento;
  log("regenerarAsiento: cambio de Vigente no verificado", { asiento: nuevoId, anterior: anteriorId, motivo });
  let restaurado = true;
  try {
    await getAirtableClient().update(
      A.id,
      [
        { id: anteriorId, fields: { [A.fields.estado]: "Vigente", [link]: [ref.id] } },
        { id: nuevoId, fields: p.activar.previous },
      ],
      { returnFields: [] },
    );
  } catch {
    restaurado = false;
  }
  let vigentes: string[] | null = null;
  try {
    vigentes = ((await leerAsientosDeOrigen(ref)) ?? []).filter((a) => a.estado === "Vigente").map((a) => a.id);
  } catch {
    vigentes = null;
  }
  if (vigentes && vigentes.length === 1 && vigentes[0] === anteriorId) {
    const borrado = await tx.rollback();
    if (!borrado) log("regenerarAsiento: el asiento nuevo quedó Anulado y desvinculado sin borrar", { ids: tx.recordIds });
    return fallo(503, motivo === "cambio" ? "revertido" : "noVerificado", motivo === "cambio" ? ASIENTO_SERVER_MESSAGES.revertido : ASIENTO_SERVER_MESSAGES.noVerificado);
  }
  log("regenerarAsiento: ASIENTO INCOMPLETO, no se pudo confirmar la restauración (no se borra nada)", {
    anterior: anteriorId,
    nuevo: nuevoId,
    restaurado,
    vigentes,
    ids: tx.recordIds,
  });
  return fallo(500, "incompleto", ASIENTO_SERVER_MESSAGES.incompleto);
}

/**
 * Borra los asientos de un origen y sus líneas. Primero, en un pedido (compensable), los pasa a
 * Anulado y los desvincula, y verifica que el origen quedó sin asientos (si no, se deshace → 503).
 * Después borra líneas y asientos, relee y reintenta una vez (borrar es idempotente); si algo
 * queda → 500 con los IDs en el log (quedan Anulados y desvinculados: no cuentan). Nunca recrea.
 */
export async function borrarAsientoDeOrigen(ref: OrigenRef, deps: Deps = {}): Promise<ResultadoAsiento<{ ids: string[] }>> {
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return fallo(404, "sinOrigen", ASIENTO_SERVER_MESSAGES.sinOrigen);
  for (const a of existentes) {
    const mes = await verificarMesAbierto(a.fecha ?? "");
    if (!mes.ok) return fallo(409, "mesCerrado", mes.error);
  }
  if (existentes.length === 0) return { ok: true, data: { ids: [] } };

  const link = LINK[ref.tabla].enAsiento;
  const tx = new Compensation();
  try {
    await tx.update(
      A.id,
      existentes.map((a) => ({
        id: a.id,
        fields: { [A.fields.estado]: "Anulado", [link]: [] },
        previous: { [A.fields.estado]: a.estado, [link]: a[LINK[ref.tabla].clave] },
      })),
    );
  } catch {
    return deshacer(tx, "borrarAsientoDeOrigen", "revertido");
  }
  try {
    const quedan = await leerAsientosDeOrigen(ref);
    if (quedan === null || quedan.length > 0) throw new Error("el origen sigue vinculado");
  } catch {
    log("borrarAsientoDeOrigen: verificación posterior fallida", { asientos: existentes.map((a) => a.id) });
    return deshacer(tx, "borrarAsientoDeOrigen", "noVerificado");
  }

  const asientoIds = existentes.map((a) => a.id);
  const resultado = await borrarRegistros(
    existentes.flatMap((a) => a.lineas),
    asientoIds,
    deps,
  );
  if (!resultado.ok) {
    log("borrarAsientoDeOrigen: ASIENTO INCOMPLETO, quedaron registros Anulados sin borrar", { ids: resultado.quedan });
    return fallo(500, "incompleto", ASIENTO_SERVER_MESSAGES.incompleto);
  }
  return { ok: true, data: { ids: asientoIds } };
}

/**
 * Borra líneas (a ritmo) y después asientos; relee qué quedó y reintenta una vez exactamente
 * eso. Nunca lanza.
 */
async function borrarRegistros(lineaIds: readonly string[], asientoIds: readonly string[], deps: Deps): Promise<{ ok: true } | { ok: false; quedan: string[] }> {
  const client = getAirtableClient();
  const turno = ritmo(deps);
  const intentar = async (lineas: readonly string[], asientos: readonly string[]) => {
    for (const lote of chunk(lineas, 10)) {
      await turno();
      try {
        await client.delete(L.id, lote);
      } catch {
        // lo decide la relectura
      }
    }
    for (const lote of chunk(asientos, 10)) {
      try {
        await client.delete(A.id, lote);
      } catch {
        // lo decide la relectura
      }
    }
  };
  const quedan = async (): Promise<{ lineas: string[]; asientos: string[] } | null> => {
    try {
      return {
        lineas: lineaIds.length > 0 ? (await leerPorIds(L.id, lineaIds, [L.fields.asiento])).map((r) => r.id) : [],
        asientos: (await leerPorIds(A.id, asientoIds, [A.fields.estado])).map((r) => r.id),
      };
    } catch {
      return null;
    }
  };
  await intentar(lineaIds, asientoIds);
  let resto = await quedan();
  if (resto === null || resto.lineas.length + resto.asientos.length > 0) {
    await intentar(resto?.lineas ?? lineaIds, resto?.asientos ?? asientoIds);
    resto = await quedan();
  }
  if (resto !== null && resto.lineas.length + resto.asientos.length === 0) return { ok: true };
  return { ok: false, quedan: resto ? [...resto.lineas, ...resto.asientos] : [...lineaIds, ...asientoIds] };
}
