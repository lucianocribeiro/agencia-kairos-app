import "server-only";

import { AirtableError } from "./errors";
import { COMPUTED_FIELDS, FIELD_TABLE, READ_ONLY_FIELDS, TABLE_IDS } from "./schema";

/**
 * Validaciones de IDs y payloads de escritura. Las usa el cliente antes de
 * cada request y los servicios para pre-validar escrituras de varios pasos
 * (cascadas) antes de escribir nada.
 */

const TABLE_ID_RE = /^tbl[A-Za-z0-9]{14}$/;
const FIELD_ID_RE = /^fld[A-Za-z0-9]{14}$/;
const RECORD_ID_RE = /^rec[A-Za-z0-9]{14}$/;

function invalid(message: string): AirtableError {
  return new AirtableError({ code: "invalid_input", message });
}

export function assertTableId(tableId: string): void {
  if (!TABLE_ID_RE.test(tableId)) {
    throw invalid(`Se esperaba un ID de tabla (tbl…), se recibió ${JSON.stringify(tableId)}`);
  }
}

/** Valida que sean IDs de campo y que pertenezcan a la tabla (si la tabla está en el schema). */
/**
 * Campos de una LECTURA (list/get): al menos uno, y todos de la tabla. Una lista vacía haría que
 * Airtable devuelva todos los campos (incluidos los no declarados): se rechaza con `invalid_input`.
 * La usan el cliente real y el Airtable falso de los tests (CC-F6-04b-FIX2), así un `fields: []`
 * falla igual en los tests que en producción.
 */
export function assertReadFields(tableId: string, fieldIds: readonly string[]): void {
  if (fieldIds.length === 0) throw invalid("Indicá al menos un campo en `fields`");
  assertFieldIds(tableId, fieldIds);
}

export function assertFieldIds(tableId: string, fieldIds: readonly string[]): void {
  for (const id of fieldIds) {
    if (!FIELD_ID_RE.test(id)) {
      throw invalid(`Se esperaba un ID de campo (fld…), se recibió ${JSON.stringify(id)}`);
    }
    if (TABLE_IDS.has(tableId) && FIELD_TABLE.get(id) !== tableId) {
      throw invalid(`El campo ${id} no pertenece a la tabla ${tableId}`);
    }
  }
}

/**
 * Guard de escritura: lanza si el payload tiene un campo calculado
 * (COMPUTED_FIELDS), un link inverso de solo lectura, o algo que no sea un ID
 * de campo de esa tabla.
 */
export function assertWritableFields(tableId: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields);
  for (const key of keys) {
    if (COMPUTED_FIELDS.has(key)) {
      throw new AirtableError({
        code: "computed_field_write",
        message: `El campo ${key} es calculado y no se puede escribir`,
      });
    }
    if (READ_ONLY_FIELDS.has(key)) {
      throw new AirtableError({
        code: "read_only_field_write",
        message: `El campo ${key} es de solo lectura y no se puede escribir`,
      });
    }
  }
  assertFieldIds(tableId, keys);
}

/**
 * IDs de campo de `fields` que no se pueden escribir en `tableId` (calculados,
 * de solo lectura, que no son IDs de campo o que son de otra tabla). Sin lanzar.
 */
export function invalidFieldIds(tableId: string, fields: Record<string, unknown>): string[] {
  return Object.keys(fields).filter((key) => {
    try {
      assertWritableFields(tableId, { [key]: null });
      return false;
    } catch {
      return true;
    }
  });
}

export function assertRecordId(recordId: string): void {
  if (!RECORD_ID_RE.test(recordId)) {
    throw invalid(`ID de registro inválido: ${JSON.stringify(recordId)}`);
  }
}

export const isRecordId = (value: string): boolean => RECORD_ID_RE.test(value);
