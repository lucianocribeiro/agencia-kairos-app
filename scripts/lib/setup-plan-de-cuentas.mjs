/**
 * Lógica de `npm run setup:plan-de-cuentas` (CC-F6-01), con fetch, espera y salida inyectables.
 * Mismo esquema que setup-sincronizaciones-arca.mjs, más la carga de scripts/data/plan-de-cuentas.csv:
 *
 * - Si la tabla no existe: con `verifyOnly` → 1 sin crear nada (solo GET); si no, la crea
 *   (POST de la tabla con todos los campos y las opciones de los selects).
 * - Si existe: verifica tipos y opciones (si no coinciden → 1, sin cargar nada).
 * - Carga: lee todos los registros y crea solo los Códigos del CSV que faltan, en lotes de 10,
 *   sin typecast y sin reintentar un create (convención del cliente de Airtable). Nunca pisa
 *   un registro que ya existe: es idempotente (una segunda corrida escribe 0 registros).
 * - `--verify`: solo GET. Informa toda diferencia entre la tabla y el CSV (faltantes, sobrantes,
 *   repetidos y valores distintos) y que los IDs coincidan con lib/airtable/schema.ts.
 *
 * Pedidos espaciados (`MIN_INTERVAL_MS`) para quedar debajo de 5 pedidos/s de Airtable.
 * Devuelve el código de salida. Nunca imprime el token.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { diffTable, fetchBaseTables, schemaTable } from "./schema-ids.mjs";

export const TABLE_NAME = "Plan de cuentas";
export const UPDATE_SCHEMA_MESSAGE = "Actualizá schema.ts con estos IDs antes de usar la app.";
const DESCRIPTION = "Plan de cuentas (Fase 6). El rubro y la cuenta madre se derivan del código en la app; Airtable solo guarda datos.";
export const CSV_PATH = fileURLToPath(new URL("../data/plan-de-cuentas.csv", import.meta.url));
export const BATCH_SIZE = 10;
/** 250 ms entre pedidos = 4 pedidos/s (límite de Airtable: 5/s por base). */
export const MIN_INTERVAL_MS = 250;

export const TIPOS = ["Activo", "Pasivo", "PN", "Ingreso", "Egreso"];
export const RUBROS_ER = [
  "Ingresos por servicios",
  "Otros ingresos",
  "Costo de servicios",
  "Gastos de administración",
  "Gastos de comercialización",
  "Resultados financieros",
  "Impuesto a las ganancias",
  "Otros ingresos y egresos",
];
export const MONEDAS = ["ARS", "USD", "Ambas"];
export const ESTADOS = ["Activa", "Inactiva"];

/** clave en schema.ts → nombre del campo en Airtable */
export const NAMES = {
  codigo: "Código",
  nombre: "Nombre",
  tipo: "Tipo",
  imputable: "Imputable",
  rubroEr: "Rubro Estado de Resultados",
  requiereUn: "Requiere UN",
  requiereProyecto: "Requiere Proyecto",
  observaciones: "Observaciones",
  moneda: "Moneda",
  regularizadora: "Regularizadora",
  estado: "Estado",
};

const select = (name, choices) => ({ name, type: "singleSelect", options: { choices: choices.map((c) => ({ name: c })) } });
/** S/N como checkbox, igual que Categorías › «Requiere proyecto» (marcado = S). */
const checkbox = (name) => ({ name, type: "checkbox", options: { icon: "check", color: "greenBright" } });

/**
 * Campos de la tabla (el primero es el primario).
 * @type {{ name: string, type: string, description?: string, options?: { choices?: { name: string }[], icon?: string, color?: string } }[]}
 */
export const FIELDS = [
  { name: "Código", type: "singleLineText", description: "Único y obligatorio (lo hace cumplir la app). Números separados por puntos." },
  { name: "Nombre", type: "singleLineText" },
  select("Tipo", TIPOS),
  checkbox("Imputable"),
  select("Rubro Estado de Resultados", RUBROS_ER),
  checkbox("Requiere UN"),
  checkbox("Requiere Proyecto"),
  { name: "Observaciones", type: "multilineText" },
  select("Moneda", MONEDAS),
  checkbox("Regularizadora"),
  select("Estado", ESTADOS),
];

export const CSV_HEADER = "codigo|cuenta|tipo|imputable|rubro_er|requiere_un|requiere_proyecto|moneda|regularizadora|estado";

/**
 * @typedef {{ codigo: string, nombre: string, tipo: string, imputable: boolean, rubroEr: string,
 *   requiereUn: boolean, requiereProyecto: boolean, moneda: string, regularizadora: boolean, estado: string }} CsvRow
 */

/**
 * CSV (separado por |, con encabezado) → filas por clave de NAMES. Lanza si el formato no es el esperado.
 * @param {string} text
 * @returns {CsvRow[]}
 */
export function parseCsv(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== CSV_HEADER) throw new Error("El encabezado del CSV no es el esperado.");
  const sn = (v, n, col) => {
    if (v !== "S" && v !== "N") throw new Error(`Fila ${n}: ${col} tiene que ser S o N.`);
    return v === "S";
  };
  return lines.slice(1).map((line, i) => {
    const n = i + 2;
    const c = line.split("|");
    if (c.length !== 10) throw new Error(`Fila ${n}: se esperaban 10 columnas.`);
    return {
      codigo: c[0],
      nombre: c[1],
      tipo: c[2],
      imputable: sn(c[3], n, "imputable"),
      rubroEr: c[4],
      requiereUn: sn(c[5], n, "requiere_un"),
      requiereProyecto: sn(c[6], n, "requiere_proyecto"),
      moneda: c[7],
      regularizadora: sn(c[8], n, "regularizadora"),
      estado: c[9],
    };
  });
}

const CHECKBOXES = new Set(["imputable", "requiereUn", "requiereProyecto", "regularizadora"]);
const CSV_KEYS = ["codigo", "nombre", "tipo", "imputable", "rubroEr", "requiereUn", "requiereProyecto", "moneda", "regularizadora", "estado"];

/**
 * Fila del CSV → campos de Airtable por ID (los vacíos y los checkbox en falso no se mandan).
 * @param {CsvRow} row
 * @param {Record<string, string>} ids
 * @returns {Record<string, string | boolean>}
 */
export function rowToFields(row, ids) {
  const out = {};
  for (const key of CSV_KEYS) {
    const v = row[key];
    if (v === "" || v === false) continue;
    out[ids[key]] = v;
  }
  return out;
}

/** Valor guardado normalizado para comparar con el CSV. */
function stored(fields, key, ids) {
  const v = fields[ids[key]];
  if (CHECKBOXES.has(key)) return v === true;
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

/** Diferencias entre los registros de la tabla y las filas del CSV (vacía = coinciden). */
export function diffRecords(records, rows, ids) {
  const problems = [];
  const byCode = new Map();
  for (const r of records) {
    const code = stored(r.fields, "codigo", ids).trim();
    byCode.set(code, [...(byCode.get(code) ?? []), r]);
  }
  for (const [code, list] of byCode) if (list.length > 1) problems.push(`el código «${code || "(vacío)"}» está ${list.length} veces en la tabla`);
  const csvCodes = new Set(rows.map((r) => r.codigo));
  for (const row of rows) {
    const rec = byCode.get(row.codigo)?.[0];
    if (!rec) {
      problems.push(`${row.codigo}: falta en la tabla`);
      continue;
    }
    for (const key of CSV_KEYS) {
      const real = stored(rec.fields, key, ids);
      const want = row[key];
      if (real !== want) problems.push(`${row.codigo}: ${NAMES[key]} es «${real}», el CSV dice «${want}»`);
    }
  }
  for (const code of byCode.keys()) if (!csvCodes.has(code)) problems.push(`${code || "(vacío)"}: está en la tabla y no en el CSV`);
  return problems;
}

function verifyShape(table) {
  const problems = [];
  if (table.fields.find((f) => f.id === table.primaryFieldId)?.name !== "Código") problems.push("el campo primario no es Código");
  for (const expected of FIELDS) {
    const field = table.fields.find((f) => f.name === expected.name);
    if (!field) {
      problems.push(`falta el campo ${expected.name}`);
      continue;
    }
    if (field.type !== expected.type) problems.push(`${expected.name} es ${field.type}, se esperaba ${expected.type}`);
    if (expected.type === "singleSelect") {
      const real = (field.options?.choices ?? []).map((c) => c.name).sort();
      const want = expected.options.choices.map((c) => c.name).sort();
      if (JSON.stringify(real) !== JSON.stringify(want)) problems.push(`${expected.name} tiene las opciones [${real.join("|")}], se esperaban [${want.join("|")}]`);
    }
  }
  for (const f of table.fields) {
    if (["formula", "rollup", "lookup", "count", "multipleLookupValues"].includes(f.type)) problems.push(`el campo «${f.name}» es calculado (${f.type}): no puede existir`);
  }
  return problems;
}

function idLines(table) {
  return [
    `  tabla ${table.id}`,
    ...table.fields.map((f) => {
      const choices = f.options?.choices ? ` [${f.options.choices.map((c) => c.name).join("|")}]` : "";
      return `  ${f.id}  ${f.name} (${f.type})${choices}`;
    }),
  ];
}

/** IDs de campo reales por clave de NAMES. */
function idsOf(table) {
  return Object.fromEntries(Object.entries(NAMES).map(([key, name]) => [key, table.fields.find((f) => f.name === name)?.id]));
}

async function request(fetchImpl, url, token, init = {}) {
  const res = await fetchImpl(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const type = typeof data.error === "string" ? data.error : data.error?.type;
    throw new Error(`Airtable respondió ${res.status}${type ? ` (${type})` : ""}`);
  }
  return data;
}

/** Todos los registros (paginado), con los campos por ID. */
async function listAll(fetchImpl, token, baseId, tableId, throttle) {
  const out = [];
  let offset;
  do {
    await throttle();
    const qs = new URLSearchParams({ returnFieldsByFieldId: "true", pageSize: "100" });
    if (offset) qs.set("offset", offset);
    const data = await request(fetchImpl, `https://api.airtable.com/v0/${baseId}/${tableId}?${qs}`, token);
    out.push(...(data.records ?? []));
    offset = data.offset;
  } while (offset);
  return out;
}

/**
 * @param {{ token?: string, baseId?: string, verifyOnly?: boolean, fetch?: typeof fetch,
 *           log?: (s: string) => void, error?: (s: string) => void, schemaSource?: string,
 *           csvText?: string, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<0 | 1>}
 */
export async function setupPlanDeCuentas({
  token,
  baseId,
  verifyOnly = false,
  fetch: fetchImpl = fetch,
  log = console.log,
  error = console.error,
  schemaSource,
  csvText,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (!token || !baseId) {
    error("✖ Faltan AIRTABLE_TOKEN o AIRTABLE_BASE_ID en .env.local.");
    return 1;
  }
  let rows;
  try {
    rows = parseCsv(csvText ?? readFileSync(CSV_PATH, "utf8"));
  } catch (err) {
    error(`✖ CSV inválido: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  let last = 0;
  const throttle = async () => {
    const wait = last + MIN_INTERVAL_MS - Date.now();
    if (last && wait > 0) await sleep(wait);
    last = Date.now();
  };

  let table;
  try {
    await throttle();
    const tables = await fetchBaseTables(token, baseId, fetchImpl);
    table = tables.find((t) => t.name === TABLE_NAME);
    if (!table) {
      if (verifyOnly) {
        error(`✖ La tabla ${TABLE_NAME} no existe (modo --verify: no se crea).`);
        return 1;
      }
      await throttle();
      table = await request(fetchImpl, `https://api.airtable.com/v0/meta/bases/${baseId}/tables`, token, {
        method: "POST",
        body: JSON.stringify({ name: TABLE_NAME, description: DESCRIPTION, fields: FIELDS }),
      });
      log(`Tabla ${TABLE_NAME} creada.`);
    }
  } catch (err) {
    error(`✖ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const shape = verifyShape(table);
  if (shape.length > 0) {
    error(`✖ La tabla ${TABLE_NAME} existe pero su estructura no es la esperada (no se carga nada):`);
    for (const p of shape) error(`  - ${p}`);
    error("IDs reales:");
    for (const line of idLines(table)) error(line);
    return 1;
  }
  const ids = idsOf(table);

  let records;
  try {
    records = await listAll(fetchImpl, token, baseId, table.id, throttle);
  } catch (err) {
    error(`✖ No pude leer los registros: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let created = 0;
  if (!verifyOnly) {
    const existentes = new Set(records.map((r) => stored(r.fields, "codigo", ids).trim()));
    const faltan = rows.filter((r) => !existentes.has(r.codigo));
    for (let i = 0; i < faltan.length; i += BATCH_SIZE) {
      const lote = faltan.slice(i, i + BATCH_SIZE);
      try {
        await throttle();
        const data = await request(fetchImpl, `https://api.airtable.com/v0/${baseId}/${table.id}`, token, {
          method: "POST",
          body: JSON.stringify({ records: lote.map((r) => ({ fields: rowToFields(r, ids) })), typecast: false }),
        });
        created += data.records?.length ?? 0;
      } catch (err) {
        error(`✖ Falló el lote ${i / BATCH_SIZE + 1} (${lote[0].codigo} … ${lote.at(-1).codigo}): ${err instanceof Error ? err.message : String(err)}`);
        error(`  Registros creados en esta corrida: ${created}. Corré el script de nuevo: solo crea los que faltan (un create no se reintenta).`);
        return 1;
      }
    }
    log(`Registros creados: ${created} (ya estaban: ${rows.length - faltan.length}).`);
    if (created > 0) {
      try {
        records = await listAll(fetchImpl, token, baseId, table.id, throttle);
      } catch (err) {
        error(`✖ No pude releer los registros: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
  }

  const problems = diffRecords(records, rows, ids);
  let expected = null;
  try {
    expected = schemaTable("planDeCuentas", schemaSource);
  } catch {
    // schema.ts todavía no tiene la tabla: se informa con los IDs reales
  }
  const schemaProblems = expected ? diffTable(table, expected, NAMES) : ["lib/airtable/schema.ts no tiene la tabla planDeCuentas"];

  if (problems.length > 0) {
    error(`✖ La tabla ${TABLE_NAME} no coincide con scripts/data/plan-de-cuentas.csv (${problems.length} diferencias; nunca se pisan registros existentes):`);
    for (const p of problems) error(`  - ${p}`);
  }
  if (schemaProblems.length > 0) {
    error(`✖ Los IDs de ${TABLE_NAME} no coinciden con lib/airtable/schema.ts:`);
    for (const p of schemaProblems) error(`  - ${p}`);
    error("IDs reales:");
    for (const line of idLines(table)) error(line);
    error(`✖ ${UPDATE_SCHEMA_MESSAGE}`);
  }
  if (problems.length > 0 || schemaProblems.length > 0) return 1;

  const imputables = rows.filter((r) => r.imputable).length;
  log(`✔ ${TABLE_NAME} coincide con lib/airtable/schema.ts y con el CSV: ${records.length} cuentas, ${imputables} imputables.${verifyOnly ? "" : ` Escritos en esta corrida: ${created}.`}`);
  for (const line of idLines(table)) log(line);
  return 0;
}
