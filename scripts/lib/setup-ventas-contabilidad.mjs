/**
 * Lógica de `npm run setup:ventas-contabilidad` (CC-F6-04a), con fetch, sleep y salida inyectables.
 *
 * Esquema ADITIVO para la contabilidad de Ventas. Nunca modifica ni borra campos ni registros:
 * - Ventas › «Categoría cuenta» y «Cuenta Otros Tributos»: links a Plan de cuentas (multi-link: la
 *   Meta API no crea links de un solo registro; «uno o ninguno» lo hace cumplir la app). Cada uno
 *   hace que Airtable cree su campo inverso en Plan de cuentas (no se puede evitar, renombrar ni
 *   borrar por API): se registran en schema.ts como inversos contables de solo lectura.
 * - Parámetros › «Cuenta de ingresos por defecto» y «Cuenta de egresos por defecto», con el Valor
 *   VACÍO. A diferencia de setup:asientos, nunca se completa un Valor vacío: las cuentas por
 *   defecto todavía no están decididas (las carga un Admin en Maestros › Parámetros).
 * - Ventas › «Asientos» ya existe (inverso de Asientos › Venta, CC-F6-02a): no se crea nada.
 *
 * Modos:
 * - por defecto (dry-run): solo GET; muestra lo que se crearía. Si no falta nada, compara con
 *   schema.ts como `--verify`.
 * - `--apply`: crea lo que falta (reusa por nombre: nunca duplica) y muestra los IDs. Si algo se
 *   creó → 1 («Actualizá schema.ts…»), como los demás setup.
 * - `--verify`: solo GET. ✖ (→ 1): un campo que falta, con otro tipo o destino, sin inverso o con
 *   otro ID que schema.ts; un Parámetro que falta o que está repetido; una Venta con más de una
 *   cuenta en alguno de los dos links. ⚠ (→ 0): un Parámetro con un Valor que no sirve (vacío está bien).
 *
 * Nunca imprime el token. Pedidos espaciados (≤ 4 por segundo; el límite de Airtable es 5).
 */
import { cuentaPorDefecto, PARAMETROS_CUENTAS } from "../../lib/contabilidad/parametros-cuentas.ts";
import { schemaTable } from "./schema-ids.mjs";

export const UPDATE_SCHEMA_MESSAGE = "Actualizá schema.ts con estos IDs antes de usar la app.";
export const MIN_INTERVAL_MS = 250;

/** Links nuevos de Ventas → Plan de cuentas. `inverse` = clave del inverso en schema.ts (planDeCuentas). */
export const VENTAS_LINKS = [
  {
    key: "categoriaCuenta",
    name: "Categoría cuenta",
    inverse: "ventasCategoria",
    description: "Cuenta de ingresos (rubro 4) de la venta. En la app se muestra como «Categoría». Una sola cuenta (regla de la app).",
  },
  {
    key: "cuentaOtrosTributos",
    name: "Cuenta Otros Tributos",
    inverse: "ventasOtrosTributos",
    description: "Cuenta de Otros Tributos de la venta (2.1.3.xx). Una sola cuenta (regla de la app).",
  },
];

/** Parámetros nuevos: se crean con el Valor vacío y nunca se completan desde acá. */
export const PARAMETROS_NUEVOS = [
  {
    concepto: PARAMETROS_CUENTAS.ingresos.concepto,
    descripcion: "Código de la cuenta de ingresos (rubro 4, imputable y activa) que se usa cuando una venta no tiene cuenta. Vacío = sin cuenta por defecto.",
  },
  {
    concepto: PARAMETROS_CUENTAS.egresos.concepto,
    descripcion: "Código de la cuenta de egresos (rubro 5, imputable y activa) que se usa cuando una compra no tiene cuenta. Vacío = sin cuenta por defecto.",
  },
];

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

/**
 * Estado de la base frente al spec: qué falta crear, qué está mal (estructura: nunca se arregla
 * sola) y los IDs reales de lo que existe.
 */
export function analizar(tables, parametros, ids) {
  const problems = [];
  const faltan = { links: [], parametros: [] };
  const real = { ventas: {}, planDeCuentas: {} };
  const ventas = tables.find((t) => t.id === ids.ventas);
  const plan = tables.find((t) => t.id === ids.planDeCuentas);
  if (!ventas) problems.push(`no existe la tabla Ventas (${ids.ventas})`);
  if (!plan) problems.push(`no existe la tabla Plan de cuentas (${ids.planDeCuentas})`);
  if (ventas && plan) {
    for (const link of VENTAS_LINKS) {
      const iguales = ventas.fields.filter((f) => f.name === link.name);
      if (iguales.length === 0) {
        faltan.links.push(link);
        continue;
      }
      const f = iguales[0];
      const where = `Ventas › ${link.name}`;
      if (iguales.length > 1) problems.push(`${where}: hay ${iguales.length} campos con ese nombre`);
      if (f.type !== "multipleRecordLinks") {
        problems.push(`${where} es ${f.type}, se esperaba multipleRecordLinks`);
        continue;
      }
      if (f.options?.linkedTableId !== plan.id) problems.push(`${where} apunta a ${f.options?.linkedTableId}, se esperaba Plan de cuentas (${plan.id})`);
      real.ventas[link.key] = f.id;
      const inverso = f.options?.inverseLinkFieldId ? plan.fields.find((x) => x.id === f.options.inverseLinkFieldId) : undefined;
      if (!inverso) problems.push(`${where}: no tiene campo inverso en Plan de cuentas`);
      else {
        real.planDeCuentas[link.inverse] = inverso.id;
        if (inverso.type !== "multipleRecordLinks" || inverso.options?.linkedTableId !== ventas.id) problems.push(`Plan de cuentas › ${inverso.name}: no es el inverso de ${where}`);
      }
    }
  }
  for (const p of PARAMETROS_NUEVOS) {
    const iguales = parametros.filter((r) => r.concepto === p.concepto);
    if (iguales.length === 0) faltan.parametros.push(p);
    else if (iguales.length > 1) problems.push(`Parámetros › «${p.concepto}» está ${iguales.length} veces`);
  }
  return { problems, faltan, real };
}

/** Diferencias entre los IDs reales y schema.ts. */
export function contraSchema(real, ventasSchema, planSchema) {
  const problems = [];
  for (const link of VENTAS_LINKS) {
    const v = real.ventas[link.key];
    const i = real.planDeCuentas[link.inverse];
    if (v && ventasSchema.fields[link.key] !== v) problems.push(`ventas.${link.key}: real ${v} ≠ schema.ts ${ventasSchema.fields[link.key] ?? "(falta)"}`);
    if (i && planSchema.fields[link.inverse] !== i) problems.push(`planDeCuentas.${link.inverse}: real ${i} ≠ schema.ts ${planSchema.fields[link.inverse] ?? "(falta)"}`);
  }
  return problems;
}

function idLines(real) {
  return [
    "  ventas",
    ...VENTAS_LINKS.map((l) => `    ${l.key}: "${real.ventas[l.key] ?? "(falta)"}",  // Ventas › ${l.name} (multipleRecordLinks)`),
    "  planDeCuentas",
    ...VENTAS_LINKS.map((l) => `    ${l.inverse}: "${real.planDeCuentas[l.inverse] ?? "(falta)"}",  // Plan de cuentas › inverso de Ventas › ${l.name}`),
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
export async function setupVentasContabilidad({ token, baseId, mode = "dry-run", fetch: fetchImpl = fetch, sleep = sleepDefault, log = console.log, error = console.error, schemaSource }) {
  if (!token || !baseId) {
    error("✖ Faltan AIRTABLE_TOKEN o AIRTABLE_BASE_ID en .env.local.");
    return 1;
  }
  const request = makeRequester(fetchImpl, token, sleep);
  const meta = `https://api.airtable.com/v0/meta/bases/${baseId}/tables`;
  const ventasSchema = schemaTable("ventas", schemaSource);
  const planSchema = schemaTable("planDeCuentas", schemaSource);
  const parametros = schemaTable("parametros", schemaSource);
  const ids = { ventas: ventasSchema.id, planDeCuentas: planSchema.id };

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
  const pendientes = estado.faltan.links.length + estado.faltan.parametros.length;

  if (mode === "dry-run" && pendientes > 0) {
    log("Dry-run (no se escribe nada). Con --apply se crearía:");
    for (const l of estado.faltan.links) {
      log(`  + Ventas › «${l.name}» (link a Plan de cuentas)`);
      log(`  + Plan de cuentas › inverso de «${l.name}» (lo crea Airtable)`);
    }
    for (const p of estado.faltan.parametros) log(`  + Parámetros › «${p.concepto}» con el Valor vacío`);
    log(`Total: ${estado.faltan.links.length} campo(s) en Ventas, ${estado.faltan.links.length} inverso(s) en Plan de cuentas, ${estado.faltan.parametros.length} registro(s) en Parámetros. Nada más.`);
    return 0;
  }

  if (mode === "verify" && pendientes > 0) {
    error("✖ Falta crear (corré con --apply):");
    for (const l of estado.faltan.links) error(`  - Ventas › «${l.name}» (link a Plan de cuentas)`);
    for (const p of estado.faltan.parametros) error(`  - Parámetros › «${p.concepto}»`);
    return 1;
  }

  if (mode === "apply" && pendientes > 0) {
    const changes = [];
    try {
      for (const l of estado.faltan.links) {
        const created = await request("POST", `${meta}/${ids.ventas}/fields`, { name: l.name, type: "multipleRecordLinks", description: l.description, options: { linkedTableId: ids.planDeCuentas } });
        changes.push(`link «Ventas › ${l.name}» creado (${created.id}) y su inverso en Plan de cuentas (${created.options?.inverseLinkFieldId ?? "?"})`);
      }
      if (estado.faltan.parametros.length > 0) {
        const P = parametros.fields;
        // Sin Valor: queda vacío a propósito.
        const data = await request("POST", `https://api.airtable.com/v0/${baseId}/${parametros.id}`, {
          records: estado.faltan.parametros.map((p) => ({ fields: { [P.concepto]: p.concepto, [P.descripcion]: p.descripcion } })),
        });
        // La respuesta trae los campos por nombre: el Concepto sale del pedido (mismo orden).
        for (const [i, r] of (data.records ?? []).entries()) changes.push(`Parámetros › «${estado.faltan.parametros[i]?.concepto ?? "?"}» creado vacío (${r.id})`);
      }
      tables = (await request("GET", meta)).tables;
      params = await leerParametros(request, baseId, parametros);
    } catch (err) {
      error(`✖ ${err instanceof Error ? err.message : String(err)}`);
      for (const c of changes) error(`  hecho antes del error: ${c}`);
      error("  Corré el script de nuevo: reusa lo que ya existe.");
      return 1;
    }
    for (const c of changes) log(`+ ${c}`);
    estado = analizar(tables, params, ids);
    if (estado.problems.length > 0 || estado.faltan.links.length + estado.faltan.parametros.length > 0) {
      error("✖ Después de crear, la base sigue sin coincidir:");
      for (const p of estado.problems) error(`  - ${p}`);
      return 1;
    }
  }

  // Sin pendientes (o recién creados): contra schema.ts.
  const schemaProblems = contraSchema(estado.real, ventasSchema, planSchema);
  if (schemaProblems.length > 0) {
    error("✖ Los IDs reales no coinciden con lib/airtable/schema.ts:");
    for (const p of schemaProblems) error(`  - ${p}`);
    error("IDs reales:");
    for (const line of idLines(estado.real)) error(line);
    error(`✖ ${UPDATE_SCHEMA_MESSAGE}`);
    return 1;
  }
  if (mode !== "verify" && pendientes === 0) log("Nada para crear: todo existe.");
  log("✔ Ventas › «Categoría cuenta» y «Cuenta Otros Tributos» (links a Plan de cuentas) y sus inversos coinciden con lib/airtable/schema.ts.");
  for (const line of idLines(estado.real)) log(line);

  // Datos y valores (solo lectura): «uno o ninguno» en los links y Parámetros utilizables.
  let ventas;
  let cuentas;
  try {
    ventas = await readRecords(request, baseId, ids.ventas, VENTAS_LINKS.map((l) => ventasSchema.fields[l.key]));
    const conValor = PARAMETROS_NUEVOS.some((p) => params.find((r) => r.concepto === p.concepto)?.valor);
    const PC = planSchema.fields;
    cuentas = conValor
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
  const multiples = VENTAS_LINKS.flatMap((l) => ventas.filter((r) => (r.fields?.[ventasSchema.fields[l.key]] ?? []).length > 1).map((r) => `${r.id} (${l.name})`));
  for (const tipo of Object.keys(PARAMETROS_CUENTAS)) {
    const valor = params.find((r) => r.concepto === PARAMETROS_CUENTAS[tipo].concepto)?.valor ?? "";
    const { cuenta, aviso } = cuentaPorDefecto(valor, tipo, cuentas);
    if (aviso) log(`⚠ ${aviso}`);
    else log(`✔ Parámetros › «${PARAMETROS_CUENTAS[tipo].concepto}» = ${cuenta ? `«${cuenta.codigo}»` : "vacío (sin cuenta por defecto)"}`);
  }
  if (multiples.length > 0) {
    error(`✖ Ventas con más de una cuenta en un link de un solo registro: ${multiples.join(", ")}`);
    return 1;
  }
  log(`✔ Datos: ${ventas.length} ventas, ninguna con más de una cuenta en «Categoría cuenta» ni en «Cuenta Otros Tributos».`);
  return 0;
}
