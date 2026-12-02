import { assertReadFields, assertWritableFields } from "@/lib/airtable/payload";

/**
 * Cliente de Airtable en memoria para tests. Implementa list/create/update
 * sobre registros guardados por tabla. No evalúa fórmulas (el código de auth
 * vuelve a filtrar en JS), pero guarda cada llamada para poder inspeccionarla.
 *
 * Aplica los mismos guards de IDs que el cliente real (lib/airtable/payload.ts):
 * un campo que no está en schema.ts para esa tabla (p. ej. uno borrado de la base,
 * que Airtable respondería con 422 UNKNOWN_FIELD_NAME), uno que llena Airtable
 * (COMPUTED_FIELDS) o un link inverso hacen fallar la llamada. Así todos los tests
 * prueban que la app no depende de campos fuera de schema.ts.
 */
type Fields = Record<string, unknown>;
interface Rec {
  id: string;
  createdTime: string;
  fields: Fields;
}

export interface FakeCall {
  method: "list" | "create" | "update" | "delete";
  tableId: string;
  options?: unknown;
  payload?: unknown;
}

export function createFakeAirtable() {
  const tables = new Map<string, Rec[]>();
  const calls: FakeCall[] = [];
  const failures = new Map<string, Error>(); // `${method}:${tableId}` → error
  /** Fallas a medida: se evalúan con la llamada ya registrada (útil para "el 2.º update de proyectos"). */
  const rules: { when: (call: FakeCall, index: number) => boolean; error: Error }[] = [];
  /** Barreras: las primeras `count` llamadas esperan a que lleguen todas (simula requests concurrentes). */
  const barriers = new Map<string, { count: number; waiting: (() => void)[]; arrived: number }>();
  const hold = async (method: string, tableId: string) => {
    const b = barriers.get(`${method}:${tableId}`);
    if (!b || b.arrived >= b.count) return;
    b.arrived++;
    if (b.arrived === b.count) b.waiting.splice(0).forEach((release) => release());
    else await new Promise<void>((resolve) => b.waiting.push(resolve));
  };
  /** Registros que `list` no devuelve (simula una relectura que no trae lo recién escrito). */
  const hidden: { tableId: string; when: (rec: Rec) => boolean }[] = [];
  /** Pares link ↔ inverso que el fake mantiene como Airtable (opt-in, ver `linkInverse`). */
  const inverses: { source: string; link: string; target: string; inverse: string }[] = [];
  const syncInverses = () => {
    for (const pair of inverses) {
      const targetIds = new Set(rows(pair.target).map((r) => r.id));
      for (const r of rows(pair.source)) {
        const v = r.fields[pair.link];
        if (!Array.isArray(v)) continue;
        const kept = v.filter((id) => targetIds.has(id));
        if (kept.length > 0) r.fields[pair.link] = kept;
        else delete r.fields[pair.link];
      }
      for (const t of rows(pair.target)) {
        const linked = rows(pair.source)
          .filter((r) => Array.isArray(r.fields[pair.link]) && (r.fields[pair.link] as unknown[]).includes(t.id))
          .map((r) => r.id);
        if (linked.length > 0) t.fields[pair.inverse] = linked;
        else delete t.fields[pair.inverse];
      }
    }
  };
  let seq = 0;
  const newId = () => `rec${String(++seq).padStart(14, "0")}`;
  const rows = (tableId: string) => {
    if (!tables.has(tableId)) tables.set(tableId, []);
    return tables.get(tableId)!;
  };
  const maybeFail = (method: string, tableId: string, call: FakeCall = calls[calls.length - 1]) => {
    const err = failures.get(`${method}:${tableId}`);
    if (err) throw err;
    const index = calls.filter((c) => c.method === call.method && c.tableId === call.tableId).indexOf(call);
    const rule = rules.find((r) => r.when(call, index));
    if (rule) throw rule.error;
  };
  /**
   * Fallas DESPUÉS de aplicar (CC-F6-02b-FIX): el lote se aplica en parte (los primeros N registros, o
   * los índices pedidos) o entero ("todo": error ambiguo) y recién después la llamada lanza.
   */
  const partials: { when: (call: FakeCall, index: number) => boolean; aplicar: number | number[] | "todo"; error: Error }[] = [];
  const partialFor = (call: FakeCall) => {
    const index = calls.filter((c) => c.method === call.method && c.tableId === call.tableId).indexOf(call);
    return partials.find((r) => r.when(call, index));
  };
  const aplicados = (rule: (typeof partials)[number] | undefined, total: number): Set<number> => {
    if (!rule || rule.aplicar === "todo") return new Set(Array.from({ length: total }, (_, i) => i));
    if (typeof rule.aplicar === "number") return new Set(Array.from({ length: Math.min(rule.aplicar, total) }, (_, i) => i));
    return new Set(rule.aplicar);
  };
  /** Transforma lo que se guarda en un create (simula que Airtable guardó otro valor). */
  const alteraciones: { tableId: string; fn: (fields: Fields, index: number) => Fields }[] = [];
  const pick = (fields: Fields, keys: readonly string[]) =>
    Object.fromEntries(keys.filter((k) => k in fields).map((k) => [k, fields[k]]));

  const client = {
    async list(tableId: string, options: { fields: readonly string[]; filterByFormula?: { toString(): string }; maxRecords?: number }) {
      calls.push({ method: "list", tableId, options });
      assertReadFields(tableId, options.fields); // como el cliente real: `fields: []` → invalid_input
      maybeFail("list", tableId);
      let out = rows(tableId);
      // Soporte mínimo de RECORD_ID() = "rec…" para get por ID.
      const m = /^RECORD_ID\(\) = "(rec[A-Za-z0-9]{14})"$/.exec(options.filterByFormula?.toString() ?? "");
      if (m) out = out.filter((r) => r.id === m[1]);
      out = out.filter((r) => !hidden.some((h) => h.tableId === tableId && h.when(r)));
      return out.slice(0, options.maxRecords ?? Infinity).map((r) => ({ ...r, fields: pick(r.fields, options.fields) }));
    },
    async get(tableId: string, recordId: string, options: { fields: readonly string[] }) {
      calls.push({ method: "list", tableId, options: { ...options, filterByFormula: `RECORD_ID() = "${recordId}"` } });
      assertReadFields(tableId, options.fields);
      maybeFail("list", tableId);
      const rec = rows(tableId).find((r) => r.id === recordId);
      return rec ? { ...rec, fields: pick(rec.fields, options.fields) } : null;
    },
    async delete(tableId: string, ids: readonly string[]) {
      const call: FakeCall = { method: "delete", tableId, payload: ids };
      calls.push(call);
      const parcial = partialFor(call);
      if (!parcial) maybeFail("delete", tableId, call);
      const aplicar = aplicados(parcial, ids.length);
      const list = rows(tableId);
      const deleted: string[] = [];
      for (const id of ids.filter((_, i) => aplicar.has(i))) {
        const i = list.findIndex((r) => r.id === id);
        if (i >= 0) {
          list.splice(i, 1);
          deleted.push(id);
        }
      }
      syncInverses();
      if (parcial) throw parcial.error;
      return deleted;
    },
    async create(tableId: string, records: Fields[]) {
      const call: FakeCall = { method: "create", tableId, payload: records };
      calls.push(call);
      records.forEach((fields) => assertWritableFields(tableId, fields));
      await hold("create", tableId);
      const parcial = partialFor(call);
      if (!parcial) maybeFail("create", tableId, call);
      const aplicar = aplicados(parcial, records.length);
      const out = records.flatMap((fields, i) => {
        if (!aplicar.has(i)) return [];
        let stored = { ...fields };
        for (const a of alteraciones) if (a.tableId === tableId) stored = a.fn(stored, i);
        const rec = { id: newId(), createdTime: new Date().toISOString(), fields: stored };
        rows(tableId).push(rec);
        return [{ ...rec, fields: {} }];
      });
      syncInverses();
      if (parcial) throw parcial.error;
      return out;
    },
    async update(tableId: string, records: { id: string; fields: Fields }[]) {
      const call: FakeCall = { method: "update", tableId, payload: records };
      calls.push(call);
      records.forEach((r) => assertWritableFields(tableId, r.fields));
      await hold("update", tableId);
      const parcial = partialFor(call);
      if (!parcial) maybeFail("update", tableId, call);
      const aplicar = aplicados(parcial, records.length);
      const out = records.filter((_, i) => aplicar.has(i)).map(({ id, fields }) => {
        const rec = rows(tableId).find((r) => r.id === id);
        if (!rec) throw new Error(`no existe ${id}`);
        for (const [k, v] of Object.entries(fields)) {
          if (v === null) delete rec.fields[k];
          else rec.fields[k] = v;
        }
        return { ...rec, fields: {} };
      });
      syncInverses();
      if (parcial) throw parcial.error;
      return out;
    },
  };

  return {
    client,
    calls,
    rows,
    seed(tableId: string, fields: Fields, id = newId()) {
      rows(tableId).push({ id, createdTime: new Date().toISOString(), fields: { ...fields } });
      syncInverses();
      return id;
    },
    fail(method: FakeCall["method"], tableId: string, error = new Error("falla simulada")) {
      failures.set(`${method}:${tableId}`, error);
    },
    /** Falla la llamada que cumpla `when` (index = n.º de llamada de ese método a esa tabla, desde 0). */
    failWhen(when: (call: FakeCall, index: number) => boolean, error: Error = new Error("falla simulada")) {
      rules.push({ when, error });
    },
    /**
     * La llamada (create, update o delete) que cumpla `when` aplica parte del lote (los primeros N
     * registros, o esos índices) o todo ("todo") y DESPUÉS lanza: simula un lote aplicado en parte o un
     * error ambiguo.
     */
    failAfter(when: (call: FakeCall, index: number) => boolean, aplicar: number | number[] | "todo", error: Error = new Error("falla después de aplicar")) {
      partials.push({ when, aplicar, error });
    },
    /** Lo que se guarda en cada create de `tableId` pasa por `fn` (simula que Airtable guardó otro valor). */
    alterarAlCrear(tableId: string, fn: (fields: Fields, index: number) => Fields) {
      alteraciones.push({ tableId, fn });
    },
    /** Las primeras `count` llamadas de `method` a `tableId` esperan a que lleguen todas. */
    barrier(method: "create" | "update", tableId: string, count: number) {
      barriers.set(`${method}:${tableId}`, { count, waiting: [], arrived: 0 });
    },
    /** `list` deja de devolver los registros de `tableId` que cumplan `when` (se evalúa en cada lectura). */
    hide(tableId: string, when: (rec: { id: string; fields: Fields }) => boolean) {
      hidden.push({ tableId, when });
    },
    /**
     * Mantiene el link inverso como Airtable: `inverse` en `target` = los registros de `source` cuyo
     * `link` lo incluye; borrar un registro de `target` lo saca de `link`. Opt-in (los demás tests
     * siguen sembrando sus inversos a mano).
     */
    linkInverse(source: string, link: string, target: string, inverse: string) {
      inverses.push({ source, link, target, inverse });
      syncInverses();
    },
    /** Cambia el createdTime de un registro (para probar desempates). */
    setCreatedTime(tableId: string, id: string, createdTime: string) {
      rows(tableId).find((r) => r.id === id)!.createdTime = createdTime;
    },
    reset() {
      tables.clear();
      calls.length = 0;
      failures.clear();
      rules.length = 0;
      barriers.clear();
      hidden.length = 0;
      inverses.length = 0;
      partials.length = 0;
      alteraciones.length = 0;
    },
  };
}
