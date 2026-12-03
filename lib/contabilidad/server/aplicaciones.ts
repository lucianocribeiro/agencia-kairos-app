import "server-only";

import { Compensation } from "@/lib/abm/server/compensation";
import { injectFault } from "@/lib/abm/server/fault-injection";
import { getAirtableClient, type AirtableRecord, type Fields } from "@/lib/airtable/client";
import { TABLES } from "@/lib/airtable/schema";

import {
  agruparPorComprobante,
  cambiosProtegidos,
  leerFilaGuardada,
  validarAplicaciones,
  validarFilaAplicacion,
  type AplicacionGuardada,
  type ComprobanteAplicable,
  type DatosProtegidos,
  type FilaAplicacion,
  type TipoComprobante,
} from "../aplicaciones";
import { saldoDeComprobante, SALDO_NOTAS } from "../saldo-comprobante";
import { enExclusivaDeOrigen, leerPorIds, type OrigenRef } from "./asientos";
import { asientosVigentesDe, idsDe } from "./edicion-asientos";

/**
 * Aplicaciones en Airtable (CC-F6-06b): lectura estricta, escritura para las cobranzas (CC-F6-06c1,
 * server/cobranzas.ts; los pagos son 06d) y la guarda de edición y borrado de una Venta o Compra aplicada.
 *
 * CANDADOS: crear y borrar toman el candado del movimiento de Tesorería y después el de CADA comprobante
 * involucrado, en orden de ID (así no hay abrazo mortal), y quedan en fila con la edición y el borrado de
 * esos comprobantes. Solo dentro de este proceso: entre instancias dos pedidos pueden intercalarse (lo
 * detecta la relectura posterior o `setup:tesoreria-contabilidad --verify`).
 */

const AP = TABLES.aplicaciones;
const F = AP.fields;
const CAMPOS = [F.importeAplicado, F.movimientoTesoreria, F.venta, F.compra];

export const APLICACIONES_MESSAGES = {
  malFormada: (id: string) => `Hay una aplicación mal formada (${id}). Avisá a un administrador: la marca npm run setup:tesoreria-contabilidad -- --verify.`,
  noLeidas: "No pudimos verificar las aplicaciones de este comprobante. No se modificó nada; probá de nuevo.",
  listaNoLeida: "No pudimos leer las aplicaciones: el saldo pendiente no está disponible. Probá de nuevo.",
  listaMalFormada: (id: string) => `Hay una aplicación mal formada (${id}): el saldo pendiente no se puede calcular. Avisá a un administrador.`,
  noSePuedeCambiar: (tipo: TipoComprobante, campos: readonly string[], n: number) =>
    `No se puede cambiar ${enumerar(campos)}: la ${tipo} tiene ${aplicacionesTexto(n)}. Primero editá o borrá en Tesorería ${n === 1 ? "el movimiento que la aplica" : "los movimientos que las aplican"}.`,
  noSePuedeBorrar: (tipo: TipoComprobante, n: number) =>
    `No se puede borrar: la ${tipo} tiene ${aplicacionesTexto(n)}. Primero editá o borrá en Tesorería ${n === 1 ? "el movimiento que la aplica" : "los movimientos que las aplican"}.`,
  movimientoNoExiste: "No encontramos el movimiento de Tesorería.",
  yaTieneAplicaciones: "El movimiento ya tiene aplicaciones: hay que borrarlas antes de volver a aplicar.",
  comprobanteNoExiste: "No encontramos uno de los comprobantes.",
  noAplicable: (motivo: string) => `Hay un comprobante al que no se le puede aplicar: ${motivo.charAt(0).toLowerCase()}${motivo.slice(1)}.`,
  contado: "Una compra de contado ya está cancelada: no se le aplican pagos.",
  faltaAsiento: "Hay un comprobante al que le falta su asiento: guardalo antes de aplicarle un movimiento.",
  noGuardadas: "No se pudieron guardar las aplicaciones. No se guardó ninguna; probá de nuevo.",
  incompletas: (movimiento: string) =>
    `Las aplicaciones quedaron incompletas. Avisá a un administrador (movimiento ${movimiento}): lo marca npm run setup:tesoreria-contabilidad -- --verify.`,
  noBorradas: (ids: readonly string[]) => `No se pudieron borrar todas las aplicaciones (quedan ${ids.join(", ")}). Volvé a intentarlo.`,
  noLeidasMovimiento: "No pudimos leer las aplicaciones del movimiento. No se modificó nada; probá de nuevo.",
} as const;

export const aplicacionesTexto = (n: number) => `${n} ${n === 1 ? "aplicación" : "aplicaciones"}`;
const enumerar = (xs: readonly string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} ni ${xs[xs.length - 1]}`);

export class AplicacionMalFormada extends Error {
  constructor(readonly registro: string) {
    super(APLICACIONES_MESSAGES.malFormada(registro));
    this.name = "AplicacionMalFormada";
  }
}

/** Una fila de Aplicaciones que un registro dice tener y no se pudo leer (o no vuelve vinculada con él). */
export class AplicacionFaltante extends Error {
  constructor(readonly registro: string) {
    super(`aplicación ${registro} no leída`);
    this.name = "AplicacionFaltante";
  }
}

function parsear(r: AirtableRecord): AplicacionGuardada {
  const fila = leerFilaGuardada(r.id, { importe: r.fields[F.importeAplicado], movimiento: r.fields[F.movimientoTesoreria], venta: r.fields[F.venta], compra: r.fields[F.compra] });
  if (!fila) throw new AplicacionMalFormada(r.id);
  return fila;
}

/** La tabla Aplicaciones entera (paginada), estricta: una fila mal formada LANZA con su ID. Para las listas. */
export async function leerAplicaciones(): Promise<AplicacionGuardada[]> {
  return (await getAirtableClient().list(AP.id, { fields: CAMPOS })).map(parsear);
}

/** Las filas con esos IDs; cada una tiene que volver y cumplir `vinculada`. LANZA si no. */
async function leerFilas(ids: readonly string[], vinculada: (f: AplicacionGuardada) => boolean): Promise<AplicacionGuardada[]> {
  if (ids.length === 0) return [];
  const filas = (await leerPorIds(AP.id, ids, CAMPOS)).map(parsear);
  const porId = new Map(filas.map((f) => [f.id, f]));
  return [...new Set(ids)].map((id) => {
    const f = porId.get(id);
    if (!f || !vinculada(f)) throw new AplicacionFaltante(id);
    return f;
  });
}

/**
 * Las aplicaciones de cada comprobante pedido, por el link inverso del registro y leyendo cada fila.
 * Un comprobante que no existe no está en el mapa. LANZA (fail closed) si algo no se puede leer.
 */
export async function aplicacionesDeComprobantes(tabla: "ventas" | "compras", ids: readonly string[]): Promise<Map<string, AplicacionGuardada[]>> {
  const tipo: TipoComprobante = tabla === "ventas" ? "venta" : "compra";
  const inverso = TABLES[tabla].fields.aplicaciones;
  const registros = await leerPorIds(TABLES[tabla].id, ids, [inverso]);
  const vinculos = new Map(registros.map((r) => [r.id, idsDe(r.fields[inverso])]));
  const filas = await leerFilas([...vinculos.values()].flat(), (f) => f[tipo] !== null && vinculos.has(f[tipo]!));
  const porComprobante = agruparPorComprobante(tipo, filas);
  return new Map([...vinculos.keys()].map((id) => [id, porComprobante.get(id) ?? []]));
}

// ── Guarda de edición y borrado de un comprobante ───────────────────────────

export type Rechazo = { ok: false; status: 409 | 500 | 503; error: string };

async function propias(tabla: "ventas" | "compras", id: string): Promise<AplicacionGuardada[] | Rechazo> {
  try {
    return (await aplicacionesDeComprobantes(tabla, [id])).get(id) ?? [];
  } catch (err) {
    console.error("[aplicaciones] No se pudieron verificar las aplicaciones de un comprobante", { tabla, id, ...(err instanceof AplicacionMalFormada ? { aplicacion: err.registro } : {}) });
    return err instanceof AplicacionMalFormada ? { ok: false, status: 500, error: err.message } : { ok: false, status: 503, error: APLICACIONES_MESSAGES.noLeidas };
  }
}

/**
 * Antes de escribir una edición (bajo el candado del comprobante): si tiene aplicaciones, no puede cambiar
 * nada de `DatosProtegidos`. Sin poder leer las aplicaciones, no se edita. null = se puede.
 */
export async function guardaDeEdicion(tabla: "ventas" | "compras", id: string, antes: DatosProtegidos, despues: DatosProtegidos): Promise<Rechazo | null> {
  const filas = await propias(tabla, id);
  if (!Array.isArray(filas)) return filas;
  if (filas.length === 0) return null;
  const tipo: TipoComprobante = tabla === "ventas" ? "venta" : "compra";
  const cambios = cambiosProtegidos(tipo, antes, despues);
  return cambios.length === 0 ? null : { ok: false, status: 409, error: APLICACIONES_MESSAGES.noSePuedeCambiar(tipo, cambios, filas.length) };
}

/** Antes de borrar (bajo el candado del comprobante): con aplicaciones no se borra. null = se puede. */
export async function guardaDeBorrado(tabla: "ventas" | "compras", id: string): Promise<Rechazo | null> {
  const filas = await propias(tabla, id);
  if (!Array.isArray(filas)) return filas;
  return filas.length === 0 ? null : { ok: false, status: 409, error: APLICACIONES_MESSAGES.noSePuedeBorrar(tabla === "ventas" ? "venta" : "compra", filas.length) };
}

// ── Escritura (para las cobranzas y los pagos) ──────────────────────────────

export type ResultadoEscritura<T> = { ok: true; data: T } | { ok: false; status: 400 | 404 | 409 | 500 | 503; error: string };
const fallo = (status: 400 | 404 | 409 | 500 | 503, error: string) => ({ ok: false as const, status, error });

/** El candado de cada origen, anidados en el orden dado. */
export function conCandados<T>(refs: readonly OrigenRef[], fn: () => Promise<T>): Promise<T> {
  const [primero, ...resto] = refs;
  return primero ? enExclusivaDeOrigen(primero, () => conCandados(resto, fn)) : fn();
}

const refsDeComprobantes = (filas: readonly FilaAplicacion[]): OrigenRef[] =>
  [...new Map(filas.map((f) => [(f.venta ?? f.compra)!, (f.venta ? "ventas" : "compras") as "ventas" | "compras"]))]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, tabla]) => ({ tabla, id }));

/** Las filas vinculadas con un movimiento (null si no existe). LANZA si no se pueden leer. */
export async function aplicacionesDeMovimiento(movimientoId: string): Promise<AplicacionGuardada[] | null> {
  const T = TABLES.tesoreria;
  const registro = await getAirtableClient().get(T.id, movimientoId, { fields: [T.fields.aplicaciones] });
  if (!registro) return null;
  return leerFilas(idsDe(registro.fields[T.fields.aplicaciones]), (f) => f.movimiento === movimientoId);
}

/** Los comprobantes como están AHORA (bajo sus candados), con sus aplicaciones, listos para validar. */
async function cargarAplicables(refs: readonly OrigenRef[]): Promise<ComprobanteAplicable[] | { error: string; status: 404 | 409 }> {
  const M = APLICACIONES_MESSAGES;
  const TC = TABLES.tiposComprobante;
  const PC = TABLES.planDeCuentas;
  const tipos = new Map((await getAirtableClient().list(TC.id, { fields: [TC.fields.signo] })).map((r) => [r.id, typeof r.fields[TC.fields.signo] === "number" ? (r.fields[TC.fields.signo] as number) : 0]));
  const out: ComprobanteAplicable[] = [];
  for (const tabla of ["ventas", "compras"] as const) {
    const ids = refs.filter((r) => r.tabla === tabla).map((r) => r.id);
    if (ids.length === 0) continue;
    const tipo: TipoComprobante = tabla === "ventas" ? "venta" : "compra";
    const T = TABLES[tabla];
    const C = TABLES.compras.fields;
    const campos = [T.fields.impTotal, T.fields.moneda, T.fields.tipoCambio, T.fields.tipoComprobante, T.fields.categoriaCuenta, T.fields.asientos, ...(tabla === "compras" ? [C.formaDePago] : [])];
    const registros = await leerPorIds(T.id, ids, campos);
    if (registros.length !== ids.length) return { status: 404, error: M.comprobanteNoExiste };
    const formas = tabla === "compras" ? registros.flatMap((r) => idsDe(r.fields[C.formaDePago])) : [];
    const codigos = new Map(formas.length === 0 ? [] : (await leerPorIds(PC.id, formas, [PC.fields.codigo])).map((r) => [r.id, String(r.fields[PC.fields.codigo] ?? "").trim()]));
    const filas = await aplicacionesDeComprobantes(tabla, ids);
    const vigentes = await asientosVigentesDe(tabla, registros.map((r) => ({ id: r.id, vinculados: idsDe(r.fields[T.fields.asientos]) })));
    for (const r of registros) {
      const forma = tabla === "compras" ? (idsDe(r.fields[C.formaDePago])[0] ?? null) : null;
      const conCuenta = idsDe(r.fields[T.fields.categoriaCuenta]).length > 0;
      const propias = filas.get(r.id) ?? [];
      const tipoId = idsDe(r.fields[T.fields.tipoComprobante])[0];
      const s = saldoDeComprobante(
        { tipo, id: r.id, moneda: r.fields[T.fields.moneda], tipoCambio: r.fields[T.fields.tipoCambio], impTotal: r.fields[T.fields.impTotal], signo: (tipoId ? tipos.get(tipoId) : 0) ?? 0, conCuenta, formaDePago: forma ? { codigo: codigos.get(forma) ?? null } : null },
        propias,
      );
      if (s.contado) return { status: 409, error: M.contado };
      // Una nota de crédito la rechaza validarAplicaciones con su propio mensaje.
      const notaDeCredito = s.nota === SALDO_NOTAS.notaDeCredito;
      if (!notaDeCredito && (s.saldo === null || s.moneda === null || s.total === null)) return { status: 409, error: M.noAplicable(s.nota ?? SALDO_NOTAS.total) };
      if (conCuenta && !vigentes.has(r.id)) return { status: 409, error: M.faltaAsiento };
      out.push({ tipo, id: r.id, moneda: s.moneda ?? "ARS", total: s.total ?? -1, aplicaciones: propias });
    }
  }
  return out;
}

const mismaFila = (a: AplicacionGuardada, b: FilaAplicacion, movimiento: string) => a.movimiento === movimiento && a.venta === b.venta && a.compra === b.compra && a.importe === b.importe;

/**
 * Crea las aplicaciones de un movimiento de Tesorería (que todavía no tenga ninguna), todas o ninguna:
 * valida contra el saldo leído dentro de los candados, crea en lotes de 10, relee (las filas, el
 * movimiento y que ningún comprobante quede aplicado de más) y, si algo falla, borra SOLO lo que creó este
 * llamado, verificado. Si no puede confirmar que no quedó nada → 500 con el movimiento.
 */
export function crearAplicaciones(movimientoId: string, filas: readonly FilaAplicacion[]): Promise<ResultadoEscritura<{ ids: string[] }>> {
  const M = APLICACIONES_MESSAGES;
  for (const f of filas) {
    const mal = validarFilaAplicacion(f);
    if (mal) return Promise.resolve(fallo(400, mal));
  }
  const refs = refsDeComprobantes(filas);
  return conCandados<ResultadoEscritura<{ ids: string[] }>>([{ tabla: "tesoreria", id: movimientoId }, ...refs], async () => {
    // 1. Validar contra lo que hay ahora, sin escribir.
    try {
      const previas = await aplicacionesDeMovimiento(movimientoId);
      if (previas === null) return fallo(404, M.movimientoNoExiste);
      if (previas.length > 0) return fallo(409, M.yaTieneAplicaciones);
      const comprobantes = filas.length === 0 ? [] : await cargarAplicables(refs);
      if (!Array.isArray(comprobantes)) return fallo(comprobantes.status, comprobantes.error);
      const v = validarAplicaciones(comprobantes, filas.map((f) => ({ id: (f.venta ?? f.compra)!, importe: f.importe })));
      if (!v.ok) return fallo(409, v.error);
    } catch (err) {
      if (err instanceof AplicacionMalFormada) return fallo(500, err.message);
      console.error("[aplicaciones] No se pudo validar antes de crear", { movimiento: movimientoId });
      return fallo(503, M.noGuardadas);
    }

    // 2. Crear (lotes de 10; create nunca se reintenta) y releer.
    const tx = new Compensation();
    const campos = filas.map((f): Fields => ({ [F.importeAplicado]: f.importe / 100, [F.movimientoTesoreria]: [movimientoId], ...(f.venta ? { [F.venta]: [f.venta] } : { [F.compra]: [f.compra!] }) }));
    try {
      const ids = await tx.createMany(AP.id, campos, (i) => injectFault(`aplicaciones:crear:${i}`));
      injectFault("aplicaciones:verificar");
      const leidas = await leerFilas(ids, (f) => f.movimiento === movimientoId);
      if (leidas.length !== filas.length || !leidas.every((l, i) => mismaFila(l, filas[i], movimientoId))) throw new Error("las filas releídas no coinciden");
      const delMovimiento = await aplicacionesDeMovimiento(movimientoId);
      if (!delMovimiento || delMovimiento.length !== ids.length) throw new Error("el movimiento tiene otras aplicaciones");
      // Otra instancia pudo aplicar a la vez: ningún comprobante puede quedar por encima de su total.
      const despues = await cargarAplicables(refs);
      if (!Array.isArray(despues)) throw new Error("un comprobante dejó de admitir aplicaciones");
      return { ok: true, data: { ids } };
    } catch (err) {
      const propios = tx.recordIds;
      console.error("[aplicaciones] Falló el alta; se borra lo creado por este pedido", { movimiento: movimientoId, creadas: propios, motivo: err instanceof Error ? err.name : "desconocido" });
      const quedan = await tx.discardVerified(AP.id, propios, F.importeAplicado);
      if (quedan.length > 0) {
        console.error("[aplicaciones] ALTA INCOMPLETA: no se pudo borrar lo creado", { movimiento: movimientoId, quedan });
        return fallo(500, M.incompletas(movimientoId));
      }
      // Un create que respondió error pudo aplicarse igual: sin sus IDs no se borra nada; se informa.
      try {
        const sobrantes = await aplicacionesDeMovimiento(movimientoId);
        if (sobrantes && sobrantes.length > 0) {
          console.error("[aplicaciones] ALTA INCOMPLETA: el movimiento tiene aplicaciones que este pedido no puede identificar", { movimiento: movimientoId, ids: sobrantes.map((s) => s.id) });
          return fallo(500, M.incompletas(movimientoId));
        }
      } catch {
        return fallo(500, M.incompletas(movimientoId));
      }
      return fallo(503, M.noGuardadas);
    }
  });
}

/**
 * Borra TODAS las aplicaciones de un movimiento, bajo su candado y el de cada comprobante, verificando por
 * ID. Devuelve lo borrado (para que quien edite el movimiento pueda restaurarlo). Si alguna queda → 500.
 */
export function borrarAplicacionesDeMovimiento(movimientoId: string): Promise<ResultadoEscritura<{ borradas: AplicacionGuardada[] }>> {
  const M = APLICACIONES_MESSAGES;
  type R = ResultadoEscritura<{ borradas: AplicacionGuardada[] }>;
  const leer = async (): Promise<AplicacionGuardada[] | Extract<R, { ok: false }>> => {
    try {
      const filas = await aplicacionesDeMovimiento(movimientoId);
      return filas ?? fallo(404, M.movimientoNoExiste);
    } catch (err) {
      return err instanceof AplicacionMalFormada ? fallo(500, err.message) : fallo(503, M.noLeidasMovimiento);
    }
  };
  return enExclusivaDeOrigen<R>({ tabla: "tesoreria", id: movimientoId }, async () => {
    const primero = await leer();
    if (!Array.isArray(primero)) return primero;
    return conCandados<R>(refsDeComprobantes(primero), async () => {
      const filas = await leer();
      if (!Array.isArray(filas)) return filas;
      const quedan = await new Compensation().discardVerified(AP.id, filas.map((f) => f.id), F.importeAplicado);
      if (quedan.length > 0) {
        console.error("[aplicaciones] No se pudieron borrar todas", { movimiento: movimientoId, quedan });
        return fallo(500, M.noBorradas(quedan));
      }
      return { ok: true, data: { borradas: filas } };
    });
  });
}
