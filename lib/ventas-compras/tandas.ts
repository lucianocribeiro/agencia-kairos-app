/**
 * Confirmación en tandas (CC-F6-04b). Puro y client-safe: lo usan la vista previa (navegador) y los tests.
 *
 * Cada Venta importada lleva su asiento (≈ 15 pedidos a Airtable y ≈ 3,7 s cada uno, medido en la base
 * real), así que una importación grande no entra en un solo pedido. La pantalla manda las filas
 * confirmables en tandas de hasta `TANDA_MAX`, una después de otra; cada tanda es todo o nada en el
 * servidor. Ante la primera tanda que falla se corta: las anteriores quedan importadas (cada Venta con
 * su asiento Vigente) y la que falló se revirtió entera. Reintentar es seguro: la Clave ARCA hace que
 * lo ya importado vuelva como «Ya importada».
 */

/** Máximo de comprobantes nuevos por pedido de confirmación (el servidor responde 400 si llegan más). */
export const TANDA_MAX = 20;

/** Parte la lista en tandas de `tamano` (por defecto TANDA_MAX), en orden. Inyectable para tests y el smoke. */
export function dividirEnTandas<T>(items: readonly T[], tamano: number = TANDA_MAX): T[][] {
  if (!Number.isInteger(tamano) || tamano < 1) throw new Error("tamaño de tanda inválido");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += tamano) out.push(items.slice(i, i + tamano));
  return out;
}

/** Lo que devuelve el servidor por una tanda que salió bien. */
export interface ResultadoTanda {
  importadas: number;
  omitidas: { yaImportadas: number; enParalelo: number };
  /** Ventas «Falta asiento» a las que se les registró el asiento (CC-F6-04b-FIX). */
  reparadas?: number;
  /** Claves pedidas que ya estaban importadas: reintento después de perder la respuesta (CC-F6-04b-FIX2). */
  yaImportadas?: number;
  /** «Falta asiento» que otro pedido completó mientras tanto. */
  yaTeniaAsiento?: number;
  /** Lo que sigue sin importar del archivo después de la tanda (calculado en el servidor). */
  pendientes?: number;
  /** El log de la sincronización no se pudo actualizar (aviso, no error). */
  avisoRegistro?: string;
  /** Compras (CC-F6-05b): proveedores creados por esta tanda. */
  proveedoresCreados?: { nombre: string; cuit: string }[];
}

/** `revertida`: el servidor respondió que la tanda quedó sin cambios o se revirtió entera (CC-F6-05c, `tandaRevertida`). */
export type RespuestaTanda = { ok: true; data: ResultadoTanda } | { ok: false; error: string; revertida?: boolean };

/** Comienzo del texto de un 503 de una reversión PARCIAL (quedaron comprobantes con un asiento ajeno). */
export const REVERSION_PARCIAL = "Se deshizo la tanda salvo";

/**
 * ¿Se puede afirmar que no quedó nada de la tanda? Solo con un 503 del servidor (con su mensaje: «no se
 * escribió nada» / «se revirtió») que no sea una reversión parcial. Un 500 («quedó incompleto»), un corte de
 * red o cualquier otra respuesta no lo prueban: se muestra el mensaje tal cual.
 */
export const tandaRevertida = (status: number | undefined, error: string | undefined): boolean => status === 503 && typeof error === "string" && !error.includes(REVERSION_PARCIAL);

export interface ProgresoTanda {
  /** 0-based. */
  tanda: number;
  tandas: number;
  /** Posiciones 1-based dentro de las filas a importar («Importando 21 a 40 de 87…»). */
  desde: number;
  hasta: number;
  total: number;
  ultima: boolean;
}

export interface ResumenTandas {
  total: number;
  /** Tandas que terminaron bien (en orden, desde la primera). */
  tandasOk: number;
  importadas: number;
  yaImportadas: number;
  enParalelo: number;
  /** La primera tanda que falló (las siguientes no se mandaron); null si salieron todas. */
  fallo: (ProgresoTanda & { error: string; revertida: boolean }) | null;
  /** Lo que falta mandar (desde la tanda que falló, inclusive): para reintentar. */
  pendientes: number;
  reparadas: number;
  /** Claves que ya estaban en la base al llegar su tanda (reintento idempotente u otro pedido): cuentan como hechas. */
  yaEstaban: number;
  /** `pendientes` del servidor en la ÚLTIMA tanda que salió bien (lo que sigue sin importar del archivo); null si no vino. */
  pendientesArchivo: number | null;
  /** Avisos no bloqueantes de las tandas (sin repetir). */
  avisos: string[];
  /** Compras (CC-F6-05b): proveedores creados por las tandas que salieron bien. */
  proveedoresCreados: { nombre: string; cuit: string }[];
}

/** Texto de progreso en es-AR. */
export const progresoTexto = (p: Pick<ProgresoTanda, "desde" | "hasta" | "total">): string =>
  p.total === 1 ? "Importando 1 comprobante…" : `Importando ${p.desde} a ${p.hasta} de ${p.total}…`;

/**
 * Manda las tandas en secuencia y agrega los resultados. Corta en la primera que falla. Nunca lanza:
 * un `enviar` que lanza cuenta como falla de esa tanda.
 */
export async function confirmarEnTandas<T>(
  items: readonly T[],
  enviar: (tanda: T[], progreso: ProgresoTanda) => Promise<RespuestaTanda>,
  opciones: { tamano?: number; onProgreso?: (p: ProgresoTanda) => void } = {},
): Promise<ResumenTandas & { restantes: T[] }> {
  const tandas = dividirEnTandas(items, opciones.tamano);
  const resumen: ResumenTandas & { restantes: T[] } = {
    total: items.length,
    tandasOk: 0,
    importadas: 0,
    yaImportadas: 0,
    enParalelo: 0,
    fallo: null,
    pendientes: 0,
    reparadas: 0,
    yaEstaban: 0,
    pendientesArchivo: null,
    avisos: [],
    proveedoresCreados: [],
    restantes: [],
  };
  let desde = 1;
  for (const [i, tanda] of tandas.entries()) {
    const progreso: ProgresoTanda = { tanda: i, tandas: tandas.length, desde, hasta: desde + tanda.length - 1, total: items.length, ultima: i === tandas.length - 1 };
    opciones.onProgreso?.(progreso);
    let r: RespuestaTanda;
    try {
      r = await enviar(tanda, progreso);
    } catch {
      r = { ok: false, error: "No pudimos conectarnos. Revisá tu conexión y probá de nuevo." };
    }
    if (!r.ok) {
      resumen.fallo = { ...progreso, error: r.error, revertida: r.revertida === true };
      resumen.restantes = tandas.slice(i).flat();
      resumen.pendientes = resumen.restantes.length;
      return resumen;
    }
    resumen.tandasOk++;
    resumen.importadas += r.data.importadas;
    resumen.yaImportadas += r.data.omitidas.yaImportadas;
    resumen.enParalelo += r.data.omitidas.enParalelo;
    resumen.reparadas += r.data.reparadas ?? 0;
    resumen.yaEstaban += (r.data.yaImportadas ?? 0) + (r.data.yaTeniaAsiento ?? 0);
    resumen.pendientesArchivo = typeof r.data.pendientes === "number" ? r.data.pendientes : null;
    if (r.data.avisoRegistro && !resumen.avisos.includes(r.data.avisoRegistro)) resumen.avisos.push(r.data.avisoRegistro);
    resumen.proveedoresCreados.push(...(r.data.proveedoresCreados ?? []));
    desde += tanda.length;
  }
  return resumen;
}
