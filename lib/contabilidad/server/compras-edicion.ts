import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";
import { injectFault } from "@/lib/abm/server/fault-injection";
import type { Contexto, Dato, Importes } from "@/lib/ventas-compras/types";

import { controlEdicionCompra } from "../compras-importacion";
import { borrarAsientoDeOrigen, guardarAsiento, leerAsientosDeOrigen, regenerarAsiento, type Actor, type Deps, type OrigenRef, type ResultadoAsiento } from "./asientos";
import { asientosVigentesDe, escribirVerificado, estadoDelAsiento, idsDe } from "./edicion-asientos";

/**
 * Edición y borrado de una Compra con su asiento (CC-F6-05c), la parte contable. Espejo de
 * `ventas-edicion.ts` (mismo orden de escritura y las mismas razones). La usa
 * `lib/ventas-compras/server/comprobantes.ts`, que no nombra campos contables: «Categoría cuenta», «Forma de
 * pago», «Cuenta Otros Tributos» y el inverso «Asientos» de Compras se leen y escriben solo desde acá.
 * Todo corre bajo el candado del origen (`enExclusivaDeOrigen`, en comprobantes.ts); el motor es reentrante.
 */

const C = TABLES.compras;

const NO_EXISTE = "No encontramos el comprobante. Puede que lo hayan borrado.";

export const COMPRAS_EDICION_MESSAGES = {
  asientoInvalido: (control: string) => `No se puede registrar el asiento de esta compra: ${control.replace(/\.$/, "")}.`,
  sinCuenta: "Esta compra ya tiene cuenta contable: elegí una cuenta (no puede quedar vacía).",
  sinOtrosTributos: "Esta compra no tiene Otros Tributos: no lleva cuenta de Otros Tributos.",
  sinCategoria: "Elegí primero la cuenta de la compra (Categoría).",
  compraNoGuardada: "No se pudo guardar el cambio. La compra y su asiento quedaron como estaban; probá de nuevo.",
  asientoNoRegenerado: (motivo: string) => `No se pudo registrar el asiento: ${motivo} La compra volvió a sus datos anteriores.`,
  inconsistente: (compraId: string) =>
    `La compra quedó con los cambios pero su asiento no se pudo actualizar ni se pudo volver atrás. Avisá a un administrador (compra ${compraId}): lo marca la verificación de asientos (npm run setup:asientos -- --verify).`,
  asientoNoBorrado: (motivo: string) => `No se pudo borrar el asiento de la compra: ${motivo} La compra no se borró.`,
  compraNoBorrada:
    "Se borró el asiento contable pero no se pudo borrar la compra: quedó como «Falta asiento». Volvé a intentar el borrado o reimportá el archivo para registrar su asiento de nuevo.",
} as const;

/** IDs de campo contables que la lista y la edición de Compras leen junto con el resto (Admin). */
export const CAMPOS_CONTABLES_COMPRA: readonly string[] = [C.fields.categoriaCuenta, C.fields.formaDePago, C.fields.cuentaOtrosTributos, C.fields.asignacion, C.fields.asientos];

/** Lo contable guardado en una Compra (de un registro leído con `CAMPOS_CONTABLES_COMPRA`). */
export interface ContableCompra {
  cuenta: string | null;
  cuentaOt: string | null;
  formaDePago: string | null;
  asignacion: string | null;
  /** IDs de los asientos que la vinculan (cualquier Estado). */
  vinculados: string[];
}

export function contableDeCompra(fields: Fields): ContableCompra {
  const uno = (v: unknown) => idsDe(v)[0] ?? null;
  const asignacion = fields[C.fields.asignacion];
  return {
    cuenta: uno(fields[C.fields.categoriaCuenta]),
    cuentaOt: uno(fields[C.fields.cuentaOtrosTributos]),
    formaDePago: uno(fields[C.fields.formaDePago]),
    asignacion: typeof asignacion === "string" && asignacion ? asignacion : null,
    vinculados: idsDe(fields[C.fields.asientos]),
  };
}

/** El asiento Vigente de cada Compra (para «Ver asiento» de la lista, Admin). LANZA si no se puede leer. */
export const asientosVigentesDeCompras = (compras: readonly { id: string; vinculados: readonly string[] }[]) => asientosVigentesDe("compras", compras);

export interface EdicionCompra {
  compraId: string;
  /** Campos NO contables a escribir (los arma comprobantes.ts, con el Proveedor) y sus valores actuales, mismas claves. */
  campos: Fields;
  previos: Fields;
  /** Lo contable guardado antes de la edición. */
  antes: ContableCompra;
  /** Cuentas pedidas (`undefined` = no vino en el pedido o es la guardada; "" = vaciar). */
  cuenta: string | undefined;
  cuentaOt: string | undefined;
  formaDePago: string | undefined;
  /** ¿Cambia el Proyecto o la UN efectivos, o el Proveedor? (los decide comprobantes.ts con `evaluar`). */
  cambiaVinculos: boolean;
  /** La Compra después de la edición: columnas ARCA, signo, importes y los links guardados ("" = vacío). */
  datos: Record<string, Dato>;
  signo: number;
  importes: Importes;
  proyecto: string;
  unidadNegocio: string;
  proveedor: string;
  /** Con `contableCompras` si la Compra tiene o recibe cuentas. */
  ctx: Contexto;
  actor: Actor;
}

export type ResultadoEdicionCompra =
  | { ok: true; asiento: "ninguno" | "creado" | "regenerado" }
  | { ok: false; status: 400 | 404 | 409 | 500 | 503; error: string };

/** Las cuentas efectivas después de la edición, o el 400. */
function cuentasDespues(e: EdicionCompra): { cuenta: string | null; cuentaOt: string | null; formaDePago: string | null } | { error: string } {
  const M = COMPRAS_EDICION_MESSAGES;
  const cuenta = e.cuenta === undefined ? e.antes.cuenta : e.cuenta || null;
  if (e.antes.cuenta && !cuenta) return { error: M.sinCuenta };
  const otros = e.importes.otros !== 0;
  if (!otros && e.cuentaOt) return { error: M.sinOtrosTributos };
  if (!cuenta && (e.cuentaOt || e.formaDePago)) return { error: M.sinCategoria };
  const cuentaOt = otros ? (e.cuentaOt === undefined ? e.antes.cuentaOt : e.cuentaOt || null) : null;
  const formaDePago = e.formaDePago === undefined ? e.antes.formaDePago : e.formaDePago || null;
  return { cuenta, cuentaOt, formaDePago };
}

/**
 * Edita una Compra. Regla (CC-F6-05c, espejo de Ventas):
 * - sin «Categoría cuenta» antes ni después (Compra vieja): se escribe como siempre, sin asiento;
 * - con cuenta, si cambia la cuenta, la Forma de pago, la de Otros Tributos, el Proyecto, la UN o el
 *   Proveedor: se arma el asiento nuevo con `controlEdicionCompra` (los Controles de la importación, que corre
 *   `armarAsientoCompra` y `validarAsiento`) ANTES de escribir (error → 400, nada escrito); después Compra
 *   (verificada) y asiento (regenerar, o crear si no tenía); si el asiento falla, la Compra vuelve atrás;
 * - Asignación, Mes devengado y Observaciones (o la Categoría vieja) solos: se escriben sin tocar el asiento si
 *   está al día; si no lo está (falta, o quedó distinto por una edición a medias), guardar lo repara.
 * El llamador sostiene el candado del origen. `antes(paso)`: puntos de falla para tests.
 */
export async function editarCompraConAsiento(e: EdicionCompra, opciones: { deps?: Deps; antes?: (paso: "asiento") => void } = {}): Promise<ResultadoEdicionCompra> {
  const M = COMPRAS_EDICION_MESSAGES;
  const F = C.fields;
  const cuentas = cuentasDespues(e);
  if ("error" in cuentas) return { ok: false, status: 400, error: cuentas.error };
  const { cuenta, cuentaOt, formaDePago } = cuentas;

  const ref: OrigenRef = { tabla: "compras", id: e.compraId };
  const sinAsiento = async (): Promise<ResultadoEdicionCompra> => {
    if (Object.keys(e.campos).length > 0) await getAirtableClient().update(C.id, [{ id: e.compraId, fields: e.campos }], { returnFields: [] });
    return { ok: true, asiento: "ninguno" };
  };
  // Compra vieja (sin cuenta antes ni después): como siempre, sin asiento.
  if (!cuenta) return sinAsiento();
  if (!e.ctx.contableCompras) return { ok: false, status: 500, error: "Ocurrió un error. Probá de nuevo." };
  const control = controlEdicionCompra(
    e.datos,
    e,
    { proyecto: e.proyecto, unidadNegocio: e.unidadNegocio, cuenta, cuentaOt: cuentaOt ?? "", formaDePago: formaDePago ?? "", proveedor: e.proveedor },
    e.ctx,
  )!;

  const cambiaCuentas = cuenta !== e.antes.cuenta || formaDePago !== e.antes.formaDePago || cuentaOt !== (e.importes.otros !== 0 ? e.antes.cuentaOt : null);
  // Nada del asiento cambia (Asignación, Mes devengado, Observaciones, Categoría vieja): un asiento al día NO
  // se toca. Si NO está al día (falta, o quedó distinto por una edición a medias), guardar lo repara.
  if (!cambiaCuentas && !e.cambiaVinculos) {
    if (!control.ok) return sinAsiento(); // lo guardado ya no pasa los Controles: no se repara desde acá
    const estado = await estadoDelAsiento(ref, control.asiento.lineas);
    if (estado === "sinOrigen") return { ok: false, status: 404, error: NO_EXISTE };
    if (estado === "alDia") return sinAsiento();
    console.error("[comprobantes] compras: el asiento no estaba al día con la compra; se repara al guardar", { compra: e.compraId, estado });
  }

  // 1. Validar todo antes de escribir.
  if (!control.ok) return { ok: false, status: 400, error: M.asientoInvalido(control.control) };
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return { ok: false, status: 404, error: NO_EXISTE };
  const conVigente = existentes.some((a) => a.estado === "Vigente");

  // 2. La Compra, verificada. Si no quedó: se vuelve a lo anterior (verificado) y no se toca el asiento.
  const link = (id: string | null) => (id ? [id] : []);
  const nuevos: Fields = { ...e.campos, [F.categoriaCuenta]: link(cuenta), [F.formaDePago]: link(formaDePago), [F.cuentaOtrosTributos]: link(cuentaOt) };
  const previos: Fields = { ...e.previos, [F.categoriaCuenta]: link(e.antes.cuenta), [F.formaDePago]: link(e.antes.formaDePago), [F.cuentaOtrosTributos]: link(e.antes.cuentaOt) };
  const volverAtras = async (status: 400 | 404 | 409 | 500 | 503, error: string): Promise<ResultadoEdicionCompra> => {
    if (await escribirVerificado(C.id, e.compraId, previos)) return { ok: false, status, error };
    console.error("[comprobantes] compras: COMPRA Y ASIENTO NO COINCIDEN (queda para --verify): no se pudo volver atrás la compra", { compra: e.compraId });
    return { ok: false, status: 500, error: M.inconsistente(e.compraId) };
  };
  if (!(await escribirVerificado(C.id, e.compraId, nuevos))) {
    console.error("[comprobantes] compras: la edición de la compra no se pudo verificar; se vuelve atrás", { compra: e.compraId });
    return volverAtras(503, M.compraNoGuardada);
  }

  // 3. El asiento, por el motor: regenerar el Vigente, o crear el primero.
  const input = { ...control.asiento, vinculos: { venta: [], compra: [e.compraId], tesoreria: [] } };
  let r: ResultadoAsiento<unknown>;
  try {
    opciones.antes?.("asiento");
    injectFault("edit:compras:asiento");
  } catch {
    console.error("[comprobantes] compras: falla inyectada antes del asiento; se vuelve atrás la compra", { compra: e.compraId });
    return volverAtras(503, M.asientoNoRegenerado("falla inyectada."));
  }
  try {
    r = conVigente ? await regenerarAsiento(ref, input, e.actor, opciones.deps) : await guardarAsiento(input, e.actor, opciones.deps);
  } catch {
    r = { ok: false, status: 500, codigo: "incompleto", error: "error inesperado." };
  }
  if (r.ok) return { ok: true, asiento: conVigente ? "regenerado" : "creado" };
  console.error("[comprobantes] compras: no se pudo registrar el asiento de la edición; se vuelve atrás la compra", { compra: e.compraId, codigo: r.codigo });
  return volverAtras(r.status, M.asientoNoRegenerado(r.error));
}

/**
 * Antes de borrar una Compra: borra por el motor TODOS los asientos que la vinculan
 * (`borrarAsientoDeOrigen`). Si el motor no confirma → el error (la Compra no se borra). El llamador sostiene
 * el candado del origen. Nunca borra la Compra.
 */
export async function borrarAsientosDeCompra(compraId: string, deps?: Deps): Promise<{ ok: true; borrados: string[] } | { ok: false; status: 404 | 409 | 500 | 503; error: string }> {
  const ref: OrigenRef = { tabla: "compras", id: compraId };
  const existentes = await leerAsientosDeOrigen(ref);
  if (existentes === null) return { ok: false, status: 404, error: NO_EXISTE };
  if (existentes.length === 0) return { ok: true, borrados: [] };
  const r = await borrarAsientoDeOrigen(ref, deps);
  if (!r.ok) {
    console.error("[comprobantes] compras: no se pudo borrar el asiento; la compra no se borra", { compra: compraId, codigo: r.codigo });
    return { ok: false, status: r.status === 400 ? 500 : r.status, error: COMPRAS_EDICION_MESSAGES.asientoNoBorrado(r.error) };
  }
  return { ok: true, borrados: r.data.ids };
}
