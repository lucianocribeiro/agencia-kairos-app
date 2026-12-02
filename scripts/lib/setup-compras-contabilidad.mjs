/**
 * Lógica de `npm run setup:compras-contabilidad` (CC-F6-05a), con fetch, sleep y salida inyectables.
 * Espejo de scripts/lib/setup-ventas-contabilidad.mjs.
 *
 * Esquema ADITIVO para la contabilidad de Compras. Nunca modifica ni borra campos ni registros:
 * - Compras › «Categoría cuenta», «Forma de pago» y «Cuenta Otros Tributos»: links a Plan de cuentas
 *   (multi-link: la Meta API no crea links de un solo registro; «uno o ninguno» lo hace cumplir la
 *   app). Cada uno hace que Airtable cree su campo inverso en Plan de cuentas (no se puede evitar,
 *   renombrar ni borrar por API): se registran en schema.ts como inversos contables de solo lectura.
 * - Compras › «Asignación»: single select (Corporativo, SK, LR), sin valor por defecto; no se escribe
 *   en ningún registro existente. «Imputar a socio» y la Categoría vieja no se tocan.
 * - Compras › «Asientos» ya existe (inverso de Asientos › Compra, CC-F6-02a): se comprueba, no se crea.
 * - Parámetros › «Cuenta de egresos por defecto»: lo creó setup:ventas-contabilidad (CC-F6-04a). Acá
 *   solo se comprueba que exista y se muestra su Valor; NUNCA se escribe un Parámetro.
 *
 * Modos:
 * - por defecto (dry-run): solo GET; muestra lo que se crearía. Si no falta nada, compara con
 *   schema.ts como `--verify`.
 * - `--apply`: crea lo que falta (reusa por nombre: nunca duplica) y muestra los IDs. Si los IDs no
 *   están todavía en schema.ts → 1 («Actualizá schema.ts…»), como los demás setup.
 * - `--verify`: solo GET. ✖ (→ 1): un campo que falta, con otro tipo, destino u opciones, sin inverso
 *   o con otro ID que schema.ts; «Asientos» que falta; el Parámetro que falta o está repetido; una
 *   Compra con más de una cuenta en alguno de los tres links. ⚠ (→ 0): el Parámetro con un Valor que
 *   no sirve (vacío está bien).
 *
 * Nunca imprime el token. Pedidos espaciados (≤ 4 por segundo; el límite de Airtable es 5).
 */
import { cuentaPorDefecto, PARAMETROS_CUENTAS } from "../../lib/contabilidad/parametros-cuentas.ts";
import { schemaTable } from "./schema-ids.mjs";

export const UPDATE_SCHEMA_MESSAGE = "Actualizá schema.ts con estos IDs antes de usar la app.";
export const MIN_INTERVAL_MS = 250;

/** Links nuevos de Compras → Plan de cuentas. `inverse` = clave del inverso en schema.ts (planDeCuentas). */
export const COMPRAS_LINKS = [
  {
    key: "categoriaCuenta",
    name: "Categoría cuenta",
    inverse: "comprasCategoria",
    description: "Cuenta de la categoría de la compra (rubro 5, 1.2.x o 1.1.4.02). En la app se mostrará como «Categoría». Una sola cuenta (regla de la app).",
  },
  {
    key: "formaDePago",
    name: "Forma de pago",
    inverse: "comprasFormaDePago",
    description: "Cuenta con la que se paga la compra (Caja y Bancos 1.1.1.xx, Proveedores 2.1.1.01 o Tarjetas 2.1.1.03). Una sola cuenta (regla de la app).",
  },
  {
    key: "cuentaOtrosTributos",
    name: "Cuenta Otros Tributos",
    inverse: "comprasOtrosTributos",
    description: "Cuenta de Otros Tributos de la compra (1.1.3.xx). Una sola cuenta (regla de la app).",
  },
];

/** Single select nuevo de Compras. Sin valor por defecto: no se escribe en ningún registro existente. */
export const ASIGNACION = {
  key: "asignacion",
  name: "Asignación",
  choices: ["Corporativo", "SK", "LR"],
  description: "A quién se asigna la compra: Corporativo, SK o LR. No cambia el asiento. Reemplazará a «Imputar a socio» (migración F6-10).",
};

const PARAMETRO_EGRESOS = PARAMETROS_CUENTAS.egresos.concepto;

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRequester(fetchImpl, token, sleep) {
  let last = -Infinity;
  return async function request(method, url, body) {
    const wait = last + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    const res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const type = typeof data.error === "string" ? data.error : data.error?.type;
      const err = new Error(`Airtable respondió ${res.status}${type ? ` (${type})` : ""}`);
      err.status = res.status;
      throw err;
    }
    return data;
  };
}

/** Todos los registros de una tabla (solo los campos pedidos), por páginas. */
async function readRecords(request, baseId, tableId, fieldIds) {
  const out = [];
  let offset;
  do {
    const qs = new URLSearchParams({ returnFieldsByFieldId: "true", pageSize: "100" });
    for (const f of fieldIds) qs.append("fields[]", f);
    if (offset) qs.set("offset", offset);
    const data = await request("GET", `https://api.airtable.com/v0/${baseId}/${tableId}?${qs}`);
    out.push(...(data.records ?? []));
    offset = data.offset;
  } while (offset);
  return out;
}

const text = (v) => (typeof v === "string" ? v.trim() : "");
const nombresDeOpciones = (f) => (f.options?.choices ?? []).map((c) => c.name);

/**
 * Estado de la base frente al spec: qué falta crear, qué está mal (estructura: nunca se arregla sola)
 * y los IDs reales de lo que existe.
 */
export function analizar(tables, parametros, ids) {
  const problems = [];
  const faltan = { links: [], asignacion: false };
  const real = { compras: {}, planDeCuentas: {} };
  const compras = tables.find((t) => t.id === ids.compras);
  const plan = tables.find((t) => t.id === ids.planDeCuentas);
  if (!compras) problems.push(`no existe la tabla Compras (${ids.compras})`);
  if (!plan) problems.push(`no existe la tabla Plan de cuentas (${ids.planDeCuentas})`);
  if (compras && plan) {
    for (const link of COMPRAS_LINKS) {
      const iguales = compras.fields.filter((f) => f.name === link.name);
      if (iguales.length === 0) {
        faltan.links.push(link);
        continue;
      }
      const f = iguales[0];
      const where = `Compras › ${link.name}`;
      if (iguales.length > 1) problems.push(`${where}: hay ${iguales.length} campos con ese nombre`);
      if (f.type !== "multipleRecordLinks") {
        problems.push(`${where} es ${f.type}, se esperaba multipleRecordLinks`);
        continue;
      }
      if (f.options?.linkedTableId !== plan.id) problems.push(`${where} apunta a ${f.options?.linkedTableId}, se esperaba Plan de cuentas (${plan.id})`);
      real.compras[link.key] = f.id;
      const inverso = f.options?.inverseLinkFieldId ? plan.fields.find((x) => x.id === f.options.inverseLinkFieldId) : undefined;
      if (!inverso) problems.push(`${where}: no tiene campo inverso en Plan de cuentas`);
      else {
        real.planDeCuentas[link.inverse] = inverso.id;
        if (inverso.type !== "multipleRecordLinks" || inverso.options?.linkedTableId !== compras.id) problems.push(`Plan de cuentas › ${inverso.name}: no es el inverso de ${where}`);
      }
    }
    const asig = compras.fields.filter((f) => f.name === ASIGNACION.name);
    if (asig.length === 0) faltan.asignacion = true;
    else {
      const f = asig[0];
      const where = `Compras › ${ASIGNACION.name}`;
      if (asig.length > 1) problems.push(`${where}: hay ${asig.length} campos con ese nombre`);
      if (f.type !== "singleSelect") problems.push(`${where} es ${f.type}, se esperaba singleSelect`);
      else {
        const opciones = nombresDeOpciones(f);
        if (opciones.join("|") !== ASIGNACION.choices.join("|")) problems.push(`${where}: opciones «${opciones.join(", ")}», se esperaban «${ASIGNACION.choices.join(", ")}»`);
        real.compras[ASIGNACION.key] = f.id;
      }
    }
    const asientos = compras.fields.find((f) => f.id === ids.comprasAsientos);
    if (!asientos) problems.push(`Compras › «Asientos» (${ids.comprasAsientos}) no existe: corré setup:asientos`);
    else if (asientos.type !== "multipleRecordLinks") problems.push(`Compras › «Asientos» es ${asientos.type}, se esperaba multipleRecordLinks`);
  }
  const egresos = parametros.filter((r) => r.concepto === PARAMETRO_EGRESOS);
  if (egresos.length === 0) problems.push(`Parámetros › «${PARAMETRO_EGRESOS}» no existe: corré setup:ventas-contabilidad (este script nunca crea Parámetros)`);
  else if (egresos.length > 1) problems.push(`Parámetros › «${PARAMETRO_EGRESOS}» está ${egresos.length} veces`);
  return { problems, faltan, real };
}

/** Diferencias entre los IDs reales y schema.ts. */
export function contraSchema(real, comprasSchema, planSchema) {
  const problems = [];
  for (const link of COMPRAS_LINKS) {
    const c = real.compras[link.key];
    const i = real.planDeCuentas[link.inverse];
    if (c && comprasSchema.fields[link.key] !== c) problems.push(`compras.${link.key}: real ${c} ≠ schema.ts ${comprasSchema.fields[link.key] ?? "(falta)"}`);
    if (i && planSchema.fields[link.inverse] !== i) problems.push(`planDeCuentas.${link.inverse}: real ${i} ≠ schema.ts ${planSchema.fields[link.inverse] ?? "(falta)"}`);
  }
  const a = real.compras[ASIGNACION.key];
  if (a && comprasSchema.fields[ASIGNACION.key] !== a) problems.push(`compras.${ASIGNACION.key}: real ${a} ≠ schema.ts ${comprasSchema.fields[ASIGNACION.key] ?? "(falta)"}`);
  return problems;
}

function idLines(real) {
  return [
    "  compras",
    ...COMPRAS_LINKS.map((l) => `    ${l.key}: "${real.compras[l.key] ?? "(falta)"}",  // Compras › ${l.name} (multipleRecordLinks)`),
    `    ${ASIGNACION.key}: "${real.compras[ASIGNACION.key] ?? "(falta)"}",  // Compras › ${ASIGNACION.name} (singleSelect)`,
    "  planDeCuentas",
    ...COMPRAS_LINKS.map((l) => `    ${l.inverse}: "${real.planDeCuentas[l.inverse] ?? "(falta)"}",  // Plan de cuentas › inverso de Compras › ${l.name}`),
  ];
}

async function leerParametros(request, baseId, parametros) {
  const P = parametros.fields;
  return (await readRecords(request, baseId, parametros.id, [P.concepto, P.valor])).map((r) => ({ id: r.id, concepto: text(r.fields?.[P.concepto]), valor: text(r.fields?.[P.valor]) }));
}

/**
 * @param {{ token?: string, baseId?: string, mode?: "dry-run" | "apply" | "verify", fetch?: typeof fetch,
 *           sleep?: (ms: number) => Promise<void>, log?: (s: string) => void,
 *           error?: (s: string) => void, schemaSource?: string }} options
 * @returns {Promise<0 | 1>}
 */
export async function setupComprasContabilidad({ token, baseId, mode = "dry-run", fetch: fetchImpl = fetch, sleep = sleepDefault, log = console.log, error = console.error, schemaSource }) {
  if (!token || !baseId) {
    error("✖ Faltan AIRTABLE_TOKEN o AIRTABLE_BASE_ID en .env.local.");
    return 1;
  }
  const request = makeRequester(fetchImpl, token, sleep);
  const meta = `https://api.airtable.com/v0/meta/bases/${baseId}/tables`;
  const comprasSchema = schemaTable("compras", schemaSource);
  const planSchema = schemaTable("planDeCuentas", schemaSource);
  const parametros = schemaTable("parametros", schemaSource);
  const ids = { compras: comprasSchema.id, planDeCuentas: planSchema.id, comprasAsientos: comprasSchema.fields.asientos };

  let tables;
  let params;
  try {
    tables = (await request("GET", meta)).tables;
    params = await leerParametros(request, baseId, parametros);
  } catch (err) {
    error(`✖ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let estado = analizar(tables, params, ids);
  if (estado.problems.length > 0) {
    error("✖ La base no coincide con lo esperado (no se crea nada):");
    for (const p of estado.problems) error(`  - ${p}`);
    return 1;
  }
  const pendientes = estado.faltan.links.length + (estado.faltan.asignacion ? 1 : 0);

  if (mode === "dry-run" && pendientes > 0) {
    log("Dry-run (no se escribe nada). Con --apply se crearía:");
    for (const l of estado.faltan.links) {
      log(`  + Compras › «${l.name}» (link a Plan de cuentas)`);
      log(`  + Plan de cuentas › inverso de «${l.name}» (lo crea Airtable)`);
    }
    if (estado.faltan.asignacion) log(`  + Compras › «${ASIGNACION.name}» (single select: ${ASIGNACION.choices.join(", ")}; sin valor en los registros existentes)`);
    log(
      `Total: ${pendientes} campo(s) en Compras, ${estado.faltan.links.length} inverso(s) en Plan de cuentas. Ningún registro ni Parámetro se escribe; «Asientos» y «${PARAMETRO_EGRESOS}» ya existen.`,
    );
    return 0;
  }

  if (mode === "verify" && pendientes > 0) {
    error("✖ Falta crear (corré con --apply):");
    for (const l of estado.faltan.links) error(`  - Compras › «${l.name}» (link a Plan de cuentas)`);
    if (estado.faltan.asignacion) error(`  - Compras › «${ASIGNACION.name}» (single select)`);
    return 1;
  }

  if (mode === "apply" && pendientes > 0) {
    const changes = [];
    try {
      for (const l of estado.faltan.links) {
        const created = await request("POST", `${meta}/${ids.compras}/fields`, { name: l.name, type: "multipleRecordLinks", description: l.description, options: { linkedTableId: ids.planDeCuentas } });
        changes.push(`link «Compras › ${l.name}» creado (${created.id}) y su inverso en Plan de cuentas (${created.options?.inverseLinkFieldId ?? "?"})`);
      }
      if (estado.faltan.asignacion) {
        const created = await request("POST", `${meta}/${ids.compras}/fields`, {
          name: ASIGNACION.name,
          type: "singleSelect",
          description: ASIGNACION.description,
          options: { choices: ASIGNACION.choices.map((name) => ({ name })) },
        });
        changes.push(`single select «Compras › ${ASIGNACION.name}» creado (${created.id})`);
      }
      tables = (await request("GET", meta)).tables;
    } catch (err) {
      error(`✖ ${err instanceof Error ? err.message : String(err)}`);
      for (const c of changes) error(`  hecho antes del error: ${c}`);
      error("  Corré el script de nuevo: reusa lo que ya existe.");
      return 1;
    }
    for (const c of changes) log(`+ ${c}`);
    estado = analizar(tables, params, ids);
    if (estado.problems.length > 0 || estado.faltan.links.length > 0 || estado.faltan.asignacion) {
      error("✖ Después de crear, la base sigue sin coincidir:");
      for (const p of estado.problems) error(`  - ${p}`);
      return 1;
    }
  }

  // Sin pendientes (o recién creados): contra schema.ts.
  const schemaProblems = contraSchema(estado.real, comprasSchema, planSchema);
  if (schemaProblems.length > 0) {
    error("✖ Los IDs reales no coinciden con lib/airtable/schema.ts:");
    for (const p of schemaProblems) error(`  - ${p}`);
    error("IDs reales:");
    for (const line of idLines(estado.real)) error(line);
    error(`✖ ${UPDATE_SCHEMA_MESSAGE}`);
    return 1;
  }
  if (mode !== "verify" && pendientes === 0) log("Nada para crear: todo existe.");
  log("✔ Compras › «Categoría cuenta», «Forma de pago», «Cuenta Otros Tributos» (links a Plan de cuentas, con sus inversos) y «Asignación» (Corporativo, SK, LR) coinciden con lib/airtable/schema.ts; «Asientos» existe.");
  for (const line of idLines(estado.real)) log(line);

  // Datos y valores (solo lectura): «uno o ninguno» en los links y el Parámetro de egresos.
  let compras;
  let cuentas;
  try {
    compras = await readRecords(request, baseId, ids.compras, COMPRAS_LINKS.map((l) => comprasSchema.fields[l.key]));
    const valor = params.find((r) => r.concepto === PARAMETRO_EGRESOS)?.valor;
    const PC = planSchema.fields;
    cuentas = valor
      ? (await readRecords(request, baseId, ids.planDeCuentas, [PC.codigo, PC.imputable, PC.estado])).map((r) => ({
          id: r.id,
          codigo: text(r.fields?.[PC.codigo]),
          imputable: r.fields?.[PC.imputable] === true,
          estado: text(r.fields?.[PC.estado]),
        }))
      : [];
  } catch (err) {
    error(`✖ No se pudieron leer los datos: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const valor = params.find((r) => r.concepto === PARAMETRO_EGRESOS)?.valor ?? "";
  const { cuenta, aviso } = cuentaPorDefecto(valor, "egresos", cuentas);
  if (aviso) log(`⚠ ${aviso}`);
  else log(`✔ Parámetros › «${PARAMETRO_EGRESOS}» = ${cuenta ? `«${cuenta.codigo}»` : "vacío (sin cuenta por defecto)"}`);
  const multiples = COMPRAS_LINKS.flatMap((l) => compras.filter((r) => (r.fields?.[comprasSchema.fields[l.key]] ?? []).length > 1).map((r) => `${r.id} (${l.name})`));
  if (multiples.length > 0) {
    error(`✖ Compras con más de una cuenta en un link de un solo registro: ${multiples.join(", ")}`);
    return 1;
  }
  log(`✔ Datos: ${compras.length} compras, ninguna con más de una cuenta en «Categoría cuenta», «Forma de pago» ni «Cuenta Otros Tributos».`);
  return 0;
}
