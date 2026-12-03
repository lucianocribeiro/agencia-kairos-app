import "server-only";

import { Compensation, previousOf } from "@/lib/abm/server/compensation";
import { injectFault } from "@/lib/abm/server/fault-injection";
import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { and, field, formula } from "@/lib/airtable/formula";
import { invalidFieldIds } from "@/lib/airtable/payload";
import { TABLES } from "@/lib/airtable/schema";
import type { RawValues } from "@/lib/abm/fields";
import type { ServiceResult } from "@/lib/abm/types";
import { addDays, shortcutRange, todayInBuenosAires, type DateRange } from "@/lib/horas/dates";
import { resolveRange } from "@/lib/horas/server/write";
import { COLUMNS, type Kind } from "../columns";
import {
  aFila,
  CONTROL_FILTROS,
  evaluarComprobante,
  filtrar,
  ordenar,
  SIN_PROYECTO,
  totalizar,
  type ComprobanteGuardado,
  type FiltrosListado,
  type FilaListado,
  type RefsListado,
  type Totales,
} from "../listado";
import { evaluar } from "../rules";
import { GUARD_MESSAGES, ventaDeFacturaEmitida } from "@/lib/factura/server/guards";
import { enExclusivaDeOrigen, type Actor } from "@/lib/contabilidad/server/asientos";
import { asientosVigentesDeVentas, borrarAsientosDeVenta, CAMPOS_CONTABLES_VENTA, contableDeVenta, editarVentaConAsiento, VENTAS_EDICION_MESSAGES } from "@/lib/contabilidad/server/ventas-edicion";
import { camposAsignacionCompra, compraConAsientoVigente, COMPRAS_IMPORTACION_MESSAGES } from "@/lib/contabilidad/server/compras-importacion";
import { cargarContextoContableVentas } from "@/lib/contabilidad/server/ventas-importacion";
import { EDICION_KEYS, type Contexto, type Dato, type Ediciones, type Ref } from "../types";
import { loadImportContext } from "./context";
import { validarEdicion } from "./service";

/**
 * Listas, edición y borrado de comprobantes de Ventas y Compras (Admin). Los
 * importes y valores efectivos se calculan solo en código (lib/ventas-compras/listado.ts).
 */

export const PAGE_SIZE = 50;
/** Máximo de comprobantes en el rango de Fechas de una lista (por encima → 400, sin totales). */
export const MAX_FILAS_LISTA = 5000;
const RECORD_ID_RE = /^rec[A-Za-z0-9]{14}$/;
const MES_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const COMPROBANTE_MESSAGES = {
  noEncontrado: "No encontramos el comprobante. Puede que lo hayan borrado.",
  facturaEmitida: "Esta venta es de una factura emitida desde la app: no se puede borrar.",
  demasiados: "El período tiene más de 5.000 comprobantes. Elegí un rango de fechas más corto.",
  filtro: "El filtro no es válido.",
  validacion: (motivo: string) => `Revisá los datos: ${motivo}`,
  formato: "Los datos no tienen el formato esperado.",
  error: "Ocurrió un error. Probá de nuevo.",
} as const;

/**
 * Claves que acepta la edición (allowlist de toRawValues: una clave que no está se IGNORA, como siempre).
 * Ventas no tiene socio; desde CC-F6-04c sí las cuentas (`cuenta` = «Categoría cuenta», `cuentaOt`):
 * cambiarlas regenera el asiento. Desde CC-F6-04d Ventas tampoco acepta `categoria`: la Categoría vieja
 * es de solo lectura en Ventas (también por la API). Compras, sin cuentas y con su Categoría.
 */
export const COMPROBANTE_INPUT_KEYS: Record<Kind, readonly string[]> = {
  ventas: EDICION_KEYS.filter((k) => k !== "socio" && k !== "categoria" && k !== "formaDePago" && k !== "asignacion"),
  // CC-F6-05b: Compras acepta «asignacion» (escribe Asignación e Imputar a socio, coherentes). Las cuentas, la
  // Forma de pago, el Proyecto y la UN de una Compra con asiento son de CC-F6-05c (ver GUARDA_ASIENTO_COMPRAS_05B).
  compras: EDICION_KEYS.filter((k) => k !== "cuenta" && k !== "cuentaOt" && k !== "formaDePago"),
};

const fail = (status: 400 | 404 | 409 | 500 | 503, error: string): ServiceResult<never> => ({ ok: false, status, error });
const first = (v: unknown): string | null => (Array.isArray(v) && typeof v[0] === "string" ? v[0] : null);

function readFieldIds(kind: Kind): string[] {
  const F = TABLES[kind].fields as Record<string, string>;
  const extra = ["claveArca", "tipoComprobante", "mesDevengado", "proyecto", "unidadNegocio", "categoria", "observaciones", ...(kind === "compras" ? ["socio", "proveedor"] : ["cliente", "comprobantesEmitidos"])];
  // Ventas (CC-F6-04c): también lo contable (cuentas y asientos), por el módulo de contabilidad.
  return [...new Set([...COLUMNS[kind].map((c) => F[c.key]), ...extra.map((k) => F[k]), ...(kind === "ventas" ? CAMPOS_CONTABLES_VENTA : [])])];
}

/** Registro de Airtable (por ID de campo) → ComprobanteGuardado (por clave). */
export function toGuardado(kind: Kind, rec: { id: string; fields: Fields }): ComprobanteGuardado {
  const F = TABLES[kind].fields as Record<string, string>;
  const f = rec.fields;
  const datos: Record<string, Dato> = {};
  for (const col of COLUMNS[kind]) {
    const v = f[F[col.key]];
    datos[col.key] = typeof v === "number" || typeof v === "string" ? v : null;
  }
  return {
    id: rec.id,
    clave: typeof f[F.claveArca] === "string" ? (f[F.claveArca] as string) : "",
    datos,
    tipoComprobanteId: first(f[F.tipoComprobante]),
    mesDevengado: typeof f[F.mesDevengado] === "string" ? (f[F.mesDevengado] as string) : null,
    proyecto: first(f[F.proyecto]),
    unidadNegocio: first(f[F.unidadNegocio]),
    categoria: first(f[F.categoria]),
    socio: kind === "compras" ? first(f[F.socio]) : null,
    observaciones: typeof f[F.observaciones] === "string" ? (f[F.observaciones] as string) : "",
    proveedor: kind === "compras" ? first(f[F.proveedor]) : null,
  };
}

/** Fecha dentro de [desde, hasta]: AND({fecha}, IS_AFTER(…, desde − 1), IS_BEFORE(…, hasta + 1)). Se vuelve a filtrar en código. */
function fechaFormula(kind: Kind, range: DateRange) {
  const f = field(TABLES[kind].fields.fecha);
  return and(f, formula`IS_AFTER(${f}, ${addDays(range.desde, -1)})`, formula`IS_BEFORE(${f}, ${addDays(range.hasta, 1)})`);
}

export interface ListadoQuery extends FiltrosListado {
  desde?: string | null;
  hasta?: string | null;
  pagina?: number | null;
}

export interface ListadoData {
  range: DateRange;
  filas: FilaListado[];
  /** Cantidad de filas del conjunto filtrado (no solo la página). */
  cantidad: number;
  pagina: number;
  paginas: number;
  /** Totales del conjunto filtrado completo (centavos). */
  totales: Totales;
  opciones: {
    contrapartes: Ref[];
    contexto: Contexto;
  };
}

interface Loaded {
  ctx: Contexto;
  refs: RefsListado;
  contrapartes: Ref[];
}

async function loadRefs(kind: Kind): Promise<Loaded> {
  const loaded = await loadImportContext(kind, { claves: false });
  return {
    ctx: loaded.ctx,
    refs: { tipos: loaded.byId.tipos, clientesPorCuit: loaded.refs.clientesPorCuit, proveedores: loaded.byId.proveedores },
    contrapartes: loaded.contrapartes,
  };
}

/** Valida los filtros de la URL. Sin fechas → año actual (por Fecha). */
function parseQuery(kind: Kind, q: ListadoQuery, now: Date): { range: DateRange; filtros: FiltrosListado; pagina: number } | { error: string } {
  const today = todayInBuenosAires(now);
  const resolved = !q.desde && !q.hasta ? { range: shortcutRange("anioActual", today) } : resolveRange(q.desde ?? null, q.hasta ?? null, today);
  if ("error" in resolved) return resolved;
  for (const m of [q.mesDesde, q.mesHasta]) if (m && !MES_RE.test(m)) return { error: COMPROBANTE_MESSAGES.filtro };
  if (q.mesDesde && q.mesHasta && q.mesDesde > q.mesHasta) return { error: COMPROBANTE_MESSAGES.filtro };
  for (const id of [q.contraparte, q.categoria]) if (id && !RECORD_ID_RE.test(id)) return { error: COMPROBANTE_MESSAGES.filtro };
  if (q.proyecto && q.proyecto !== SIN_PROYECTO && !RECORD_ID_RE.test(q.proyecto)) return { error: COMPROBANTE_MESSAGES.filtro };
  if (q.control && !CONTROL_FILTROS[kind].some((c) => c.value === q.control)) return { error: COMPROBANTE_MESSAGES.filtro };
  const pagina = q.pagina ?? 1;
  if (!Number.isInteger(pagina) || pagina < 1) return { error: COMPROBANTE_MESSAGES.filtro };
  return {
    range: resolved.range,
    filtros: { mesDesde: q.mesDesde, mesHasta: q.mesHasta, contraparte: q.contraparte, proyecto: q.proyecto, categoria: q.categoria, control: q.control },
    pagina,
  };
}

/**
 * Lista filtrada. La Fecha se filtra en Airtable (y otra vez en código); el resto
 * (valores efectivos) en código. Los totales cubren todo el conjunto filtrado.
 */
export async function listComprobantes(kind: Kind, q: ListadoQuery, now = new Date()): Promise<ServiceResult<ListadoData>> {
  const parsed = parseQuery(kind, q, now);
  if ("error" in parsed) return fail(400, parsed.error);
  const { range, filtros, pagina } = parsed;
  const [loaded, records, contable] = await Promise.all([
    loadRefs(kind),
    getAirtableClient().list(TABLES[kind].id, { fields: readFieldIds(kind), filterByFormula: fechaFormula(kind, range) }),
    kind === "ventas" ? cargarContextoContableVentas() : null,
  ]);
  if (contable) loaded.ctx.contable = contable;
  const enRango = records
    .map((r) => toGuardado(kind, r))
    .filter((c) => typeof c.datos.fecha === "string" && c.datos.fecha >= range.desde && c.datos.fecha <= range.hasta);
  if (enRango.length > MAX_FILAS_LISTA) return fail(400, COMPROBANTE_MESSAGES.demasiados);
  const filas = ordenar(filtrar(enRango.map((c) => evaluarComprobante(kind, c, loaded.refs, loaded.ctx)), filtros));
  const paginas = Math.max(1, Math.ceil(filas.length / PAGE_SIZE));
  const page = Math.min(pagina, paginas);
  const enPagina = filas.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  if (kind === "ventas") await agregarContable(enPagina, records, enRango, loaded);
  return {
    ok: true,
    data: {
      range,
      filas: enPagina,
      cantidad: filas.length,
      pagina: page,
      paginas,
      totales: totalizar(filas),
      opciones: { contrapartes: loaded.contrapartes, contexto: loaded.ctx },
    },
  };
}

/**
 * Ventas (CC-F6-04c, Admin): lo contable de cada fila de la página — cuentas guardadas, el asiento
 * Vigente (para «Ver asiento») y lo que el formulario necesita para correr el mismo Control.
 */
async function agregarContable(filas: FilaListado[], records: readonly { id: string; fields: Fields }[], guardados: readonly ComprobanteGuardado[], loaded: Loaded): Promise<void> {
  const porId = new Map(records.map((r) => [r.id, contableDeVenta(r.fields)]));
  const vigentes = await asientosVigentesDeVentas(filas.map((f) => ({ id: f.id, vinculados: porId.get(f.id)?.vinculados ?? [] })));
  const guardadoPorId = new Map(guardados.map((g) => [g.id, g]));
  for (const f of filas) {
    const c = porId.get(f.id);
    const g = guardadoPorId.get(f.id);
    if (!c || !g) continue;
    const { fila } = aFila("ventas", g, loaded.refs);
    const emitidos = records.find((r) => r.id === f.id)?.fields[TABLES.ventas.fields.comprobantesEmitidos];
    const facturaA = Array.isArray(emitidos) && emitidos.length > 0;
    f.contable = { cuenta: c.cuenta, cuentaOt: c.cuentaOt, asiento: vigentes.get(f.id) ?? null, signo: fila.signo, importes: fila.importes, clientePorCuit: fila.clientePorCuit, facturaA };
  }
}

// ── Edición ─────────────────────────────────────────────────────────────────

/**
 * Edita los campos editables (Mes devengado, Proyecto, UN, Categoría, Observaciones;
 * Compras también Imputar a socio; Ventas también las cuentas). Se escriben SOLO las claves que
 * vinieron ("" vacía el campo y vuelve el valor por defecto); las demás quedan como están en la base.
 * Ventas: además se recalcula y escribe el link de Cliente con la regla efectiva,
 * sobre lo guardado con lo enviado encima; y si cambia algo del asiento (cuentas, Proyecto, UN o
 * Cliente) se regenera, bajo el candado del origen (CC-F6-04c, `editarVentaConAsiento`). Nunca se
 * escriben columnas ARCA ni campos calculados. Compras: dos ediciones del mismo campo a la vez, gana la última.
 * `actor`: quien edita («Creado por» del asiento nuevo).
 */
export async function updateComprobante(kind: Kind, id: string, raw: RawValues, actor: Actor): Promise<ServiceResult<{ id: string; fila: FilaListado }>> {
  if (!RECORD_ID_RE.test(id)) return fail(404, COMPROBANTE_MESSAGES.noEncontrado);
  // Ventas (CC-F6-04c) y Compras (CC-F6-05b): bajo el candado del origen del motor, así una edición no se
  // cruza con la reparación de su asiento en esta instancia.
  return enExclusivaDeOrigen({ tabla: kind, id }, () => actualizar(kind, id, raw, actor));
}

/**
 * Guarda TEMPORAL de CC-F6-05b — remove in CC-F6-05c (edición y borrado de Compras con regeneración del
 * asiento). Con un asiento Vigente, una Compra no cambia lo que va en su asiento: estas claves (si vienen) y
 * un Proyecto o UN distintos de los guardados → 409; borrarla → 409. La Asignación, el Mes devengado y las
 * Observaciones siguen editables (no van en el asiento). Sin poder leer el asiento → 503 (fail-closed).
 */
export const GUARDA_ASIENTO_COMPRAS_05B = Object.freeze({
  clavesDelAsiento: Object.freeze(["cuenta", "cuentaOt", "formaDePago", "proveedor"] as const),
  vinculosDelAsiento: Object.freeze(["proyecto", "unidadNegocio"] as const),
});

/**
 * Las claves que el PATCH le pasa al servicio: las editables y, en Compras, las de la guarda temporal (que
 * nunca se escriben: con asiento Vigente → 409; sin asiento se ignoran, como siempre). Remove in CC-F6-05c.
 */
export const clavesDePatch = (kind: Kind): readonly string[] =>
  kind === "compras" ? [...COMPROBANTE_INPUT_KEYS.compras, ...GUARDA_ASIENTO_COMPRAS_05B.clavesDelAsiento] : COMPROBANTE_INPUT_KEYS.ventas;

async function actualizar(kind: Kind, id: string, raw: RawValues, actor: Actor): Promise<ServiceResult<{ id: string; fila: FilaListado }>> {
  const F = TABLES[kind].fields as Record<string, string>;
  const record = await getAirtableClient().get(TABLES[kind].id, id, { fields: readFieldIds(kind) });
  if (!record) return fail(404, COMPROBANTE_MESSAGES.noEncontrado);
  const stored = toGuardado(kind, record);
  const antes = kind === "ventas" ? contableDeVenta(record.fields) : null;

  const submitted: Ediciones = {};
  for (const key of COMPROBANTE_INPUT_KEYS[kind]) {
    if (!(key in raw)) continue;
    const v = raw[key];
    if (typeof v !== "string") return fail(400, COMPROBANTE_MESSAGES.formato);
    submitted[key as keyof Ediciones] = v.trim();
  }
  // Una cuenta igual a la guardada no es un cambio (así guardar solo Observaciones no exige que la cuenta
  // guardada siga siendo válida; si cambia otra cosa del asiento, el Control la revisa igual).
  if (antes && submitted.cuenta === (antes.cuenta ?? "")) delete submitted.cuenta;
  if (antes && submitted.cuentaOt === (antes.cuentaOt ?? "")) delete submitted.cuentaOt;
  if (kind === "compras") {
    // GUARDA_ASIENTO_COMPRAS_05B (remove in CC-F6-05c).
    const G = GUARDA_ASIENTO_COMPRAS_05B;
    const tocaAsiento =
      G.clavesDelAsiento.some((k) => k in raw) || G.vinculosDelAsiento.some((k) => k in submitted && (submitted[k] || null) !== (stored[k] ?? null));
    if (tocaAsiento) {
      const vigente = await compraConAsientoVigente(id);
      if (vigente === null) return fail(503, COMPRAS_IMPORTACION_MESSAGES.asientoNoVerificado);
      if (vigente) return fail(409, COMPRAS_IMPORTACION_MESSAGES.edicionConAsiento);
    }
  }

  const loaded = await loadRefs(kind);
  if (antes && (antes.cuenta || submitted.cuenta)) loaded.ctx.contable = await cargarContextoContableVentas();
  const motivo = validarEdicion(kind, submitted, loaded.ctx, stored.proyecto);
  if (motivo) return fail(400, COMPROBANTE_MESSAGES.validacion(motivo));

  const has = (k: keyof Ediciones) => k in submitted;
  const fields: Fields = {};
  if (has("mesDevengado")) fields[F.mesDevengado] = submitted.mesDevengado ? `${submitted.mesDevengado}-01` : null;
  if (has("proyecto")) fields[F.proyecto] = submitted.proyecto ? [submitted.proyecto] : [];
  if (has("unidadNegocio")) fields[F.unidadNegocio] = submitted.unidadNegocio ? [submitted.unidadNegocio] : [];
  if (has("categoria")) fields[F.categoria] = submitted.categoria ? [submitted.categoria] : [];
  if (has("observaciones")) fields[F.observaciones] = submitted.observaciones ? submitted.observaciones : null;
  // Compras (CC-F6-05b): Asignación e «Imputar a socio» (legado) siempre coherentes.
  let socioNuevo: string | null | undefined;
  if (kind === "compras" && (has("asignacion") || has("socio"))) {
    const a = await camposAsignacionCompra({ asignacion: submitted.asignacion, socio: submitted.socio });
    if ("error" in a) return fail(400, COMPROBANTE_MESSAGES.validacion(a.error));
    Object.assign(fields, a.campos);
    const link = a.campos[F.socio];
    socioNuevo = Array.isArray(link) ? ((link[0] as string | undefined) ?? null) : undefined;
  }

  // Lo guardado con lo enviado encima (para el Cliente efectivo y la respuesta).
  const next: ComprobanteGuardado = {
    ...stored,
    ...(has("mesDevengado") ? { mesDevengado: submitted.mesDevengado ? `${submitted.mesDevengado}-01` : null } : {}),
    ...(has("proyecto") ? { proyecto: submitted.proyecto || null } : {}),
    ...(has("unidadNegocio") ? { unidadNegocio: submitted.unidadNegocio || null } : {}),
    ...(has("categoria") ? { categoria: submitted.categoria || null } : {}),
    ...(has("observaciones") ? { observaciones: submitted.observaciones ?? "" } : {}),
    ...(socioNuevo !== undefined ? { socio: socioNuevo } : {}),
  };
  if (kind === "ventas") {
    // Cliente: regla efectiva (proyecto → CUIT único → ninguno), recalculada al guardar.
    const { fila, ed } = aFila(kind, next, loaded.refs);
    const ev = evaluar(kind, fila, ed, loaded.ctx);
    fields[F.cliente] = ev.cliente ? [ev.cliente.id] : [];
    const bad = invalidFieldIds(TABLES[kind].id, fields);
    if (bad.length > 0) {
      console.error("[comprobantes] Payload inválido (bug del servidor)", { tabla: kind, campos: bad });
      return fail(500, COMPROBANTE_MESSAGES.error);
    }
    // ¿Cambia algo que va en el asiento? Proyecto y UN efectivos (los de `evaluar`) y el Cliente guardado.
    const previo = aFila(kind, stored, loaded.refs);
    const evAntes = evaluar(kind, previo.fila, previo.ed, loaded.ctx);
    const cambiaVinculos =
      (evAntes.proyecto?.id ?? null) !== (ev.proyecto?.id ?? null) || evAntes.unidadNegocio !== ev.unidadNegocio || first(record.fields[F.cliente]) !== (ev.cliente?.id ?? null);
    const r = await editarVentaConAsiento({
      ventaId: id,
      campos: fields,
      previos: previousOf(fields, record.fields),
      antes: antes!,
      cuenta: has("cuenta") ? submitted.cuenta : undefined,
      cuentaOt: has("cuentaOt") ? submitted.cuentaOt : undefined,
      cambiaVinculos,
      fila,
      ed,
      ev,
      contable: loaded.ctx.contable ?? null,
      actor,
    });
    if (!r.ok) return fail(r.status, r.error);
    return { ok: true, data: { id, fila: evaluarComprobante(kind, next, loaded.refs, loaded.ctx) } };
  }
  if (Object.keys(fields).length === 0) return { ok: true, data: { id, fila: evaluarComprobante(kind, next, loaded.refs, loaded.ctx) } };
  const bad = invalidFieldIds(TABLES[kind].id, fields);
  if (bad.length > 0) {
    console.error("[comprobantes] Payload inválido (bug del servidor)", { tabla: kind, campos: bad });
    return fail(500, COMPROBANTE_MESSAGES.error);
  }
  await getAirtableClient().update(TABLES[kind].id, [{ id, fields }], { returnFields: [] });
  return { ok: true, data: { id, fila: evaluarComprobante(kind, next, loaded.refs, loaded.ctx) } };
}

// ── Borrado ─────────────────────────────────────────────────────────────────

/**
 * Borra un comprobante. Un proveedor creado por una importación queda. Ventas (CC-F6-04c), bajo el
 * candado del origen: primero las guardas de factura emitida (sin tocar nada), después el asiento por el
 * motor (`borrarAsientosDeVenta`; si no se confirma, la Venta no se borra) y recién entonces la Venta,
 * verificada por ID. Nunca la Venta primero.
 */
export async function deleteComprobante(kind: Kind, id: string): Promise<ServiceResult<{ id: string }>> {
  if (!RECORD_ID_RE.test(id)) return fail(404, COMPROBANTE_MESSAGES.noEncontrado);
  return enExclusivaDeOrigen({ tabla: kind, id }, () => borrarComprobante(kind, id));
}

async function borrarComprobante(kind: Kind, id: string): Promise<ServiceResult<{ id: string }>> {
  const fields = kind === "ventas" ? [TABLES.ventas.fields.claveArca, TABLES.ventas.fields.comprobantesEmitidos] : [TABLES[kind].fields.claveArca];
  const record = await getAirtableClient().get(TABLES[kind].id, id, { fields });
  if (!record) return fail(404, COMPROBANTE_MESSAGES.noEncontrado);
  // CC-F5-10: una venta registrada desde una factura emitida no se borra.
  const emitidos = kind === "ventas" ? record.fields[TABLES.ventas.fields.comprobantesEmitidos] : undefined;
  if (Array.isArray(emitidos) && emitidos.length > 0) return fail(409, COMPROBANTE_MESSAGES.facturaEmitida);
  // CC-F5-12: también si un comprobante Producción + Autorizada tiene su Clave ARCA (el link puede no
  // existir todavía). Fail-closed: sin poder leer, no se borra.
  if (kind === "ventas") {
    const clave = typeof record.fields[TABLES.ventas.fields.claveArca] === "string" ? (record.fields[TABLES.ventas.fields.claveArca] as string) : "";
    try {
      if (await ventaDeFacturaEmitida(clave)) return fail(409, COMPROBANTE_MESSAGES.facturaEmitida);
    } catch {
      console.error("[comprobantes] No se pudo verificar Comprobantes emitidos antes de borrar", { id });
      return fail(503, GUARD_MESSAGES.noVerificado);
    }
    // CC-F6-04c: el asiento primero, por el motor. Si no se confirma, la Venta queda como estaba.
    const asientos = await borrarAsientosDeVenta(id);
    if (!asientos.ok) return fail(asientos.status, asientos.error);
    let quedan: string[];
    try {
      injectFault("borrar:ventas:venta");
      quedan = await new Compensation().discardVerified(TABLES.ventas.id, [id], TABLES.ventas.fields.claveArca);
    } catch {
      quedan = [id];
    }
    if (quedan.length > 0) {
      console.error("[comprobantes] ventas: no se pudo borrar la venta", { venta: id, asientosBorrados: asientos.borrados });
      return fail(500, asientos.borrados.length > 0 ? VENTAS_EDICION_MESSAGES.ventaNoBorrada : COMPROBANTE_MESSAGES.error);
    }
    return { ok: true, data: { id } };
  }
  // GUARDA_ASIENTO_COMPRAS_05B (remove in CC-F6-05c): una Compra con asiento Vigente no se borra.
  const vigente = await compraConAsientoVigente(id);
  if (vigente === null) return fail(503, COMPRAS_IMPORTACION_MESSAGES.asientoNoVerificado);
  if (vigente) return fail(409, COMPRAS_IMPORTACION_MESSAGES.borradoConAsiento);
  await getAirtableClient().delete(TABLES[kind].id, [id]);
  return { ok: true, data: { id } };
}
