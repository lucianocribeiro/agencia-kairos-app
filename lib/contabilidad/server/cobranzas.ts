import "server-only";

import { Compensation } from "@/lib/abm/server/compensation";
import { injectFault } from "@/lib/abm/server/fault-injection";
import type { ServiceResult } from "@/lib/abm/types";
import { getAirtableClient, type AirtableRecord, type Fields } from "@/lib/airtable/client";
import { pedidoNoAplicado } from "@/lib/airtable/errors";
import { and, eq } from "@/lib/airtable/formula";
import { invalidFieldIds } from "@/lib/airtable/payload";
import { TABLES } from "@/lib/airtable/schema";
import { AUTH_MESSAGES, AuthError } from "@/lib/auth/guards";
import { parseNumberInput } from "@/lib/format";
import { isIsoDate } from "@/lib/horas/dates";
import { toCents } from "@/lib/ventas-compras/money";

import { agruparPorComprobante, APLICACION_MESSAGES, esImporteGuardado, type AplicacionGuardada, type FilaAplicacion } from "../aplicaciones";
import type { CuentaContable, MonedaLinea } from "../asientos";
import {
  etiquetaDeVenta,
  MAX_DESCRIPCION,
  MAX_RETENCIONES_POR_COBRANZA,
  MAX_VENTAS_POR_COBRANZA,
  porVenta,
  type CobranzaIncompleta,
  type CobranzaRegistrada,
  type PendientesDeCobranza,
  type VentaCobrable,
  type VentaNoDisponible,
} from "../cobranzas";
import { CUENTAS_SISTEMA } from "../cuentas-sistema";
import { MONEDA_MESSAGES } from "../moneda";
import { saldoDeComprobante, SALDO_NOTAS, type SaldoDeComprobante } from "../saldo-comprobante";
import { armarAsientoCobranza, TESORERIA_CONTABLE_MESSAGES, type Retencion } from "../tesoreria";
import { esTcValido } from "../tipo-cambio";
import { monedaYTcDeVenta } from "../ventas";
import { motivosDeCobranzaIncompleta } from "../verificar-cobranzas";
import { AplicacionMalFormada, aplicacionesDeMovimiento, APLICACIONES_MESSAGES, conCandados, crearAplicaciones, leerAplicaciones } from "./aplicaciones";
import { borrarAsientoPorId, cargarCuentas, enExclusivaDeOrigen, guardarAsiento, leerAsientosDeOrigen, leerPorIds, type Actor, type AsientoInput, type Deps, type FalloAsiento, type OrigenRef } from "./asientos";
import { verificarMesAbierto } from "./cierre";
import { asientosVigentesDe, estadoDelAsiento, idsDe, mismosCampos } from "./edicion-asientos";

/**
 * Cobranzas, servidor (CC-F6-06c1): las Ventas pendientes de un Cliente y el alta de una cobranza =
 * movimiento de Tesorería + asiento + Aplicaciones, todo o nada.
 *
 * CANDADOS (solo dentro de este proceso): primero el del Cliente (dos cobranzas suyas van en fila: una en
 * curso no se confunde con una incompleta), después el de cada Venta en orden de ID (así el saldo que se
 * valida es el que se va a consumir), después el del movimiento recién creado (nadie más conoce su ID, así
 * que no puede haber abrazo mortal) y ahí adentro el asiento y las Aplicaciones (candados reentrantes).
 */

const T = TABLES.tesoreria;
const F = T.fields;
const V = TABLES.ventas;
const CL = TABLES.clientes;
const AP = TABLES.aplicaciones;
const TC = TABLES.tiposComprobante;
const RECORD_ID_RE = /^rec[A-Za-z0-9]{14}$/;
const A = TABLES.asientos;
const L = TABLES.lineasAsiento;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const COBRANZA_MESSAGES = {
  tipoPendientes: "Tipo no disponible todavía",
  clientePendientes: "Elegí un cliente.",
  clienteNoExiste: "El cliente no existe.",
  requestId: "Falta el identificador del pedido. Recargá la pantalla y probá de nuevo.",
  enCurso: "Esta cobranza ya se está registrando. Esperá unos segundos y revisá Tesorería antes de volver a cargarla.",
  repetido: "Este pedido ya se usó para otra cobranza. Recargá la pantalla y cargala de nuevo.",
  formato: "Los datos no tienen el formato esperado.",
  fecha: TESORERIA_CONTABLE_MESSAGES.fecha,
  cliente: TESORERIA_CONTABLE_MESSAGES.cliente,
  cuenta: "Elegí la cuenta de Caja y Bancos donde entra el dinero.",
  cuentaNoExiste: TESORERIA_CONTABLE_MESSAGES.cuentaNoExiste,
  cuentaNoCaja: TESORERIA_CONTABLE_MESSAGES.cajaYBancos,
  cuentaNoUsable: (codigo: string) => `La cuenta ${codigo} no está activa o no es imputable.`,
  cuentaMoneda: (codigo: string) => `La cuenta ${codigo} tiene que ser en pesos o en dólares.`,
  importe: "Ingresá el importe cobrado: mayor a 0 y con hasta 2 decimales.",
  sinVentas: APLICACION_MESSAGES.sinImportes,
  demasiadasVentas: `Una cobranza admite hasta ${MAX_VENTAS_POR_COBRANZA} ventas. Dividila en más de una.`,
  ventaNoExiste: "No encontramos una de las ventas. Puede que la hayan borrado.",
  ventaDeOtroCliente: TESORERIA_CONTABLE_MESSAGES.otroCliente,
  ventaNoCobrable: (comprobante: string, motivo: string) => `A ${comprobante} no se le puede cobrar: ${motivo.charAt(0).toLowerCase()}${motivo.slice(1)}.`,
  monedas: APLICACION_MESSAGES.monedas,
  demasiadasRetenciones: `Una cobranza admite hasta ${MAX_RETENCIONES_POR_COBRANZA} retenciones.`,
  retencionImporte: "El importe de cada retención tiene que ser mayor a 0 y tener hasta 2 decimales.",
  aplicadoImporte: "El importe aplicado a cada venta tiene que ser mayor a 0 y tener hasta 2 decimales.",
  superaSaldo: (comprobante: string) => `El importe aplicado a ${comprobante} supera su saldo pendiente.`,
  repetida: APLICACION_MESSAGES.repetido,
  tcSobra: "Una cobranza en pesos de ventas en pesos no lleva tipo de cambio.",
  descripcion: "La descripción no puede superar los 2000 caracteres.",
  cobranzaSinLeer: "No se pudo leer el asiento o sus líneas de una cobranza anterior; reintentá.",
  demasiadosPedidos: "Hay demasiadas cobranzas en curso. No se guardó nada; probá de nuevo en unos minutos.",
  noLeido: "No pudimos verificar los datos de la cobranza. No se guardó nada; probá de nuevo.",
  noGuardada: "No se pudo guardar la cobranza. No se guardó nada; probá de nuevo.",
  movimientoIncierto: (candidatos: readonly string[]) =>
    `No sabemos si el movimiento de Tesorería se creó (se perdió la respuesta de Airtable)${candidatos.length > 0 ? `: revisá ${candidatos.join(", ")}` : ""}. No vuelvas a cargar la cobranza: avisá a un administrador para que corra npm run setup:tesoreria-contabilidad -- --verify.`,
  clienteIncompleto: (incompletas: readonly CobranzaIncompleta[]) =>
    `Este cliente tiene ${incompletas.length === 1 ? "una cobranza incompleta" : "cobranzas incompletas"}: ${incompletas.map((i) => `movimiento ${i.movimientoId} (${i.motivo})`).join("; ")}. No se guardó nada. Antes de volver a cobrarle hay que repararla (todavía no se puede desde la app): avisá a un administrador para que corra npm run setup:tesoreria-contabilidad -- --verify. Si otra persona la está registrando ahora, esperá unos segundos.`,
  conBorrador: (movimiento: string, borradores: readonly string[]) =>
    `La cobranza no se registró (el movimiento ${movimiento} se borró), pero quedaron asientos en borrador sin vincular que pueden ser de este intento: ${borradores.join(", ")}. No vuelvas a cargarla: avisá a un administrador para que los revise con npm run setup:asientos -- --verify (informa los borradores de más de 10 minutos).`,
  sinBorrador: (movimiento: string) =>
    `No pudimos confirmar el alta del asiento. El movimiento ${movimiento} se borró y no encontramos ningún borrador de asiento de este intento. Antes de volver a cargarla, avisá a un administrador para que lo confirme con npm run setup:asientos -- --verify (informa los borradores de más de 10 minutos).`,
  borradorSinBuscar: (movimiento: string) =>
    `No pudimos confirmar el alta del asiento. El movimiento ${movimiento} se borró, pero no pudimos buscar si quedó un borrador de asiento. No vuelvas a cargarla: avisá a un administrador para que corra npm run setup:asientos -- --verify (informa los borradores de más de 10 minutos).`,
  y: (error: string, borradores: readonly string[] | null) =>
    borradores === null
      ? `${error} Además no pudimos buscar borradores de asiento: npm run setup:asientos -- --verify.`
      : borradores.length > 0
        ? `${error} Además hay asientos en borrador sin vincular que pueden ser de este intento: ${borradores.join(", ")} (npm run setup:asientos -- --verify).`
        : error,
  incompleta: (movimiento: string, quedan: string) =>
    `La cobranza quedó incompleta (movimiento ${movimiento}; ${quedan}). No vuelvas a cargarla: avisá a un administrador para que corra npm run setup:tesoreria-contabilidad -- --verify.`,
} as const;

const M = COBRANZA_MESSAGES;
type Status = 400 | 404 | 409 | 500 | 503;
const fail = (status: Status, error: string): Extract<ServiceResult<never>, { ok: false }> => ({ ok: false, status, error });
const log = (msg: string, data: Record<string, unknown>) => console.error(`[cobranzas] ${msg}`, data);
const texto = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// ── Ventas ──────────────────────────────────────────────────────────────────

const CAMPOS_VENTA = [V.fields.fecha, V.fields.tipo, V.fields.puntoVenta, V.fields.numeroDesde, V.fields.impTotal, V.fields.moneda, V.fields.tipoCambio, V.fields.tipoComprobante, V.fields.categoriaCuenta, V.fields.cliente, V.fields.asientos];

interface VentaLeida {
  id: string;
  clientes: string[];
  comprobante: string;
  fecha: string | null;
  s: SaldoDeComprobante;
  tc: number | null;
  vigente: boolean;
}

/** Las Ventas pedidas que existen, con su saldo (las filas las trae `aplicadas`) y si tienen asiento Vigente. LANZA si no se puede leer. */
async function leerVentas(ids: readonly string[], aplicadas: (ids: readonly string[]) => Promise<Map<string, FilaAplicacion[]>>): Promise<Map<string, VentaLeida>> {
  if (ids.length === 0) return new Map();
  const registros = await leerPorIds(V.id, ids, CAMPOS_VENTA);
  if (registros.length === 0) return new Map();
  const [tipos, vigentes, filas] = await Promise.all([
    getAirtableClient().list(TC.id, { fields: [TC.fields.signo] }),
    asientosVigentesDe("ventas", registros.map((r) => ({ id: r.id, vinculados: idsDe(r.fields[V.fields.asientos]) }))),
    aplicadas(registros.map((r) => r.id)),
  ]);
  const signos = new Map(tipos.map((r) => [r.id, r.fields[TC.fields.signo]]));
  return new Map(
    registros.map((r) => {
      const f = r.fields;
      const signo = signos.get(idsDe(f[V.fields.tipoComprobante])[0] ?? "");
      const s = saldoDeComprobante(
        { tipo: "venta", id: r.id, moneda: f[V.fields.moneda], tipoCambio: f[V.fields.tipoCambio], impTotal: f[V.fields.impTotal], signo: typeof signo === "number" ? signo : 0, conCuenta: idsDe(f[V.fields.categoriaCuenta]).length > 0 },
        filas.get(r.id) ?? [],
      );
      const monedaTc = monedaYTcDeVenta(f[V.fields.moneda], f[V.fields.tipoCambio]);
      return [
        r.id,
        {
          id: r.id,
          clientes: idsDe(f[V.fields.cliente]),
          comprobante: etiquetaDeVenta(f[V.fields.tipo], f[V.fields.puntoVenta], f[V.fields.numeroDesde]),
          fecha: typeof f[V.fields.fecha] === "string" ? (f[V.fields.fecha] as string) : null,
          s,
          tc: "error" in monedaTc || !esTcValido(monedaTc.tc) ? null : monedaTc.tc,
          vigente: vigentes.has(r.id),
        },
      ];
    }),
  );
}

type Cobrable = VentaLeida & { s: SaldoDeComprobante & { saldo: number; total: number; moneda: MonedaLinea }; tc: number };

/** null si se puede cobrar; si no, por qué (el orden importa: primero lo que explica mejor). */
function motivoNoCobrable(v: VentaLeida): string | null {
  if (v.s.nota === SALDO_NOTAS.notaDeCredito || v.s.nota === SALDO_NOTAS.notaDeCreditoConAplicaciones) return v.s.nota;
  if (!v.vigente) return SALDO_NOTAS.sinAsiento;
  if (v.s.saldo === null || v.s.total === null || v.s.moneda === null) return v.s.nota ?? SALDO_NOTAS.total;
  if (v.tc === null) return "Tipo de cambio sin determinar";
  return v.s.saldo > 0 ? null : "Sin saldo pendiente";
}

async function leerCliente(id: string): Promise<{ nombre: string; ventas: string[]; movimientos: string[] } | null> {
  const r = await getAirtableClient().get(CL.id, id, { fields: [CL.fields.nombre, CL.fields.ventas, CL.fields.tesoreria] });
  return r ? { nombre: texto(r.fields[CL.fields.nombre]) || "(sin nombre)", ventas: idsDe(r.fields[CL.fields.ventas]), movimientos: idsDe(r.fields[CL.fields.tesoreria]) } : null;
}

// ── Cobranzas incompletas ───────────────────────────────────────────────────

/** Falta un asiento o una línea referenciados por una cobranza: sin todo no se puede juzgar. */
class CobranzaSinLeer extends Error {}

/** `leerPorIds` omite lo que no vuelve: acá tienen que volver TODOS los pedidos, o se lanza. */
async function leerTodos(tableId: string, recordIds: readonly string[], fields: readonly string[]): Promise<AirtableRecord[]> {
  const pedidos = [...new Set(recordIds)];
  if (pedidos.length === 0) return [];
  const leidos = await leerPorIds(tableId, pedidos, fields);
  const vueltos = new Set(leidos.map((r) => r.id));
  if (leidos.length !== pedidos.length || !pedidos.every((id) => vueltos.has(id))) throw new CobranzaSinLeer();
  return leidos;
}

/**
 * Las cobranzas de un Cliente que quedaron a medias (misma regla que `--verify`,
 * `motivosDeCobranzaIncompleta`). Lee solo sus movimientos, todos los asientos que referencian y todas las
 * líneas de esos asientos; las Aplicaciones ya vienen leídas. LANZA si algo no se puede leer o si falta
 * cualquiera de los registros referenciados (fail closed).
 */
async function cobranzasIncompletas(
  clienteId: string,
  movimientos: readonly string[],
  aplicaciones: readonly AplicacionGuardada[],
  cuentas: () => Promise<readonly CuentaContable[]>,
): Promise<CobranzaIncompleta[]> {
  const unicos = [...new Set(movimientos)];
  if (unicos.length === 0) return [];
  const leidos = await leerPorIds(T.id, unicos, [F.tipoContable, F.cliente, F.asientos]);
  if (leidos.length !== unicos.length) throw new Error("movimientos del cliente sin leer");
  const cobranzas = leidos.filter((r) => r.fields[F.tipoContable] === "Cobranza" && idsDe(r.fields[F.cliente]).includes(clienteId));
  if (cobranzas.length === 0) return [];
  const asientoIds = cobranzas.flatMap((r) => idsDe(r.fields[F.asientos]));
  const asientos = await leerTodos(A.id, asientoIds, [A.fields.estado, A.fields.tesoreria, A.fields.lineas]);
  const vigentes = asientos.filter((a) => a.fields[A.fields.estado] === "Vigente");
  const lineaIds = asientos.flatMap((a) => idsDe(a.fields[A.fields.lineas]));
  const lineas = new Map((await leerTodos(L.id, lineaIds, [L.fields.asiento, L.fields.cuenta, L.fields.importeMonedaOriginal])).map((r) => [r.id, r.fields]));
  const deudores = vigentes.length === 0 ? undefined : (await cuentas()).find((c) => c.codigo === CUENTAS_SISTEMA.deudoresPorVentas)?.id;
  return cobranzas.flatMap((m) => {
    const suyos = vigentes
      .filter((a) => idsDe(a.fields[A.fields.tesoreria]).includes(m.id))
      .map((a) => ({
        lineas: idsDe(a.fields[A.fields.lineas]).flatMap((id) => {
          const f = lineas.get(id);
          if (!f || !idsDe(f[L.fields.asiento]).includes(a.id)) return [];
          const importe = f[L.fields.importeMonedaOriginal];
          return [{ cuenta: idsDe(f[L.fields.cuenta])[0] ?? null, importeOriginal: typeof importe === "number" ? importe : null }];
        }),
      }));
    const motivos = Object.values(motivosDeCobranzaIncompleta(suyos, aplicaciones.filter((f) => f.movimiento === m.id), deudores)).filter((x): x is string => x !== null);
    return motivos.length > 0 ? [{ movimientoId: m.id, motivo: motivos.join("; ") }] : [];
  });
}

// ── Pendientes ──────────────────────────────────────────────────────────────

/** Las Ventas de un Cliente que se pueden cobrar y, aparte, las que no (con el motivo). Aplicaciones se lee UNA vez, estricta. */
export async function pendientesDeCobranza(tipo: string | null, clienteId: string | null): Promise<ServiceResult<PendientesDeCobranza>> {
  if (tipo !== "cobranza") return fail(400, M.tipoPendientes);
  if (!clienteId || !RECORD_ID_RE.test(clienteId)) return fail(400, M.clientePendientes);
  const cliente = await leerCliente(clienteId);
  if (!cliente) return fail(404, M.clienteNoExiste);
  let ventas: Map<string, VentaLeida>;
  let incompletas: CobranzaIncompleta[];
  try {
    const todas = await leerAplicaciones();
    ventas = await leerVentas(cliente.ventas, async () => agruparPorComprobante("venta", todas));
    incompletas = await cobranzasIncompletas(clienteId, cliente.movimientos, todas, cargarCuentas);
  } catch (err) {
    if (err instanceof AplicacionMalFormada) {
      log("Aplicación mal formada: no se listan los pendientes", { aplicacion: err.registro });
      return fail(500, err.message);
    }
    if (err instanceof CobranzaSinLeer) {
      log("Cobranza anterior con asiento o líneas sin leer: no se listan los pendientes", { cliente: clienteId });
      return fail(503, M.cobranzaSinLeer);
    }
    log("No se pudieron leer los pendientes", { cliente: clienteId });
    return fail(503, APLICACIONES_MESSAGES.listaNoLeida);
  }
  const cobrables: VentaCobrable[] = [];
  const noDisponibles: VentaNoDisponible[] = [];
  for (const v of ventas.values()) {
    if (!v.clientes.includes(clienteId)) continue;
    const motivo = motivoNoCobrable(v);
    if (motivo) noDisponibles.push({ id: v.id, comprobante: v.comprobante, fecha: v.fecha, motivo });
    else {
      const { s, tc } = v as Cobrable;
      cobrables.push({ id: v.id, comprobante: v.comprobante, fecha: v.fecha, moneda: s.moneda, tc, total: s.total, aplicado: s.total - s.saldo, saldo: s.saldo });
    }
  }
  const orden = <T extends { fecha: string | null; comprobante: string }>(a: T, b: T) => (a.fecha ?? "").localeCompare(b.fecha ?? "") || a.comprobante.localeCompare(b.comprobante);
  return { ok: true, data: { tipo: "cobranza", cliente: { id: clienteId, nombre: cliente.nombre }, ventas: cobrables.sort(orden), noDisponibles: noDisponibles.sort(orden), cobranzasIncompletas: incompletas } };
}

// ── Pedidos repetidos (C4) ──────────────────────────────────────────────────

export const VIGENCIA_PEDIDO_MS = 10 * 60 * 1000;
/** Vida máxima de un pedido en curso (muy por encima de `maxDuration` = 120 s): uno que nunca termina no queda para siempre. */
export const VIGENCIA_EN_CURSO_MS = 15 * 60 * 1000;
/** Tope de pedidos recordados por instancia. */
export const MAX_PEDIDOS = 5000;
type Resultado = ServiceResult<CobranzaRegistrada>;
interface Pedido {
  huella: string;
  vence: number;
  /** null = en curso. */
  resultado: Resultado | null;
}
/** Por actor y `requestId`. Solo en memoria de esta instancia (ver AGENTS.md). */
const pedidos = new Map<string, Pedido>();

/** Para tests. */
export function olvidarPedidos(): void {
  pedidos.clear();
}

/**
 * Hace lugar para un pedido nuevo (los vencidos ya se sacaron): salen los terminados más viejos. Uno en
 * curso nunca sale antes de vencer; false = el tope está ocupado entero por pedidos en curso.
 */
function hacerLugar(tope: number): boolean {
  while (pedidos.size >= tope) {
    let viejo: [string, number] | null = null;
    for (const [k, p] of pedidos) if (p.resultado && (viejo === null || p.vence < viejo[1])) viejo = [k, p.vence];
    if (!viejo) return false;
    pedidos.delete(viejo[0]);
  }
  return true;
}

/** JSON con las claves ordenadas: el mismo pedido da la misma huella. */
const estable = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

export interface OpcionesCobranza {
  deps?: Deps;
  now?: () => number;
  /** Para tests: el tope de `MAX_PEDIDOS`. */
  maxPedidos?: number;
}

/**
 * Registra una cobranza. Un `requestId` repetido POR EL MISMO ACTOR (≈ 10 minutos) nunca crea otra (otro
 * actor con el mismo identificador es otro pedido y no ve nada de este): devuelve el primer
 * resultado, o 409 si el primero sigue en curso o los datos son otros. Un rechazo que no dejó nada
 * escrito libera el identificador (se puede corregir y reenviar); un 500 después de escribir, no.
 * Sin una identidad (email no vacío) → AuthError 401, antes de mirar nada.
 */
export async function registrarCobranza(body: Record<string, unknown>, actor: Actor, opciones: OpcionesCobranza = {}): Promise<Resultado> {
  // Primero la identidad: sin ella no hay clave propia en la memoria de pedidos.
  const email: unknown = (actor as Actor | null | undefined)?.email;
  if (typeof email !== "string" || email.trim() === "") throw new AuthError(401, AUTH_MESSAGES.noSession);
  const now = opciones.now ?? Date.now;
  const { requestId, ...resto } = body;
  if (typeof requestId !== "string" || !UUID_RE.test(requestId)) return fail(400, M.requestId);
  for (const [k, p] of pedidos) if (p.vence <= now()) pedidos.delete(k);
  // El actor es la identidad de «Creado por» (el email de la sesión).
  const clave = JSON.stringify([email.trim().toLowerCase(), requestId.toLowerCase()]);
  const huella = estable(resto);
  const previo = pedidos.get(clave);
  if (previo) {
    if (previo.huella !== huella) return fail(409, M.repetido);
    return previo.resultado ?? fail(409, M.enCurso);
  }
  if (!hacerLugar(opciones.maxPedidos ?? MAX_PEDIDOS)) return fail(503, M.demasiadosPedidos);
  const pedido: Pedido = { huella, vence: now() + VIGENCIA_EN_CURSO_MS, resultado: null };
  pedidos.set(clave, pedido);
  // Si este pedido venció en curso, la clave puede ser ya de otro: solo se toca la entrada propia.
  const esPropia = () => pedidos.get(clave) === pedido;
  const estado = { escribio: false };
  let resultado: Resultado;
  try {
    resultado = await registrar(resto, actor, opciones.deps ?? {}, estado);
  } catch (err) {
    // Antes de escribir: el error sigue su camino (adminRoute) y el identificador queda libre.
    if (!estado.escribio) {
      if (esPropia()) pedidos.delete(clave);
      throw err;
    }
    log("Error no esperado después de empezar a escribir", { error: err instanceof Error ? err.name : "desconocido" });
    resultado = fail(500, M.incompleta("sin confirmar", "no sabemos qué quedó guardado"));
  }
  if (!esPropia()) return resultado;
  if (resultado.ok || (estado.escribio && resultado.status === 500)) Object.assign(pedido, { resultado, vence: now() + VIGENCIA_PEDIDO_MS });
  else pedidos.delete(clave);
  return resultado;
}

// ── Alta ────────────────────────────────────────────────────────────────────

/** Texto es-AR → centavos mayores a 0 con hasta 2 decimales, o null. */
function centavos(v: unknown): number | null {
  const n = typeof v === "string" ? parseNumberInput(v) : null;
  return n !== null && esImporteGuardado(n) ? toCents(n) : null;
}

const esObjeto = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

interface Cabecera {
  fecha: string;
  clienteId: string;
  cliente: { nombre: string; movimientos: string[] };
  cuentas: CuentaContable[];
  caja: { id: string; moneda: MonedaLinea; importe: number };
}

/** Pasos 2 a 4: fecha y mes abierto, Cliente, cuenta de Caja y Bancos e importe cobrado. */
async function validarCabecera(body: Record<string, unknown>): Promise<Cabecera | Extract<Resultado, { ok: false }>> {
  const { fecha, clienteId, cuentaId } = body;
  if (!isIsoDate(fecha)) return fail(400, M.fecha);
  const mes = await verificarMesAbierto(fecha);
  if (!mes.ok) return fail(409, mes.error);
  if (typeof clienteId !== "string" || !RECORD_ID_RE.test(clienteId)) return fail(400, M.cliente);
  const cliente = await leerCliente(clienteId);
  if (!cliente) return fail(400, M.clienteNoExiste);
  if (typeof cuentaId !== "string" || !RECORD_ID_RE.test(cuentaId)) return fail(400, M.cuenta);
  const cuentas = await cargarCuentas();
  const cuenta = cuentas.find((c) => c.id === cuentaId);
  if (!cuenta) return fail(400, M.cuentaNoExiste);
  if (!cuenta.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo)) return fail(400, M.cuentaNoCaja(cuenta.codigo));
  if (!cuenta.imputable || cuenta.estado !== "Activa") return fail(400, M.cuentaNoUsable(cuenta.codigo));
  if (cuenta.moneda !== "ARS" && cuenta.moneda !== "USD") return fail(400, M.cuentaMoneda(cuenta.codigo));
  const importe = centavos(body.importe);
  if (importe === null) return fail(400, M.importe);
  return { fecha, clienteId, cliente, cuentas, caja: { id: cuenta.id, moneda: cuenta.moneda, importe } };
}

const colasDeCliente = new Map<string, Promise<unknown>>();

/** En fila las cobranzas de un mismo Cliente (solo en esta instancia). */
async function enExclusivaDeCliente<T>(clienteId: string, fn: () => Promise<T>): Promise<T> {
  const actual = (colasDeCliente.get(clienteId) ?? Promise.resolve()).then(fn);
  const cola = actual.catch(() => undefined);
  colasDeCliente.set(clienteId, cola);
  try {
    return await actual;
  } finally {
    if (colasDeCliente.get(clienteId) === cola) colasDeCliente.delete(clienteId);
  }
}

function registrar(body: Record<string, unknown>, actor: Actor, deps: Deps, estado: { escribio: boolean }): Promise<Resultado> {
  const alta = () => registrarEnFila(body, actor, deps, estado);
  return typeof body.clienteId === "string" && RECORD_ID_RE.test(body.clienteId) ? enExclusivaDeCliente(body.clienteId, alta) : alta();
}

async function registrarEnFila(body: Record<string, unknown>, actor: Actor, deps: Deps, estado: { escribio: boolean }): Promise<Resultado> {
  const cabecera = await validarCabecera(body);
  if ("ok" in cabecera) return cabecera;
  const pedidas = Array.isArray(body.aplicaciones) ? body.aplicaciones : [];
  const ids = [...new Set(pedidas.flatMap((a) => (esObjeto(a) && typeof a.ventaId === "string" && RECORD_ID_RE.test(a.ventaId) ? [a.ventaId] : [])))];
  if (pedidas.length > MAX_VENTAS_POR_COBRANZA) return fail(400, M.demasiadasVentas);
  const refs: OrigenRef[] = porVenta(ids, (id) => id).map((id) => ({ tabla: "ventas", id }));
  return conCandados(refs, () => validarYEscribir(body, cabecera, ids, actor, deps, estado));
}

interface Preparada {
  campos: Fields;
  asiento: AsientoInput;
  filas: FilaAplicacion[];
  respuesta: Omit<CobranzaRegistrada, "movimientoId" | "asientoId">;
}

/** Pasos 5 a 10 (bajo los candados): todo se valida contra lo que hay AHORA, sin escribir. */
async function preparar(body: Record<string, unknown>, c: Cabecera, ids: readonly string[]): Promise<Preparada | Extract<Resultado, { ok: false }>> {
  // Aplicaciones, una sola lectura (estricta) para la guarda y para los saldos.
  const todas = await leerAplicaciones();
  // Con una cobranza del Cliente a medias no se registra otra: su saldo no es confiable.
  const incompletas = await cobranzasIncompletas(c.clienteId, c.cliente.movimientos, todas, async () => c.cuentas);
  if (incompletas.length > 0) return fail(409, M.clienteIncompleto(incompletas));
  // 5. Cada Venta: forma, existe, es del Cliente, se puede cobrar.
  const crudas = Array.isArray(body.aplicaciones) ? body.aplicaciones : null;
  if (!crudas || crudas.length === 0) return fail(400, M.sinVentas);
  if (!crudas.every((a) => esObjeto(a) && typeof a.ventaId === "string" && RECORD_ID_RE.test(a.ventaId))) return fail(400, M.formato);
  const pedidas = crudas as { ventaId: string; importe?: unknown }[];
  const ventas = await leerVentas(ids, async () => agruparPorComprobante("venta", todas));
  const elegidas: Cobrable[] = [];
  for (const { ventaId } of pedidas) {
    const v = ventas.get(ventaId);
    if (!v) return fail(404, M.ventaNoExiste);
    if (v.clientes.length !== 1 || v.clientes[0] !== c.clienteId) return fail(409, M.ventaDeOtroCliente);
    const motivo = motivoNoCobrable(v);
    if (motivo) return fail(409, M.ventaNoCobrable(v.comprobante, motivo));
    elegidas.push(v as Cobrable);
  }
  // 6. Una sola moneda.
  const moneda = elegidas[0].s.moneda;
  if (elegidas.some((v) => v.s.moneda !== moneda)) return fail(400, M.monedas);
  // 7. Retenciones: cuentas del conjunto, importes en pesos.
  const sufridas: readonly string[] = CUENTAS_SISTEMA.retencionesSufridasCobranzas;
  const listaRet = body.retenciones === undefined || body.retenciones === null ? [] : body.retenciones;
  if (!Array.isArray(listaRet)) return fail(400, M.formato);
  if (listaRet.length > MAX_RETENCIONES_POR_COBRANZA) return fail(400, M.demasiadasRetenciones);
  const retenciones: Retencion[] = [];
  for (const r of listaRet) {
    if (!esObjeto(r) || typeof r.cuentaId !== "string") return fail(400, M.formato);
    const cuenta = c.cuentas.find((x) => x.id === r.cuentaId);
    if (!cuenta) return fail(400, M.cuentaNoExiste);
    if (!sufridas.includes(cuenta.codigo)) return fail(400, TESORERIA_CONTABLE_MESSAGES.retencionSufrida(cuenta.codigo));
    const importe = centavos(r.importe);
    if (importe === null) return fail(400, M.retencionImporte);
    retenciones.push({ cuenta: cuenta.id, importe });
  }
  // 8. Cada importe aplicado: mayor a 0 y hasta el saldo de AHORA.
  const importes: { id: string; importe: number }[] = [];
  for (const [i, p] of pedidas.entries()) {
    const importe = centavos(p.importe);
    if (importe === null) return fail(400, M.aplicadoImporte);
    if (importe > elegidas[i].s.saldo) return fail(409, M.superaSaldo(elegidas[i].comprobante));
    importes.push({ id: p.ventaId, importe });
  }
  // 9. Sin Ventas repetidas.
  if (new Set(pedidas.map((p) => p.ventaId)).size !== pedidas.length) return fail(400, M.repetida);
  // 10. Tipo de cambio, descripción y el asiento (armadores de CC-F6-06a, que corren validarAsiento).
  const conTc = moneda === "USD" || c.caja.moneda === "USD";
  const tcTexto = typeof body.tcAsignado === "string" ? body.tcAsignado.trim() : body.tcAsignado;
  const sinTc = tcTexto === undefined || tcTexto === null || tcTexto === "";
  let tcAsignado: number | null = null;
  if (conTc) {
    tcAsignado = typeof tcTexto === "string" ? parseNumberInput(tcTexto) : null;
    if (!esTcValido(tcAsignado)) return fail(400, MONEDA_MESSAGES.tc);
  } else if (!sinTc) return fail(400, M.tcSobra);
  if (body.descripcion !== undefined && body.descripcion !== null && typeof body.descripcion !== "string") return fail(400, M.formato);
  const descripcion = texto(body.descripcion);
  if (descripcion.length > MAX_DESCRIPCION) return fail(400, M.descripcion);

  const ordenados = porVenta(importes, (x) => x.id);
  const r = armarAsientoCobranza(
    {
      fecha: c.fecha,
      cliente: { id: c.clienteId, nombre: c.cliente.nombre },
      caja: { cuenta: c.caja.id, moneda: c.caja.moneda, importe: c.caja.importe },
      tcAsignado,
      retenciones,
      comprobantes: elegidas.map((v) => ({ tipo: "venta" as const, id: v.id, moneda, total: v.s.total, aplicaciones: [{ venta: v.id, compra: null, importe: v.s.total - v.s.saldo }].filter((a) => a.importe > 0), tercero: c.clienteId, tcLibros: v.tc })),
      importes: ordenados,
      detalle: descripcion,
    },
    c.cuentas,
  );
  if (!r.ok) return fail(400, r.error);

  const campos: Fields = {
    [F.fecha]: c.fecha,
    [F.movimiento]: "Cobranza",
    [F.importe]: c.caja.importe / 100,
    [F.cliente]: [c.clienteId],
    [F.tipoContable]: "Cobranza",
    [F.cuentaContable]: [c.caja.id],
    ...(tcAsignado === null ? {} : { [F.tcAsignado]: tcAsignado }),
    ...(descripcion ? { [F.descripcion]: descripcion } : {}),
  };
  const bad = invalidFieldIds(T.id, campos);
  if (bad.length > 0) {
    log("Payload inválido (bug del servidor)", { campos: bad });
    return fail(500, M.noGuardada);
  }
  const saldos = new Map(elegidas.map((v) => [v.id, v.s.saldo]));
  return {
    campos,
    asiento: { fecha: c.fecha, concepto: r.asiento.concepto, origen: r.asiento.origen, vinculos: { venta: [], compra: [], tesoreria: [] }, lineas: r.asiento.lineas },
    filas: r.aplicaciones,
    respuesta: {
      moneda,
      ventas: ordenados.map(({ id, importe }) => {
        const saldo = saldos.get(id)! - importe;
        return { ventaId: id, aplicado: importe, saldo, estado: saldo === 0 ? ("Cancelada" as const) : ("Pendiente" as const) };
      }),
      diferencia: r.diferencia,
    },
  };
}

/** Tras un alta de movimiento sin respuesta: los movimientos del Cliente que podrían ser ese (solo lectura; nunca se borran). */
async function candidatos(clienteId: string, campos: Fields): Promise<string[]> {
  try {
    const cliente = await leerCliente(clienteId);
    if (!cliente || cliente.movimientos.length === 0) return [];
    const leidos = await leerPorIds(T.id, cliente.movimientos, [F.fecha, F.importe, F.tipoContable, F.asientos]);
    return leidos.filter((r) => r.fields[F.tipoContable] === "Cobranza" && r.fields[F.fecha] === campos[F.fecha] && r.fields[F.importe] === campos[F.importe] && idsDe(r.fields[F.asientos]).length === 0).map((r) => r.id);
  } catch {
    return [];
  }
}

/** Los rechazos del motor que ocurren antes de escribir nada. */
const ANTES_DE_ESCRIBIR = new Set(["validacion", "vinculos", "mesCerrado", "sinOrigen", "yaTieneAsiento"]);

/** ¿Es seguro que el intento fallido no dejó ningún asiento? Lanzado = no se sabe. */
const sinRestos = (f: FalloAsiento | null): boolean =>
  f !== null && (ANTES_DE_ESCRIBIR.has(f.codigo) || (!f.posibleBorrador && (f.codigo === "revertido" || f.codigo === "noVerificado" || f.codigo === "cuentaModificada")));

/**
 * Los borradores que pueden ser de un alta de asiento sin confirmar (solo lectura; nunca se borran por
 * suposición): origen Tesorería, Anulados, sin links, con la fecha y el concepto de este intento. null =
 * no se pudo buscar.
 */
async function borradoresPosibles(asiento: AsientoInput): Promise<string[] | null> {
  try {
    const F_A = A.fields;
    const leidos = await getAirtableClient().list(A.id, {
      fields: [F_A.origen, F_A.estado, F_A.fecha, F_A.concepto, F_A.venta, F_A.compra, F_A.tesoreria],
      filterByFormula: and(eq(F_A.origen, "Tesorería"), eq(F_A.estado, "Anulado")),
    });
    return leidos
      .filter((r) => r.fields[F_A.origen] === "Tesorería" && r.fields[F_A.estado] === "Anulado" && r.fields[F_A.fecha] === asiento.fecha && texto(r.fields[F_A.concepto]) === asiento.concepto.trim())
      .filter((r) => [F_A.venta, F_A.compra, F_A.tesoreria].every((k) => idsDe(r.fields[k]).length === 0))
      .map((r) => r.id);
  } catch {
    return null;
  }
}

interface Hecho {
  movimiento: string;
  asiento: string | null;
  aplicaciones: string[];
}

/**
 * Deshace en orden inverso, SOLO por ID lo que creó este pedido: Aplicaciones, asiento y movimiento. El
 * movimiento se borra solo si ya no lo vincula ningún asiento ni aplicación (propios o ajenos). Devuelve
 * `falla` si quedó todo limpio; si no, 500 con lo que quedó.
 */
async function compensar(h: Hecho, falla: Extract<Resultado, { ok: false }>): Promise<Extract<Resultado, { ok: false }>> {
  const ref: OrigenRef = { tabla: "tesoreria", id: h.movimiento };
  const quedo = (detalle: string) => {
    log("COMPENSACIÓN INCOMPLETA", { movimiento: h.movimiento, asiento: h.asiento, aplicaciones: h.aplicaciones, detalle });
    return fail(500, M.incompleta(h.movimiento, detalle));
  };
  try {
    const quedan = await new Compensation().discardVerified(AP.id, h.aplicaciones, AP.fields.importeAplicado);
    if (quedan.length > 0) return quedo(`quedan las aplicaciones ${quedan.join(", ")}${h.asiento ? ` y el asiento ${h.asiento}` : ""}`);
    if (h.asiento) {
      const b = await borrarAsientoPorId(ref, h.asiento);
      if (!b.ok) return quedo(`queda el asiento ${h.asiento}`);
    }
    const asientos = await leerAsientosDeOrigen(ref);
    if (asientos === null) return falla; // el movimiento ya no existe
    const filas = (await aplicacionesDeMovimiento(h.movimiento)) ?? [];
    const colgados = [...asientos.map((a) => `asiento ${a.id}`), ...filas.map((f) => `aplicación ${f.id}`)];
    if (colgados.length > 0) return quedo(`el movimiento tiene registros que este pedido no creó o no puede identificar: ${colgados.join(", ")}`);
    const sigue = await new Compensation().discardVerified(T.id, [h.movimiento], F.fecha);
    if (sigue.length > 0) return quedo("no se pudo borrar el movimiento");
  } catch {
    return quedo("no se pudo comprobar qué quedó");
  }
  return falla;
}

/** La relectura final: el movimiento, un solo asiento Vigente (el propio) con las líneas esperadas y las Aplicaciones. */
async function releer(h: Hecho & { asiento: string }, p: Preparada): Promise<string | null> {
  injectFault("cobranza:verificar");
  const ref: OrigenRef = { tabla: "tesoreria", id: h.movimiento };
  const r = await getAirtableClient().get(T.id, h.movimiento, { fields: Object.keys(p.campos) });
  if (!r || !mismosCampos(p.campos, r.fields)) return "movimiento";
  const vigentes = ((await leerAsientosDeOrigen(ref)) ?? []).filter((a) => a.estado === "Vigente");
  if (vigentes.length !== 1 || vigentes[0].id !== h.asiento) return "asiento Vigente";
  if ((await estadoDelAsiento(ref, p.asiento.lineas)) !== "alDia") return "líneas";
  const filas = (await aplicacionesDeMovimiento(h.movimiento)) ?? [];
  const resumen = (xs: readonly FilaAplicacion[]) => estable(porVenta(xs.map((f) => [f.venta, f.compra, f.importe]), (x) => String(x[0])));
  const propias = filas.every((f) => h.aplicaciones.includes(f.id));
  return propias && filas.length === h.aplicaciones.length && resumen(filas) === resumen(p.filas) ? null : "aplicaciones";
}

async function validarYEscribir(body: Record<string, unknown>, c: Cabecera, ids: readonly string[], actor: Actor, deps: Deps, estado: { escribio: boolean }): Promise<Resultado> {
  let p: Preparada;
  try {
    const preparada = await preparar(body, c, ids);
    if ("ok" in preparada) return preparada;
    p = preparada;
  } catch (err) {
    if (err instanceof AplicacionMalFormada) return fail(500, err.message);
    if (err instanceof CobranzaSinLeer) {
      log("Cobranza anterior con asiento o líneas sin leer: no se registra otra", { cliente: c.clienteId });
      return fail(503, M.cobranzaSinLeer);
    }
    log("No se pudo validar la cobranza", { cliente: c.clienteId });
    return fail(503, M.noLeido);
  }

  // (a) El movimiento. Un alta nunca se reintenta.
  estado.escribio = true;
  const tx = new Compensation();
  let movimiento: string;
  try {
    injectFault("cobranza:movimiento");
    movimiento = await tx.create(T.id, p.campos);
  } catch (err) {
    if (pedidoNoAplicado(err)) return fail(503, M.noGuardada);
    const posibles = await candidatos(c.clienteId, p.campos);
    log("Alta del movimiento sin respuesta: pudo aplicarse", { cliente: c.clienteId, posibles });
    return fail(500, M.movimientoIncierto(posibles));
  }

  const ref: OrigenRef = { tabla: "tesoreria", id: movimiento };
  return enExclusivaDeOrigen<Resultado>(ref, async () => {
    const hecho: Hecho = { movimiento, asiento: null, aplicaciones: [] };
    // (b) El asiento.
    let guardado: Awaited<ReturnType<typeof guardarAsiento>> | null = null;
    try {
      injectFault("cobranza:asiento");
      guardado = await guardarAsiento({ ...p.asiento, vinculos: { venta: [], compra: [], tesoreria: [movimiento] } }, actor, deps);
    } catch {
      log("El alta del asiento lanzó un error", { movimiento });
    }
    if (!guardado?.ok) {
      if (sinRestos(guardado)) return compensar(hecho, guardado!.status !== 500 ? fail(guardado!.status, guardado!.error) : fail(503, M.noGuardada));
      // Pudo quedar un asiento sin vincular: se buscan los candidatos para nombrarlos.
      const borradores = await borradoresPosibles(p.asiento);
      log("Alta del asiento sin confirmar", { movimiento, borradores });
      const limpio = fail(500, borradores === null ? M.borradorSinBuscar(movimiento) : borradores.length > 0 ? M.conBorrador(movimiento, borradores) : M.sinBorrador(movimiento));
      const r = await compensar(hecho, limpio);
      return r === limpio ? r : fail(500, M.y(r.error, borradores));
    }
    hecho.asiento = guardado.data.id;
    // (c) Las Aplicaciones (se validan otra vez adentro y compensan lo suyo).
    let aplicadas: Awaited<ReturnType<typeof crearAplicaciones>> | null = null;
    try {
      aplicadas = await crearAplicaciones(movimiento, p.filas);
    } catch {
      log("El alta de las aplicaciones lanzó un error", { movimiento });
    }
    if (!aplicadas || (!aplicadas.ok && aplicadas.status === 500)) {
      // Puede haber aplicaciones que no se pueden identificar: no se borra nada a ciegas.
      log("Aplicaciones sin confirmar: no se borra nada", { movimiento, asiento: hecho.asiento });
      return fail(500, M.incompleta(movimiento, `quedan el movimiento y el asiento ${hecho.asiento}; las aplicaciones quedaron sin confirmar`));
    }
    if (!aplicadas.ok) return compensar(hecho, fail(aplicadas.status, aplicadas.error));
    hecho.aplicaciones = aplicadas.data.ids;
    // (d) Relectura.
    let motivo: string | null;
    try {
      motivo = await releer(hecho as Hecho & { asiento: string }, p);
    } catch {
      motivo = "ilegible";
    }
    if (motivo) {
      log("La cobranza releída no coincide; se deshace", { movimiento, motivo });
      return compensar(hecho, fail(503, M.noGuardada));
    }
    return { ok: true, data: { movimientoId: movimiento, asientoId: hecho.asiento, ...p.respuesta } };
  });
}
