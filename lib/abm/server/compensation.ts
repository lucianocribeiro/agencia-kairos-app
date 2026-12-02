import "server-only";

import { getAirtableClient, type Fields } from "@/lib/airtable/client";
import type { FieldErrors } from "@/lib/abm/fields";
import type { ServiceResult } from "@/lib/abm/types";

/**
 * Escrituras con compensación. Airtable no tiene transacciones: cada paso que
 * se escribe deja anotado cómo deshacerlo, y `rollback()` lo deshace (best
 * effort, en orden inverso). Los updates de rollback usan la política de
 * reintentos normal del cliente (429/5xx).
 *
 * - update: se anota el valor anterior ANTES de mandar el lote (si el lote
 *   falla con un 5xx puede haberse aplicado igual; volver al valor anterior es
 *   idempotente).
 * - create: se anota un delete del registro creado.
 */

export const BATCH_SIZE = 10;

export interface PlannedUpdate {
  id: string;
  fields: Fields;
  /** Valores a restaurar en el rollback (mismas claves que `fields`). */
  previous: Fields;
}

type Undo = { kind: "update"; tableId: string; records: { id: string; fields: Fields }[] } | { kind: "delete"; tableId: string; ids: string[] };
// (los pasos de borrado se recortan en discardCreated)

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Valores actuales de las claves de `fields`, para restaurar. Lo que no
 * estaba se restaura como vacío ([] en links, false en checkbox, null en el resto).
 */
export function previousOf(fields: Fields, existing: Fields): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key in existing && existing[key] !== undefined) out[key] = existing[key];
    else out[key] = Array.isArray(value) ? [] : typeof value === "boolean" ? false : null;
  }
  return out;
}

export class Compensation {
  readonly #undo: Undo[] = [];
  readonly #ids = new Set<string>();

  /** IDs de todos los registros que se tocaron (para el log). */
  get recordIds(): string[] {
    return [...this.#ids];
  }

  /**
   * Updates en lotes de 10. `beforeBatch(i)` corre justo antes de mandar el
   * lote i (lo usa la inyección de fallas del smoke test).
   */
  async update(tableId: string, records: readonly PlannedUpdate[], beforeBatch?: (index: number) => void): Promise<void> {
    for (const [index, batch] of chunk(records, BATCH_SIZE).entries()) {
      this.#undo.push({ kind: "update", tableId, records: batch.map((r) => ({ id: r.id, fields: r.previous })) });
      batch.forEach((r) => this.#ids.add(r.id));
      beforeBatch?.(index);
      await getAirtableClient().update(
        tableId,
        batch.map((r) => ({ id: r.id, fields: r.fields })),
        { returnFields: [] },
      );
    }
  }

  /** Crea un registro (create nunca se reintenta) y anota su borrado. */
  async create(tableId: string, fields: Fields): Promise<string> {
    const [created] = await getAirtableClient().create(tableId, [fields], { returnFields: [] });
    this.created(tableId, created.id);
    return created.id;
  }

  /**
   * Altas en lotes de 10 (nunca se reintentan). Cada lote anota su borrado apenas
   * vuelve. `beforeBatch(i)` corre justo antes del lote i (inyección de fallas).
   * Devuelve los IDs en el mismo orden que `records`.
   */
  async createMany(tableId: string, records: readonly Fields[], beforeBatch?: (index: number) => void): Promise<string[]> {
    const ids: string[] = [];
    for (const [index, batch] of chunk(records, BATCH_SIZE).entries()) {
      beforeBatch?.(index);
      const created = await getAirtableClient().create(tableId, batch, { returnFields: [] });
      this.#undo.push({ kind: "delete", tableId, ids: created.map((r) => r.id) });
      for (const r of created) {
        this.#ids.add(r.id);
        ids.push(r.id);
      }
    }
    return ids;
  }

  /**
   * Borra ahora registros creados por esta transacción (p. ej. los que perdieron una
   * carrera de unicidad) y los saca del rollback, para no borrarlos dos veces.
   */
  async discardCreated(tableId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await getAirtableClient().delete(tableId, ids);
    const gone = new Set(ids);
    for (const step of this.#undo) {
      if (step.kind === "delete" && step.tableId === tableId) step.ids = step.ids.filter((id) => !gone.has(id));
    }
    for (const id of ids) this.#ids.delete(id);
  }

  /**
   * Saca registros creados del rollback SIN borrarlos (p. ej. una Venta cuyo asiento no se pudo sacar:
   * borrarla dejaría un asiento colgando). Quedan a cargo de quien llama (log, verificación).
   */
  forgetCreated(tableId: string, ids: readonly string[]): void {
    const keep = new Set(ids);
    for (const step of this.#undo) {
      if (step.kind === "delete" && step.tableId === tableId) step.ids = step.ids.filter((id) => !keep.has(id));
    }
  }

  /**
   * Borra registros creados por esta transacción y VERIFICA cada uno releyéndolo por ID; los que siguen
   * (o no se pudieron releer) se reintentan una vez y se vuelven a verificar. Nunca traga el resultado:
   * devuelve los IDs que no se pudo confirmar que se borraron. Al volver, ninguno sigue en el rollback.
   * `campo`: un ID de campo de esa tabla para la relectura (el cliente rechaza `fields: []`).
   */
  async discardVerified(tableId: string, ids: readonly string[], campo: string): Promise<string[]> {
    if (ids.length === 0) return [];
    const client = getAirtableClient();
    const presentes = async (candidatos: readonly string[]) => {
      const out: string[] = [];
      for (const id of candidatos) {
        try {
          if (await client.get(tableId, id, { fields: [campo] })) out.push(id);
        } catch {
          out.push(id); // no se pudo verificar: cuenta como presente
        }
      }
      return out;
    };
    try {
      await client.delete(tableId, ids);
    } catch {
      // se verifica abajo
    }
    let quedan = await presentes(ids);
    if (quedan.length > 0) {
      try {
        await client.delete(tableId, quedan);
      } catch {
        // se verifica abajo
      }
      quedan = await presentes(quedan);
    }
    this.forgetCreated(tableId, ids);
    for (const id of ids) if (!quedan.includes(id)) this.#ids.delete(id);
    return quedan;
  }

  /** Anota un registro creado por otro módulo (p. ej. credentials.ts). */
  created(tableId: string, id: string): void {
    this.#undo.push({ kind: "delete", tableId, ids: [id] });
    this.#ids.add(id);
  }

  /** Deshace todo lo anotado. true si todos los pasos de rollback salieron bien. */
  async rollback(): Promise<boolean> {
    const client = getAirtableClient();
    let ok = true;
    for (const step of [...this.#undo].reverse()) {
      try {
        if (step.kind === "update") await client.update(step.tableId, step.records, { returnFields: [] });
        else if (step.ids.length > 0) await client.delete(step.tableId, step.ids);
      } catch {
        ok = false; // se sigue con el resto: best effort
      }
    }
    this.#undo.length = 0;
    return ok;
  }
}

/**
 * Deshace y loguea solo los IDs afectados (nada de valores ni del error).
 * Devuelve si el rollback salió bien.
 */
export async function rollbackAndLog(tx: Compensation, label: string): Promise<boolean> {
  const ids = tx.recordIds;
  const ok = await tx.rollback();
  if (ok) console.error(`[abm] ${label}: cambio revertido`, { ids });
  else console.error(`[abm] ${label}: CAMBIO INCOMPLETO, falló el rollback`, { ids });
  return ok;
}

export const WRITE_MESSAGES = {
  revertido: "No pudimos completar el cambio. No se modificó nada; probá de nuevo.",
  noVerificado: "No pudimos verificar el cambio. No se modificó nada; probá de nuevo.",
  incompleto: "El cambio quedó incompleto. Avisá a un administrador.",
} as const;

export interface CheckConflict {
  error: string;
  fieldErrors?: FieldErrors;
}

/** Verificación después de escribir. `run` devuelve el conflicto (→ 409) o null. */
export interface PostWriteCheck {
  /** Nombre para el log, p. ej. "unique:email", "ultimoAdmin", "cascade". */
  name: string;
  run: () => Promise<CheckConflict | null>;
}

/**
 * Corre las verificaciones posteriores de Usuarios y Maestros, fail-closed:
 * - conflicto → se deshace la escritura de este request → 409 (o 500 si el rollback falla);
 * - la lectura de la verificación falla (cualquier error) → se deshace igual → 503 (o 500).
 * Loguea solo el ID del registro y el nombre de la verificación. null = todo OK.
 */
export async function runPostWriteChecks(
  tx: Compensation,
  recordId: string,
  checks: readonly PostWriteCheck[],
): Promise<Extract<ServiceResult<never>, { ok: false }> | null> {
  for (const check of checks) {
    let conflict: CheckConflict | null;
    let readFailed = false;
    try {
      conflict = await check.run();
    } catch {
      readFailed = true;
      conflict = null;
    }
    if (!readFailed && !conflict) continue;

    const undone = await tx.rollback();
    console.error("[abm] Verificación posterior fallida", {
      id: recordId,
      check: check.name,
      motivo: readFailed ? "lectura" : "conflicto",
      rollback: undone ? "ok" : "fallido",
    });
    if (!undone) return { ok: false, status: 500, error: WRITE_MESSAGES.incompleto };
    if (readFailed) return { ok: false, status: 503, error: WRITE_MESSAGES.noVerificado };
    return { ok: false, status: 409, error: conflict!.error, ...(conflict!.fieldErrors ? { fieldErrors: conflict!.fieldErrors } : {}) };
  }
  return null;
}
