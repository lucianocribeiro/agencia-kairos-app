import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import { eq, or } from "@/lib/airtable/formula";
import { REFERENCE_FIELDS, TABLES } from "@/lib/airtable/schema";
import { TANDA_MAX } from "@/lib/ventas-compras/tandas";
import type { CompraReparable } from "@/lib/ventas-compras/types";

import { cuentasCategoriaCompras, formaDePagoPorDefecto, type AsientoCompra } from "../compras";
import { esAsignacion, socioDeAsignacion, type ContextoContableCompras } from "../compras-importacion";
import { ventasConAsientoVigente } from "../integridad";
import { leerPorIds, type Actor, type Deps, type FalloAsiento } from "./asientos";
import { cargarCuentasCompras } from "./cuentas-compras";
import { asientosQueQuedanDe, borrarNuevosDe, conAsientoVigenteDe, guardarAsientosDe, revertirAsientosPropiosDe, type PropioDe } from "./importacion-asientos";
import { leerCuentasPorDefecto } from "./parametros-cuentas";

/**
 * Importación de Compras con asiento (CC-F6-05b), la parte que toca la contabilidad. Espejo de
 * `ventas-importacion.ts` (servidor): `lib/ventas-compras/server/service.ts` no nombra campos contables;
 * los links «Categoría cuenta», «Forma de pago» y «Cuenta Otros Tributos», la «Asignación» y los asientos
 * de Compras se escriben solo desde acá. Las cuentas salen SOLO de `cargarCuentasCompras`.
 */

const C = TABLES.compras;
const S = TABLES.socios;

export const COMPRAS_IMPORTACION_MESSAGES = {
  porDefectoNoSirve: (codigo: string) =>
    `La «Cuenta de egresos por defecto» (${codigo}) no se puede usar en una compra (tiene que ser de gastos, bienes de uso o gastos pagados por adelantado, imputable, activa, aceptar pesos y no ser regularizadora): elegí la cuenta de cada fila.`,
  /**
   * Guarda temporal de CC-F6-05b (`GUARDA_ASIENTO_COMPRAS_05B`): editar lo que va en el asiento de una
   * Compra que ya lo tiene, o borrarla, llega en CC-F6-05c.
   */
  edicionConAsiento:
    "Esta compra ya tiene su asiento contable: por ahora no se pueden cambiar sus cuentas, Forma de pago, Proyecto, UN ni Proveedor (llega en un paso posterior). Sí podés cambiar la Asignación, el Mes devengado y las Observaciones.",
  borradoConAsiento: "Esta compra ya tiene su asiento contable: por ahora no se puede borrar (llega en un paso posterior).",
  asientoNoVerificado: "No pudimos verificar el asiento de la compra. Probá de nuevo.",
  asignacionSinSocio: (sigla: string) => `No hay un único socio con la sigla ${sigla} en Maestros › Socios: no se puede asignar la compra.`,
  asignacionYSocio: "La Asignación y el socio elegidos no coinciden.",
  socioSinAsignacion: "Ese socio no corresponde a ninguna Asignación (Corporativo, SK o LR).",
} as const;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** El socio de cada sigla de la Asignación (SK, LR); null si no hay exactamente uno. Lanza si no se puede leer. */
async function leerSociosAsignacion(): Promise<ContextoContableCompras["sociosAsignacion"]> {
  const registros = await getAirtableClient().list(S.id, { fields: [S.fields.sigla] });
  const de = (sigla: string) => {
    const iguales = registros.filter((r) => text(r.fields[S.fields.sigla]).toUpperCase() === sigla);
    return iguales.length === 1 ? iguales[0].id : null;
  };
  return { SK: de("SK"), LR: de("LR") };
}

/**
 * El Plan de cuentas para Compras (`cargarCuentasCompras`: con la marca Regularizadora y el nombre), la
 * «Cuenta de egresos por defecto» (solo si es válida como Categoría de una compra), la Forma de pago por
 * defecto (Proveedores, por CUENTAS_SISTEMA) y los socios de la Asignación.
 */
export async function cargarContextoContableCompras(): Promise<ContextoContableCompras> {
  const [cargado, sociosAsignacion] = await Promise.all([cargarCuentasCompras(), leerSociosAsignacion()]);
  const plan = [...cargado].sort((a, b) => a.codigo.localeCompare(b.codigo, "es", { numeric: true }));
  const { egresos } = await leerCuentasPorDefecto(plan);
  const pago = formaDePagoPorDefecto(plan)?.id ?? null;
  const base = { plan, formaDePagoPorDefecto: pago, sociosAsignacion };
  if (!egresos.cuenta) return { ...base, cuentaPorDefecto: null, avisoPorDefecto: egresos.aviso };
  const sirve = cuentasCategoriaCompras(plan).some((c) => c.id === egresos.cuenta!.id);
  return sirve
    ? { ...base, cuentaPorDefecto: egresos.cuenta.id, avisoPorDefecto: null }
    : { ...base, cuentaPorDefecto: null, avisoPorDefecto: COMPRAS_IMPORTACION_MESSAGES.porDefectoNoSirve(egresos.cuenta.codigo) };
}

/**
 * Lo que se escribe en una Compra nueva además de las columnas ARCA (uno o ninguno en cada link):
 * «Categoría cuenta», «Forma de pago», «Cuenta Otros Tributos» (si hay), «Asignación» y, por compatibilidad
 * con los reportes viejos hasta F6-08/F6-10, «Imputar a socio» = el socio de la Asignación (SK o LR;
 * Corporativo no escribe nada). La Categoría vieja (→ Categorías) no se escribe.
 */
export function camposContablesCompra(c: { categoria: string; formaDePago: string; otrosTributos: string | null; asignacion: string; socio: string | null }): Fields {
  const F = C.fields;
  return {
    [F.categoriaCuenta]: [c.categoria],
    [F.formaDePago]: [c.formaDePago],
    ...(c.otrosTributos ? { [F.cuentaOtrosTributos]: [c.otrosTributos] } : {}),
    [F.asignacion]: c.asignacion,
    ...(c.socio ? { [F.socio]: [c.socio] } : {}),
  };
}

/**
 * Edición de la Asignación desde Comprobantes (CC-F6-05b, sigue editable con asiento: nunca lo cambia).
 * Mantiene coherentes «Asignación» e «Imputar a socio» (legado): mandar `asignacion` escribe los dos;
 * mandar solo `socio` (la pantalla vieja) también actualiza la Asignación (SK/LR por la sigla del socio;
 * vacío = Corporativo). Las dos a la vez tienen que coincidir. `{ error }` → 400.
 */
export async function camposAsignacionCompra(cambio: { asignacion?: string; socio?: string }): Promise<{ campos: Fields } | { error: string }> {
  const F = C.fields;
  const M = COMPRAS_IMPORTACION_MESSAGES;
  const sociosAsignacion = await leerSociosAsignacion();
  if (cambio.asignacion !== undefined) {
    const asignacion = cambio.asignacion === "" ? "Corporativo" : cambio.asignacion;
    if (!esAsignacion(asignacion)) return { error: M.asignacionSinSocio(asignacion) };
    const s = socioDeAsignacion(asignacion, { sociosAsignacion });
    if ("error" in s) return { error: M.asignacionSinSocio(asignacion) };
    if (cambio.socio !== undefined && (cambio.socio || null) !== s.socio) return { error: M.asignacionYSocio };
    return { campos: { [F.asignacion]: asignacion, [F.socio]: s.socio ? [s.socio] : [] } };
  }
  if (cambio.socio === undefined) return { campos: {} };
  if (cambio.socio === "") return { campos: { [F.asignacion]: "Corporativo", [F.socio]: [] } };
  const sigla = (["SK", "LR"] as const).find((k) => sociosAsignacion[k] === cambio.socio);
  if (!sigla) return { error: M.socioSinAsignacion };
  return { campos: { [F.asignacion]: sigla, [F.socio]: [cambio.socio] } };
}

/** Una Compra existente por Clave ARCA, con lo que la importación necesita saber de su asiento. */
export interface CompraImportada extends CompraReparable {
  clave: string;
  /** Tiene «Categoría cuenta» (la creó la importación con asiento). */
  conCuenta: boolean;
  /** Algún asiento Vigente la vincula. */
  conVigente: boolean;
}

/**
 * Las Compras cuyas Claves ARCA están en `claves`, con el estado de su asiento (Compras › «Asientos» y el
 * Estado de cada asiento, que además tiene que vincular a la Compra). LANZA si una lectura falla: quien
 * llama falla cerrado (503). Si hay Claves repetidas en la base, la primera.
 *
 * Costo: con hasta `TANDA_MAX` Claves (la confirmación de una tanda) se filtra por fórmula en Airtable
 * (una página); con más (la vista previa de un archivo) se lee la tabla entera, como Ventas. El filtro
 * por Clave se repite acá, así que el resultado no depende de la fórmula.
 */
export async function leerComprasImportadas(claves: ReadonlySet<string>): Promise<Map<string, CompraImportada>> {
  const F = C.fields;
  const out = new Map<string, CompraImportada>();
  if (claves.size === 0) return out;
  const registros = await getAirtableClient().list(C.id, {
    fields: [F.claveArca, F.categoriaCuenta, F.cuentaOtrosTributos, F.formaDePago, F.asientos, F.proyecto, F.unidadNegocio, F.proveedor, F.asignacion],
    ...(claves.size <= TANDA_MAX ? { filterByFormula: or(...[...claves].map((c) => eq(F.claveArca, c))) } : {}),
  });
  const delArchivo = registros.filter((r) => claves.has(text(r.fields[F.claveArca])));
  const vinculados = delArchivo.flatMap((r) => ids(r.fields[F.asientos]));
  const A = TABLES.asientos;
  const asientos = vinculados.length === 0 ? [] : await leerPorIds(A.id, vinculados, [A.fields.estado, A.fields.compra]);
  // `ventasConAsientoVigente` solo mira el Estado y el link al origen (acá, Compra).
  const conVigente = ventasConAsientoVigente(asientos.map((a) => ({ estado: typeof a.fields[A.fields.estado] === "string" ? (a.fields[A.fields.estado] as string) : null, venta: ids(a.fields[A.fields.compra]) })));
  for (const r of delArchivo) {
    const clave = text(r.fields[F.claveArca]);
    if (out.has(clave)) continue;
    const cuenta = ids(r.fields[F.categoriaCuenta])[0] ?? null;
    out.set(clave, {
      id: r.id,
      clave,
      cuenta,
      cuentaOt: ids(r.fields[F.cuentaOtrosTributos])[0] ?? null,
      formaDePago: ids(r.fields[F.formaDePago])[0] ?? null,
      proyecto: ids(r.fields[F.proyecto])[0] ?? null,
      unidadNegocio: ids(r.fields[F.unidadNegocio])[0] ?? null,
      proveedor: ids(r.fields[F.proveedor])[0] ?? null,
      asignacion: text(r.fields[F.asignacion]) || null,
      conCuenta: cuenta !== null,
      conVigente: conVigente.has(r.id),
    });
  }
  return out;
}

/** Compra incompleta de la importación: «Categoría cuenta» y sin asiento Vigente. Las viejas (sin cuenta) nunca. */
export const faltaAsientoCompra = (c: Pick<CompraImportada, "conCuenta" | "conVigente">) => c.conCuenta && !c.conVigente;

/** Lo que guarda la Compra para su reparación («Falta asiento»). */
export const reparableDeCompra = (c: CompraImportada): CompraReparable => ({
  id: c.id,
  cuenta: c.cuenta,
  cuentaOt: c.cuentaOt,
  formaDePago: c.formaDePago,
  proyecto: c.proyecto,
  unidadNegocio: c.unidadNegocio,
  proveedor: c.proveedor,
  asignacion: c.asignacion,
});

/**
 * Estado de las Claves de un archivo, desde la base: `conAsiento` = Compras con asiento Vigente;
 * `pendientes` = Claves que no están en la base o están como «Falta asiento». LANZA si no se puede leer.
 */
export async function estadoDeClavesCompras(claves: ReadonlySet<string>): Promise<{ conAsiento: number; pendientes: number }> {
  const compras = await leerComprasImportadas(claves);
  let conAsiento = 0;
  let pendientes = 0;
  for (const clave of claves) {
    const c = compras.get(clave);
    if (!c || faltaAsientoCompra(c)) pendientes++;
    if (c?.conVigente) conAsiento++;
  }
  return { conAsiento, pendientes };
}

export type ResultadoAsientosCompras =
  | { ok: true; propios: PropioDe[]; yaTenian: string[] }
  | { ok: false; indice: number; fallo: FalloAsiento | { error: string }; propios: PropioDe[]; yaTenian: string[]; fallida: string };

/** Guarda el asiento de cada Compra, en secuencia (ver `guardarAsientosDe`). Puntos de falla «import:compras:asiento:<i>». */
export async function guardarAsientosDeCompras(
  items: readonly { compraId: string; asiento: AsientoCompra }[],
  actor: Actor,
  opciones: { antes?: (indice: number) => void; deps?: Deps } = {},
): Promise<ResultadoAsientosCompras> {
  return guardarAsientosDe("compras", items.map((x) => ({ origenId: x.compraId, asiento: x.asiento })), actor, opciones);
}

/** Revierte SOLO asientos propios de Compras, por ID (ver `revertirAsientosPropiosDe`). Nunca lanza. */
export const revertirAsientosPropiosCompras = (propios: readonly PropioDe[], deps?: Deps) => revertirAsientosPropiosDe("compras", propios, deps);

/** Borra las Compras creadas por este pedido en un rollback, bajo el candado del origen (ver `borrarNuevosDe`). Nunca lanza. */
export const borrarComprasNuevas = (compraIds: readonly string[], asientosPropios: ReadonlySet<string>, borrar: (id: string) => Promise<boolean>) =>
  borrarNuevosDe("compras", compraIds, asientosPropios, borrar);

/** Los asientos que todavía vinculan a cada Compra, para el log. Nunca lanza. */
export const asientosQueQuedanCompras = (compraIds: readonly string[]) => asientosQueQuedanDe("compras", compraIds);

/** ¿La Compra tiene un asiento Vigente? null = no se pudo leer (fail-closed). Para las guardas de CC-F6-05b. */
export const compraConAsientoVigente = (id: string) => conAsientoVigenteDe("compras", id);

// ── Proveedores nuevos de una tanda (CC-F6-05b-FIX1) ─────────────────────────────────────────────

const PR = TABLES.proveedores;

/**
 * TODOS los links de un Proveedor (leídos del esquema, no adivinados): los inversos que `REFERENCE_FIELDS`
 * usa para no dejar borrar un proveedor en uso (Compras, Tesorería, Líneas de asiento) y su único link
 * propio, «Categoría por defecto». Un proveedor creado por la importación nace solo con Nombre y CUIT.
 */
export const CAMPOS_VINCULOS_PROVEEDOR: readonly string[] = Object.freeze([...REFERENCE_FIELDS.proveedores, PR.fields.categoriaPorDefecto]);

export interface ResultadoBorradoProveedores {
  /** Borrados y verificados por ID (o que ya no estaban). */
  borrados: string[];
  /** Conservados: al releerlos tenían algún link (una Compra, una Línea de asiento, un movimiento…). */
  conVinculos: string[];
  /** No se pudieron releer o borrar: se conservan y se informan. */
  sinVerificar: string[];
}

const tieneVinculos = (fields: Fields) => CAMPOS_VINCULOS_PROVEEDOR.some((f) => Array.isArray(fields[f]) && (fields[f] as unknown[]).length > 0);

/**
 * B-01: borra un proveedor creado por ESTE pedido solo si, releído recién (con todos sus campos de link,
 * después de que las Compras y asientos propios se borraron y verificaron), no lo vincula NADA. Con
 * cualquier link se conserva («proveedor conservado: tiene compras ajenas») sin hacer fallar el rollback del
 * resto. Cada borrado se verifica releyendo por ID con un campo real (reintenta una vez). Nunca lanza.
 * Se llama con el candado de su CUIT tomado (`enExclusivaDeCuits`); entre instancias queda la ventana
 * residual entre la relectura y el DELETE (ver AGENTS.md).
 */
export async function borrarProveedoresSinVinculos(ids: readonly string[]): Promise<ResultadoBorradoProveedores> {
  const client = getAirtableClient();
  const out: ResultadoBorradoProveedores = { borrados: [], conVinculos: [], sinVerificar: [] };
  const sigue = async (id: string): Promise<boolean | null> => {
    try {
      return (await client.get(PR.id, id, { fields: [PR.fields.cuit] })) !== null;
    } catch {
      return null;
    }
  };
  for (const id of ids) {
    let leido;
    try {
      leido = await client.get(PR.id, id, { fields: [PR.fields.cuit, ...CAMPOS_VINCULOS_PROVEEDOR] });
    } catch {
      out.sinVerificar.push(id);
      continue;
    }
    if (leido === null) {
      out.borrados.push(id);
      continue;
    }
    if (tieneVinculos(leido.fields)) {
      out.conVinculos.push(id);
      continue;
    }
    let presente: boolean | null = true;
    for (let intento = 0; intento < 2 && presente !== false; intento++) {
      try {
        await client.delete(PR.id, [id]);
      } catch {
        // se verifica abajo
      }
      presente = await sigue(id);
    }
    (presente === false ? out.borrados : out.sinVerificar).push(id);
  }
  return out;
}

/**
 * B-02a: los proveedores que existen con esos CUITs (relectura de la tabla, CUIT normalizado a dígitos).
 * LANZA si no se puede leer (el que llama reintenta).
 */
export async function proveedoresPorCuits(cuits: readonly string[]): Promise<Map<string, string[]>> {
  const buscados = new Set(cuits);
  const out = new Map<string, string[]>();
  for (const r of await getAirtableClient().list(PR.id, { fields: [PR.fields.cuit] })) {
    const cuit = String(r.fields[PR.fields.cuit] ?? "").replace(/\D/g, "");
    if (buscados.has(cuit)) out.set(cuit, [...(out.get(cuit) ?? []), r.id]);
  }
  return out;
}
