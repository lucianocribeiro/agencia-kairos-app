import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import { injectFault } from "@/lib/abm/server/fault-injection";
import type { Evaluacion } from "@/lib/ventas-compras/rules";
import type { Ediciones, FilaBase } from "@/lib/ventas-compras/types";

import type { Linea } from "../asientos";
import { compararLineas, type LineaGuardada } from "../verificar-ventas";
import { controlVenta, type ContextoContableVentas } from "../ventas-importacion";
import { borrarAsientoDeOrigen, guardarAsiento, leerAsientosDeOrigen, leerPorIds, regenerarAsiento, type Actor, type Deps, type OrigenRef, type ResultadoAsiento } from "./asientos";

/**
 * Edición y borrado de una Venta con su asiento (CC-F6-04c), la parte contable. La usa
 * `lib/ventas-compras/server/comprobantes.ts`, que no nombra campos contables: «Categoría cuenta»,
 * «Cuenta Otros Tributos» y el inverso «Asientos» de Ventas se leen y escriben solo desde acá.
 *
 * ORDEN DE ESCRITURA DE UNA EDICIÓN (decisión de CC-F6-04c): primero la Venta, después el asiento.
 * - La Venta es UN registro: se escribe y se verifica releyéndolo; volverla atrás es otro PATCH verificado.
 * - El asiento lo cambia el motor (`regenerarAsiento`, o `guardarAsiento` si todavía no tiene): si falla,
 *   el motor deja el asiento anterior Vigente (o lo restaura), así que volver la Venta a sus datos
 *   anteriores deja todo como estaba. Al revés (asiento primero) deshacer exigiría OTRA regeneración
 *   (el anterior ya se borró), mucho más frágil.
 * - Si la Venta no se puede volver atrás → 500 con el ID: la Venta quedó con los cambios y el asiento
 *   viejo, y `setup:asientos --verify` lo marca (el asiento no coincide con la Venta). Nunca OK con una
 *   Venta y un asiento que no coinciden.
 * Todo corre bajo el candado del origen (`enExclusivaDeOrigen`, en comprobantes.ts): el motor es
 * reentrante para la misma cadena, así que la edición entera es una sola sección exclusiva por instancia.
 */

const V = TABLES.ventas;
const A = TABLES.asientos;
const L = TABLES.lineasAsiento;

export const VENTAS_EDICION_MESSAGES = {
  asientoInvalido: (control: string) => `No se puede registrar el asiento de esta venta: ${control.replace(/\.$/, "")}.`,
  sinCuenta: "Esta venta ya tiene cuenta contable: elegí una cuenta (no puede quedar vacía).",
  sinOtrosTributos: "Esta venta no tiene Otros Tributos: no lleva cuenta de Otros Tributos.",
  otSinCuenta: "Elegí primero la cuenta de la venta (Categoría).",
  ventaNoGuardada: "No se pudo guardar el cambio. La venta y su asiento quedaron como estaban; probá de nuevo.",
  asientoNoRegenerado: (motivo: string) => `No se pudo registrar el asiento: ${motivo} La venta volvió a sus datos anteriores.`,
  inconsistente: (ventaId: string) =>
    `La venta quedó con los cambios pero su asiento no se pudo actualizar ni se pudo volver atrás. Avisá a un administrador (venta ${ventaId}): lo marca la verificación de asientos.`,
  asientoNoBorrado: (motivo: string) => `No se pudo borrar el asiento de la venta: ${motivo} La venta no se borró.`,
  ventaNoBorrada:
    "Se borró el asiento contable pero no se pudo borrar la venta: quedó como «Falta asiento». Volvé a intentar el borrado o reimportá el archivo para registrar su asiento de nuevo.",
} as const;

/** IDs de campo contables que la lista y la edición de Ventas leen junto con el resto (Admin). */
export const CAMPOS_CONTABLES_VENTA: readonly string[] = [V.fields.categoriaCuenta, V.fields.cuentaOtrosTributos, V.fields.asientos];

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Lo contable guardado en una Venta (de un registro leído con `CAMPOS_CONTABLES_VENTA`). */
export interface ContableVenta {
  cuenta: string | null;
  cuentaOt: string | null;
  /** IDs de los asientos que la vinculan (cualquier Estado). */
  vinculados: string[];
}

export function contableDeVenta(fields: Fields): ContableVenta {
  return { cuenta: ids(fields[V.fields.categoriaCuenta])[0] ?? null, cuentaOt: ids(fields[V.fields.cuentaOtrosTributos])[0] ?? null, vinculados: ids(fields[V.fields.asientos]) };
}

/**
 * El asiento Vigente de cada Venta (para «Ver asiento» de la lista, Admin): lee por ID los asientos
 * vinculados y se queda con el Vigente que además vincula a la Venta. LANZA si no se puede leer.
 */
export async function asientosVigentesDeVentas(ventas: readonly { id: string; vinculados: readonly string[] }[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const todos = [...new Set(ventas.flatMap((v) => v.vinculados))];
  if (todos.length === 0) return out;
  const leidos = await leerPorIds(A.id, todos, [A.fields.estado, A.fields.venta]);
  const vigentes = leidos.filter((a) => a.fields[A.fields.estado] === "Vigente");
  for (const v of ventas) {
    const a = vigentes.find((x) => v.vinculados.includes(x.id) && ids(x.fields[A.fields.venta]).includes(v.id));
    if (a) out.set(v.id, a.id);
  }
  return out;
}

/**
 * CC-F6-04d: lo contable de Ventas por ID — su «Categoría cuenta» y su asiento Vigente (o null). Una
 * Venta que no existe no está en el mapa. La usa la Factura A (Completar registro y la pantalla de
 * facturas, que no puede nombrar campos contables). LANZA si no se puede leer.
 */
export async function contableDeVentasPorId(ventaIds: readonly string[]): Promise<Map<string, { cuenta: string | null; vigente: string | null }>> {
  const out = new Map<string, { cuenta: string | null; vigente: string | null }>();
  const unicos = [...new Set(ventaIds)];
  if (unicos.length === 0) return out;
  const leidas = (await leerPorIds(V.id, unicos, CAMPOS_CONTABLES_VENTA)).filter((r) => unicos.includes(r.id));
  const contables = leidas.map((r) => ({ id: r.id, ...contableDeVenta(r.fields) }));
  const vigentes = await asientosVigentesDeVentas(contables);
  for (const c of contables) out.set(c.id, { cuenta: c.cuenta, vigente: vigentes.get(c.id) ?? null });
  return out;
}

// ── Escritura verificada de la Venta ─────────────────────────────────────────

/** Link → IDs ordenados; vacío / null / ausente → null; el resto, como texto. */
function normal(v: unknown): string | null {
  if (Array.isArray(v)) return v.length === 0 ? null : JSON.stringify([...v].map(String).sort());
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}

/** ¿El registro releído tiene exactamente lo que se mandó (cada clave)? */
const coincide = (enviado: Fields, leido: Fields) => Object.keys(enviado).every((k) => normal(enviado[k]) === normal(leido[k]));

/**
 * PATCH de la Venta y relectura por ID: OK solo si quedó exactamente lo que se mandó. Un PATCH que
 * responde error se resuelve releyendo (pudo aplicarse igual); un intento más si no quedó. Nunca lanza.
 */
async function escribirVenta(id: string, fields: Fields): Promise<boolean> {
  const client = getAirtableClient();
  for (let intento = 0; intento < 2; intento++) {
    try {
      await client.update(V.id, [{ id, fields }], { returnFields: [] });
    } catch {
      // se decide releyendo
    }
    try {
      const r = await client.get(V.id, id, { fields: Object.keys(fields) });
      if (!r) return false;
      if (coincide(fields, r.fields)) return true;
    } catch {
      // ilegible: otro intento
    }
  }
  return false;
}

// ── ¿El asiento está al día? ─────────────────────────────────────────────────

const uno = (v: unknown) => ids(v)[0] ?? null;
const numero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Estado del asiento de una Venta frente a lo que su Venta pide: «alDia» (un Vigente con exactamente
 * esas líneas), «falta» (ningún Vigente: «Falta asiento») o «distinto» (otras líneas, o más de un
 * Vigente). Con la misma comparación que `--verify` (`compararLineas`). LANZA si no se puede leer.
 */
async function estadoDelAsiento(ref: OrigenRef, esperadas: readonly Linea[]): Promise<"alDia" | "falta" | "distinto" | "sinOrigen"> {
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return "sinOrigen";
  const vigentes = existentes.filter((a) => a.estado === "Vigente");
  if (vigentes.length === 0) return "falta";
  if (vigentes.length > 1) return "distinto";
  const F = L.fields;
  const leidas = vigentes[0].lineas.length === 0 ? [] : await leerPorIds(L.id, vigentes[0].lineas, [F.asiento, F.orden, F.cuenta, F.debe, F.haber, F.monedaOriginal, F.importeMonedaOriginal, F.tc, F.unidadNegocio, F.proyecto, F.cliente, F.proveedor]);
  const guardadas: LineaGuardada[] = leidas
    .filter((r) => ids(r.fields[F.asiento]).includes(vigentes[0].id))
    .map((r) => ({
      orden: numero(r.fields[F.orden]),
      cuenta: uno(r.fields[F.cuenta]),
      debe: numero(r.fields[F.debe]),
      haber: numero(r.fields[F.haber]),
      monedaOriginal: typeof r.fields[F.monedaOriginal] === "string" ? (r.fields[F.monedaOriginal] as string) : null,
      importeOriginal: numero(r.fields[F.importeMonedaOriginal]),
      tc: numero(r.fields[F.tc]),
      unidadNegocio: uno(r.fields[F.unidadNegocio]),
      proyecto: uno(r.fields[F.proyecto]),
      cliente: uno(r.fields[F.cliente]),
      proveedor: uno(r.fields[F.proveedor]),
    }));
  return compararLineas(esperadas, guardadas).length === 0 ? "alDia" : "distinto";
}

// ── Edición ─────────────────────────────────────────────────────────────────

export interface EdicionVenta {
  ventaId: string;
  /** Campos NO contables a escribir (los arma comprobantes.ts) y sus valores actuales, mismas claves. */
  campos: Fields;
  previos: Fields;
  /** Lo contable guardado antes de la edición. */
  antes: ContableVenta;
  /** Cuentas pedidas (`undefined` = no vino en el pedido; "" = vaciar). */
  cuenta: string | undefined;
  cuentaOt: string | undefined;
  /** ¿Cambia el Proyecto, la UN o el Cliente efectivo? (los decide comprobantes.ts con `evaluar`). */
  cambiaVinculos: boolean;
  /** La Venta después de la edición (fila de la importación + ediciones + `evaluar`). */
  fila: FilaBase;
  ed: Ediciones;
  ev: Evaluacion;
  /** El Plan de cuentas y la cuenta por defecto; null solo si la Venta no tiene ni recibe cuenta. */
  contable: ContextoContableVentas | null;
  actor: Actor;
}

export type ResultadoEdicionVenta =
  | { ok: true; asiento: "ninguno" | "creado" | "regenerado" }
  | { ok: false; status: 400 | 404 | 409 | 500 | 503; error: string };

/** Las cuentas efectivas después de la edición, o el 400. */
function cuentasDespues(e: EdicionVenta): { cuenta: string | null; cuentaOt: string | null } | { error: string } {
  const M = VENTAS_EDICION_MESSAGES;
  const cuenta = e.cuenta === undefined ? e.antes.cuenta : e.cuenta || null;
  if (e.antes.cuenta && !cuenta) return { error: M.sinCuenta };
  const otros = e.fila.importes.otros !== 0;
  if (!otros && e.cuentaOt) return { error: M.sinOtrosTributos };
  const cuentaOt = otros ? (e.cuentaOt === undefined ? e.antes.cuentaOt : e.cuentaOt || null) : null;
  if (!cuenta && e.cuentaOt) return { error: M.otSinCuenta };
  return { cuenta, cuentaOt };
}

/**
 * Edita una Venta. Regla (CC-F6-04c):
 * - sin «Categoría cuenta» antes ni después (Venta vieja): se escribe como siempre, sin asiento;
 * - con cuenta, si cambia la cuenta, la de Otros Tributos, el Proyecto, la UN o el Cliente efectivo: se
 *   arma el asiento nuevo con `controlVenta` (los mismos Controles de la importación, que corre
 *   `armarAsientoVenta` y `validarAsiento`) ANTES de escribir (error → 400, nada escrito); después Venta
 *   (verificada) y asiento (regenerar, o crear si no tenía: así una Venta vieja recibe su primer asiento
 *   al elegirle la cuenta, y una «Falta asiento» se repara); si el asiento falla, la Venta vuelve atrás;
 * - Mes devengado y Observaciones (o la Categoría vieja) solos: se escriben sin tocar el asiento si está al
 *   día; si no lo está (falta, o quedó distinto por una edición a medias), guardar lo repara (regenera o crea).
 * El llamador sostiene el candado del origen. `antes(paso)`: puntos de falla para tests.
 */
export async function editarVentaConAsiento(e: EdicionVenta, opciones: { deps?: Deps; antes?: (paso: "asiento") => void } = {}): Promise<ResultadoEdicionVenta> {
  const M = VENTAS_EDICION_MESSAGES;
  const F = V.fields;
  const cuentas = cuentasDespues(e);
  if ("error" in cuentas) return { ok: false, status: 400, error: cuentas.error };
  const { cuenta, cuentaOt } = cuentas;
  const cambiaCuentas = cuenta !== e.antes.cuenta || cuentaOt !== (e.fila.importes.otros !== 0 ? e.antes.cuentaOt : null);
  const camposContables: Fields = { [F.categoriaCuenta]: cuenta ? [cuenta] : [], [F.cuentaOtrosTributos]: cuentaOt ? [cuentaOt] : [] };

  const ref: OrigenRef = { tabla: "ventas", id: e.ventaId };
  const sinAsiento = async (): Promise<ResultadoEdicionVenta> => {
    if (Object.keys(e.campos).length > 0) await getAirtableClient().update(V.id, [{ id: e.ventaId, fields: e.campos }], { returnFields: [] });
    return { ok: true, asiento: "ninguno" };
  };
  // Venta vieja (sin cuenta antes ni después): como siempre, sin asiento.
  if (!cuenta) return sinAsiento();
  if (!e.contable) return { ok: false, status: 500, error: "Ocurrió un error. Probá de nuevo." };
  const control = controlVenta(e.fila, { ...e.ed, cuenta, cuentaOt: cuentaOt ?? "" }, e.ev, e.contable);

  // Nada del asiento cambia (Mes devengado, Observaciones, Categoría vieja): un asiento al día NO se toca.
  // Si el asiento NO está al día (falta, o quedó distinto por una edición a medias), guardar lo repara.
  if (!cambiaCuentas && !e.cambiaVinculos) {
    if (!control.ok) return sinAsiento(); // la cuenta guardada ya no pasa los Controles: no se repara desde acá
    const estado = await estadoDelAsiento(ref, control.asiento.lineas);
    if (estado === "sinOrigen") return { ok: false, status: 404, error: "No encontramos el comprobante. Puede que lo hayan borrado." };
    if (estado === "alDia") return sinAsiento();
    console.error("[comprobantes] ventas: el asiento no estaba al día con la venta; se repara al guardar", { venta: e.ventaId, estado });
  }

  // 1. Validar todo antes de escribir: el asiento nuevo, con los mismos Controles que la importación.
  if (!control.ok) return { ok: false, status: 400, error: M.asientoInvalido(control.control) };
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return { ok: false, status: 404, error: "No encontramos el comprobante. Puede que lo hayan borrado." };
  const conVigente = existentes.some((a) => a.estado === "Vigente");

  // 2. La Venta, verificada. Si no quedó: se vuelve a lo anterior (verificado) y no se toca el asiento.
  const nuevos: Fields = { ...e.campos, ...camposContables };
  const previos: Fields = { ...e.previos, [F.categoriaCuenta]: e.antes.cuenta ? [e.antes.cuenta] : [], [F.cuentaOtrosTributos]: e.antes.cuentaOt ? [e.antes.cuentaOt] : [] };
  const volverAtras = async (status: 400 | 404 | 409 | 500 | 503, error: string): Promise<ResultadoEdicionVenta> => {
    if (await escribirVenta(e.ventaId, previos)) return { ok: false, status, error };
    console.error("[comprobantes] ventas: VENTA Y ASIENTO NO COINCIDEN (queda para --verify): no se pudo volver atrás la venta", { venta: e.ventaId });
    return { ok: false, status: 500, error: M.inconsistente(e.ventaId) };
  };
  if (!(await escribirVenta(e.ventaId, nuevos))) {
    console.error("[comprobantes] ventas: la edición de la venta no se pudo verificar; se vuelve atrás", { venta: e.ventaId });
    return volverAtras(503, M.ventaNoGuardada);
  }

  // 3. El asiento, por el motor: regenerar el Vigente, o crear el primero.
  const input = { ...control.asiento, vinculos: { venta: [e.ventaId], compra: [], tesoreria: [] } };
  let r: ResultadoAsiento<unknown>;
  try {
    opciones.antes?.("asiento");
    injectFault("edit:ventas:asiento");
  } catch {
    console.error("[comprobantes] ventas: falla inyectada antes del asiento; se vuelve atrás la venta", { venta: e.ventaId });
    return volverAtras(503, M.asientoNoRegenerado("falla inyectada."));
  }
  try {
    r = conVigente ? await regenerarAsiento(ref, input, e.actor, opciones.deps) : await guardarAsiento(input, e.actor, opciones.deps);
  } catch {
    r = { ok: false, status: 500, codigo: "incompleto", error: "error inesperado." };
  }
  if (r.ok) return { ok: true, asiento: conVigente ? "regenerado" : "creado" };
  console.error("[comprobantes] ventas: no se pudo registrar el asiento de la edición; se vuelve atrás la venta", { venta: e.ventaId, codigo: r.codigo });
  return volverAtras(r.status, M.asientoNoRegenerado(r.error));
}

// ── Borrado ─────────────────────────────────────────────────────────────────

/**
 * Antes de borrar una Venta: borra por el motor TODOS los asientos que la vinculan
 * (`borrarAsientoDeOrigen`: Anulado + desvincular, relectura, `borrarAsientosConfirmados`). Si el motor
 * no confirma → el error (la Venta no se borra). El llamador sostiene el candado del origen y corre
 * antes las guardas de factura emitida. Nunca borra la Venta.
 */
export async function borrarAsientosDeVenta(ventaId: string, deps?: Deps): Promise<{ ok: true; borrados: string[] } | { ok: false; status: 404 | 409 | 500 | 503; error: string }> {
  const ref: OrigenRef = { tabla: "ventas", id: ventaId };
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return { ok: false, status: 404, error: "No encontramos el comprobante. Puede que lo hayan borrado." };
  if (existentes.length === 0) return { ok: true, borrados: [] };
  const r = await borrarAsientoDeOrigen(ref, deps);
  if (!r.ok) {
    console.error("[comprobantes] ventas: no se pudo borrar el asiento; la venta no se borra", { venta: ventaId, codigo: r.codigo });
    return { ok: false, status: r.status === 400 ? 500 : r.status, error: VENTAS_EDICION_MESSAGES.asientoNoBorrado(r.error) };
  }
  return { ok: true, borrados: r.data.ids };
}
