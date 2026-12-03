/**
 * Lógica de `npm run setup:asientos` (CC-F6-02a), con fetch, sleep y salida inyectables.
 *
 * Crea (o verifica) las cuatro tablas contables de Fase 6 —Asientos, Líneas de asiento,
 * Aplicaciones y Cierres mensuales—, sus campos y links, y los 2 Parámetros contables.
 * Solo estructura: ninguna lógica contable ni registros en las tablas nuevas.
 *
 * - Idempotente: una tabla o un campo que ya existe (por nombre) se verifica y se reusa; nunca
 *   se duplica. Un campo con otro tipo no se puede arreglar por la Meta API: se informa (→ 1).
 * - Los links crean su campo inverso en la tabla destino (Airtable no deja evitarlo). Se
 *   reconocen por `inverseLinkFieldId` y sus IDs tienen que coincidir con schema.ts.
 * - Parámetros: se crea el Concepto si falta; si existe con el Valor vacío se completa; si tiene
 *   otro Valor no se pisa (se informa).
 * - `--verify`: solo GET. Compara la base con este spec y con lib/airtable/schema.ts y, si coincide,
 *   revisa los datos (CC-F6-02b-FIX/FIX2, `detectarInconsistencias` de lib/contabilidad/integridad.ts):
 *   ✖ (→ 1, con los IDs): un origen con más de un asiento Vigente; un Vigente de Venta/Compra/Tesorería
 *   sin el link a su origen; un Vigente con menos de 2 líneas; un Vigente con Debe ≠ Haber; un Vigente
 *   con algún Debe/Haber vacío o no numérico (nunca se toma como 0); un Vigente con Origen vacío o
 *   desconocido (CC-F6-02b-FIX3: fail-closed para todo registro activo).
 *   ✖ también: un Vigente con una línea que no cumple `lineaActivaValida` (CC-F6-02b-FIX4).
 *   ✖ también: una Venta o Compra con «Categoría cuenta» sin Vigente (CC-F6-04b / 05b) o cuyo Vigente no
 *   coincide con lo guardado en ella (CC-F6-04c / 05c).
 *   ⚠ aviso (→ 0): borradores huérfanos = todo asiento no Vigente y sin vincular de más de 10 minutos
 *   (Anulado, o con Estado vacío/inválido; ahí aparecen también los asientos anulados y CONSERVADOS
 *   para revisión manual), líneas sin asiento y
 *   líneas que apuntan a un asiento que no existe. Solo informa: nunca borra ni corrige nada. Se corre con `node --experimental-strip-types` para importar el .ts.
 * - Si algo se creó, imprime los IDs y → 1 («Actualizá schema.ts…»), como los demás setup.
 *
 * Nunca imprime el token. Pedidos espaciados (≤ 4 por segundo; el límite de Airtable es 5).
 */
import { detectarInconsistencias, hayErrores, ventasSinAsientoVigente } from "../../lib/contabilidad/integridad.ts";
// CC-F6-04c: importa `armarAsientoVenta` (alias `@/` y sin extensión): lo resuelve scripts/lib/ts-paths.mjs (`--import`).
import { diferenciasAsientoVenta } from "../../lib/contabilidad/verificar-ventas.ts";
// CC-F6-05c: lo mismo para Compras (`armarAsientoCompra`).
import { diferenciasAsientoCompra } from "../../lib/contabilidad/verificar-compras.ts";
import { schemaTable } from "./schema-ids.mjs";

export const UPDATE_SCHEMA_MESSAGE = "Actualizá schema.ts con estos IDs antes de usar la app.";
export const MIN_INTERVAL_MS = 250;
/** Tipos calculados: nunca pueden existir en una tabla contable (createdTime sí: lo llena Airtable). */
const CALCULADOS = ["formula", "rollup", "lookup", "count", "multipleLookupValues"];

const date = { dateFormat: { name: "european" } };
const money = (name) => ({ name, type: "number", options: { precision: 2 } });
const tc = (name) => ({ name, type: "number", options: { precision: 4 } });
const text = (name, description) => ({ name, type: "singleLineText", ...(description ? { description } : {}) });
const select = (name, choices) => ({ name, type: "singleSelect", options: { choices: choices.map((c) => ({ name: c })) } });

export const ORIGENES = ["Venta", "Compra", "Tesorería", "Migración", "Apertura", "Cierre"];
export const ESTADOS_ASIENTO = ["Vigente", "Anulado"];
export const CLASES = ["Normal", "No documentado"];
export const MONEDAS = ["ARS", "USD"];
export const ESTADOS_CIERRE = ["Cerrado", "Reabierto"];

/**
 * Las 4 tablas, en orden de creación. `fields` = campos simples (el primero es el primario);
 * `fallbackPrimary` = primario de texto si Airtable rechaza un número como primario (el número
 * pasa a ser un campo común); `links` = links (un solo registro, por regla de la app), `target` = clave de schema.ts
 * (o de una tabla de este spec) e `inverse` = clave del campo inverso en la tabla destino.
 */
export const TABLE_SPECS = [
  {
    key: "asientos",
    name: "Asientos",
    description: "Asientos contables (Fase 6). Solo Admin. El número se calcula al leer (Fecha y fecha de creación del registro); nunca se guarda.",
    fields: [
      { key: "concepto", ...text("Concepto") },
      { key: "fecha", name: "Fecha", type: "date", options: date },
      { key: "origen", ...select("Origen", ORIGENES) },
      { key: "estado", ...select("Estado", ESTADOS_ASIENTO) },
      { key: "clase", ...select("Clase", CLASES) },
      { key: "creadoPor", ...text("Creado por", "Email del usuario que creó el asiento (lo escribe el servidor).") },
      // Sin campo «Creado» (createdTime): la Meta API no lo crea (422 UNSUPPORTED_FIELD_TYPE_FOR_CREATE).
      // El orden usa el `createdTime` que la API devuelve en todo registro (el mismo valor).
    ],
    links: [
      { key: "venta", name: "Venta", target: "ventas", inverse: "asientos" },
      { key: "compra", name: "Compra", target: "compras", inverse: "asientos" },
      { key: "tesoreria", name: "Tesorería", target: "tesoreria", inverse: "asientos" },
    ],
  },
  {
    key: "lineasAsiento",
    name: "Líneas de asiento",
    description: "Líneas (debe y haber en pesos) de cada asiento contable (Fase 6). Solo Admin.",
    fields: [
      { key: "orden", name: "Orden", type: "number", options: { precision: 0 } },
      { key: "debe", ...money("Debe") },
      { key: "haber", ...money("Haber") },
      { key: "monedaOriginal", ...select("Moneda original", MONEDAS) },
      { key: "importeMonedaOriginal", ...money("Importe en moneda original") },
      { key: "tc", ...tc("TC") },
    ],
    fallbackPrimary: { key: "linea", ...text("Línea") },
    links: [
      { key: "asiento", name: "Asiento", target: "asientos", inverse: "lineas" },
      { key: "cuenta", name: "Cuenta", target: "planDeCuentas", inverse: "lineasDeAsiento" },
      { key: "unidadNegocio", name: "UN", target: "unidadesNegocio", inverse: "lineasDeAsiento" },
      { key: "proyecto", name: "Proyecto", target: "proyectos", inverse: "lineasDeAsiento" },
      { key: "cliente", name: "Cliente", target: "clientes", inverse: "lineasDeAsiento" },
      { key: "proveedor", name: "Proveedor", target: "proveedores", inverse: "lineasDeAsiento" },
    ],
  },
  {
    key: "aplicaciones",
    name: "Aplicaciones",
    description: "Aplicación de un movimiento de Tesorería a una Venta o Compra (Fase 6). Solo Admin.",
    fields: [{ key: "importeAplicado", ...money("Importe aplicado") }],
    fallbackPrimary: { key: "aplicacion", ...text("Aplicación") },
    links: [
      { key: "movimientoTesoreria", name: "Movimiento de Tesorería", target: "tesoreria", inverse: "aplicaciones" },
      { key: "venta", name: "Venta", target: "ventas", inverse: "aplicaciones" },
      { key: "compra", name: "Compra", target: "compras", inverse: "aplicaciones" },
    ],
  },
  {
    key: "cierresMensuales",
    name: "Cierres mensuales",
    description: "Cierre contable de cada mes (Fase 6). Solo Admin. Mes = AAAA-MM.",
    fields: [
      { key: "mes", ...text("Mes", "AAAA-MM (como los meses de la app).") },
      { key: "tcCierre", ...tc("TC de cierre") },
      { key: "estado", ...select("Estado", ESTADOS_CIERRE) },
      { key: "cerradoPor", ...text("Cerrado por", "Email del usuario que cerró el mes (lo escribe el servidor).") },
      { key: "fechaCierre", name: "Fecha de cierre", type: "date", options: date },
    ],
    links: [{ key: "asientoAjuste", name: "Asiento de ajuste", target: "asientos", inverse: "cierresMensuales" }],
  },
];

/** Parámetros contables (Concepto → Valor), con el formato de los existentes (texto; tasas como decimal). */
export const PARAMETROS = [
  {
    concepto: "Fecha de cierre del ejercicio",
    valor: "06-30",
    descripcion: "Día y mes de cierre del ejercicio contable, con formato MM-DD (30/06 = 06-30).",
  },
  {
    concepto: "Participación SK",
    valor: "0.5",
    descripcion: "Participación de SK en los resultados, como decimal (0.5 = 50 %). LR es el resto (lo calcula la app).",
  },
];

/** Claves de schema.ts de las tablas que reciben un link inverso (las existentes). */
export const EXISTING_TARGETS = ["ventas", "compras", "tesoreria", "planDeCuentas", "unidadesNegocio", "proyectos", "clientes", "proveedores"];

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

/** El campo tal como lo recibe la Meta API (sin la clave de schema.ts). */
const withoutKey = (field) => Object.fromEntries(Object.entries(field).filter(([k]) => k !== "key"));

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

function trySchema(key, schemaSource) {
  try {
    return schemaTable(key, schemaSource);
  } catch {
    return null;
  }
}

function linkField(link, linkedTableId) {
  // Sin `prefersSingleRecordLink`: la Meta API lo rechaza al crear (422) y no deja cambiarlo
  // después. «Un solo registro» lo hace cumplir la app (CC-F6-02b).
  return { name: link.name, type: "multipleRecordLinks", options: { linkedTableId } };
}

/** Diferencias de tipo/opciones entre un campo real y el esperado. */
function fieldProblems(table, real, want) {
  const where = `${table} › ${want.name}`;
  if (real.type !== want.type) return [`${where} es ${real.type}, se esperaba ${want.type}`];
  const problems = [];
  if (want.type === "number" && real.options?.precision !== want.options.precision) {
    problems.push(`${where} tiene precisión ${real.options?.precision}, se esperaba ${want.options.precision}`);
  }
  if (want.type === "singleSelect") {
    const got = (real.options?.choices ?? []).map((c) => c.name).sort();
    const exp = want.options.choices.map((c) => c.name).sort();
    if (JSON.stringify(got) !== JSON.stringify(exp)) problems.push(`${where} tiene las opciones [${got.join("|")}], se esperaban [${exp.join("|")}]`);
  }
  if (want.type === "multipleRecordLinks") {
    if (real.options?.linkedTableId !== want.options.linkedTableId) problems.push(`${where} apunta a ${real.options?.linkedTableId}, se esperaba ${want.options.linkedTableId}`);
  }
  return problems;
}

/** Campos esperados de una tabla del spec (con los links resueltos), primario primero. */
function expectedFields(spec, real, tableIdOf) {
  const primaryName = real?.fields.find((f) => f.id === real.primaryFieldId)?.name;
  const usesFallback = spec.fallbackPrimary && primaryName === spec.fallbackPrimary.name;
  const simple = usesFallback ? [spec.fallbackPrimary, ...spec.fields] : spec.fields;
  return {
    primaryName: usesFallback ? spec.fallbackPrimary.name : spec.fields[0].name,
    fields: [...simple, ...spec.links.map((l) => ({ key: l.key, ...linkField(l, tableIdOf(l.target)) }))],
  };
}

/**
 * Compara la base real con el spec y con schema.ts. Devuelve { problems, ids } donde ids son los
 * IDs reales (tabla → { id, fields: { clave: id } }) para imprimir.
 */
export function verifyBase(tables, schemaSource) {
  const problems = [];
  const byName = new Map(tables.map((t) => [t.name, t]));
  const byId = new Map(tables.map((t) => [t.id, t]));
  const existingIds = Object.fromEntries(EXISTING_TARGETS.map((k) => [k, schemaTable(k, schemaSource).id]));
  const tableIdOf = (key) => existingIds[key] ?? byName.get(TABLE_SPECS.find((s) => s.key === key)?.name)?.id ?? `(${key} no existe)`;
  /** clave de tabla → { clave de campo → id real } (tablas nuevas e inversos en las existentes). */
  const real = {};
  const ensure = (k) => (real[k] ??= { id: null, fields: {} });

  for (const spec of TABLE_SPECS) {
    const table = byName.get(spec.name);
    if (!table) {
      problems.push(`falta la tabla «${spec.name}»`);
      continue;
    }
    ensure(spec.key).id = table.id;
    const { primaryName, fields } = expectedFields(spec, table, tableIdOf);
    const primary = table.fields.find((f) => f.id === table.primaryFieldId);
    if (primary?.name !== primaryName) problems.push(`${spec.name}: el campo primario es «${primary?.name}», se esperaba «${primaryName}»`);
    for (const want of fields) {
      const f = table.fields.find((x) => x.name === want.name);
      if (!f) {
        problems.push(`${spec.name}: falta el campo «${want.name}»`);
        continue;
      }
      real[spec.key].fields[want.key] = f.id;
      problems.push(...fieldProblems(spec.name, f, want));
      if (want.type === "multipleRecordLinks") {
        const link = spec.links.find((l) => l.key === want.key);
        const inverseId = f.options?.inverseLinkFieldId;
        if (!inverseId) problems.push(`${spec.name} › ${want.name}: no tiene campo inverso`);
        else ensure(link.target).fields[link.inverse] = inverseId;
      }
    }
    for (const f of table.fields) {
      if (CALCULADOS.includes(f.type)) problems.push(`${spec.name}: el campo «${f.name}» es calculado (${f.type}): no puede existir`);
    }
  }

  // Ningún campo de más en las tablas nuevas: solo los del spec y los inversos de otra tabla
  // nueva (Asientos › Líneas de asiento / Cierres mensuales), ya registrados en `real`.
  for (const spec of TABLE_SPECS) {
    const table = byName.get(spec.name);
    if (!table) continue;
    const known = new Set(Object.values(real[spec.key].fields));
    for (const f of table.fields) {
      if (!known.has(f.id)) problems.push(`${spec.name}: campo no previsto «${f.name}» (${f.type})`);
    }
  }

  // Contra schema.ts: cada tabla nueva y cada inverso registrado con su ID real.
  for (const [key, got] of Object.entries(real)) {
    const expected = trySchema(key, schemaSource);
    const isNew = TABLE_SPECS.some((s) => s.key === key);
    if (!expected) {
      problems.push(`lib/airtable/schema.ts no tiene la tabla ${key}`);
      continue;
    }
    if (isNew && expected.id !== got.id) problems.push(`${key}: real ${got.id} ≠ schema.ts ${expected.id}`);
    for (const [fieldKey, id] of Object.entries(got.fields)) {
      if (expected.fields[fieldKey] !== id) problems.push(`${key}.${fieldKey}: real ${id} ≠ schema.ts ${expected.fields[fieldKey] ?? "(falta)"}`);
    }
    if (!isNew && byId.get(expected.id) === undefined) problems.push(`no existe la tabla ${key} (${expected.id})`);
  }
  return { problems, real };
}

function idLines(real, tables) {
  const name = (id) => {
    for (const t of tables) {
      const f = t.fields.find((x) => x.id === id);
      if (f) return `${t.name} › ${f.name} (${f.type})`;
    }
    return "?";
  };
  return Object.entries(real).flatMap(([key, t]) => [
    `  ${key}${t.id ? ` ${t.id}` : ""}`,
    ...Object.entries(t.fields).map(([k, id]) => `    ${k}: "${id}",  // ${name(id)}`),
  ]);
}

/** Parámetros por Concepto → { id, valor }. */
async function readParametros(request, baseId, parametros) {
  const P = parametros.fields;
  const out = new Map();
  let offset;
  do {
    const qs = new URLSearchParams({ returnFieldsByFieldId: "true", pageSize: "100" });
    qs.append("fields[]", P.concepto);
    qs.append("fields[]", P.valor);
    if (offset) qs.set("offset", offset);
    const data = await request("GET", `https://api.airtable.com/v0/${baseId}/${parametros.id}?${qs}`);
    for (const r of data.records ?? []) {
      const concepto = String(r.fields?.[P.concepto] ?? "").trim();
      if (concepto) out.set(concepto, { id: r.id, valor: String(r.fields?.[P.valor] ?? "").trim() });
    }
    offset = data.offset;
  } while (offset);
  return out;
}

function parametroProblems(existentes) {
  const problems = [];
  for (const p of PARAMETROS) {
    const got = existentes.get(p.concepto);
    if (!got) problems.push(`Parámetros no tiene «${p.concepto}»`);
    else if (got.valor !== p.valor) problems.push(`Parámetros › «${p.concepto}» vale «${got.valor}», se esperaba «${p.valor}»`);
  }
  return problems;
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

const idsOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

/** Duplicados (error) y restos (aviso) de los asientos. Solo lee. */
export async function revisarDatos(request, baseId, schemaSource, ahora) {
  const A = schemaTable("asientos", schemaSource);
  const L = schemaTable("lineasAsiento", schemaSource);
  const F = A.fields;
  const asientos = (await readRecords(request, baseId, A.id, [F.estado, F.origen, F.venta, F.compra, F.tesoreria])).map((r) => ({
    id: r.id,
    createdTime: r.createdTime,
    estado: typeof r.fields?.[F.estado] === "string" ? r.fields[F.estado] : null,
    origen: typeof r.fields?.[F.origen] === "string" ? r.fields[F.origen] : null,
    venta: idsOf(r.fields?.[F.venta]),
    compra: idsOf(r.fields?.[F.compra]),
    tesoreria: idsOf(r.fields?.[F.tesoreria]),
  }));
  const num = (v) => (typeof v === "number" ? v : null);
  const LF = L.fields;
  const uno = (v) => idsOf(v)[0] ?? null;
  const lineas = (
    await readRecords(request, baseId, L.id, [LF.asiento, LF.debe, LF.haber, LF.orden, LF.cuenta, LF.monedaOriginal, LF.importeMonedaOriginal, LF.tc, LF.unidadNegocio, LF.proyecto, LF.cliente, LF.proveedor])
  ).map((r) => ({
    id: r.id,
    asiento: idsOf(r.fields?.[LF.asiento]),
    debe: num(r.fields?.[LF.debe]),
    haber: num(r.fields?.[LF.haber]),
    orden: num(r.fields?.[LF.orden]),
    cuenta: uno(r.fields?.[LF.cuenta]),
    monedaOriginal: typeof r.fields?.[LF.monedaOriginal] === "string" ? r.fields[LF.monedaOriginal] : null,
    importeOriginal: num(r.fields?.[LF.importeMonedaOriginal]),
    tc: num(r.fields?.[LF.tc]),
    unidadNegocio: uno(r.fields?.[LF.unidadNegocio]),
    proyecto: uno(r.fields?.[LF.proyecto]),
    cliente: uno(r.fields?.[LF.cliente]),
    proveedor: uno(r.fields?.[LF.proveedor]),
  }));
  // CC-F6-04b-FIX: Ventas de la importación con asiento («Categoría cuenta») sin asiento Vigente.
  const VT = schemaTable("ventas", schemaSource);
  const VF = VT.fields;
  const DATOS = ["fecha", "tipo", "puntoVenta", "numeroDesde", "denominacionReceptor", "moneda", "tipoCambio", "impTotal", "totalIva", "otrosTributos"];
  const registrosVentas = await readRecords(request, baseId, VT.id, [
    VF.claveArca,
    VF.categoriaCuenta,
    VF.cuentaOtrosTributos,
    VF.tipoComprobante,
    VF.proyecto,
    VF.unidadNegocio,
    VF.cliente,
    VF.comprobantesEmitidos,
    ...DATOS.map((k) => VF[k]),
  ]);
  const ventas = registrosVentas.map((r) => ({
    id: r.id,
    clave: typeof r.fields?.[VF.claveArca] === "string" ? r.fields[VF.claveArca] : "",
    conCuenta: idsOf(r.fields?.[VF.categoriaCuenta]).length > 0,
  }));
  const ventasSinAsiento = ventasSinAsientoVigente(ventas, asientos).map((v) => ({ id: v.id, clave: v.clave }));
  // CC-F6-04d: Ventas de una Factura A emitida desde la app (link «Comprobantes emitidos», que solo escribe el
  // registro de Producción) SIN «Categoría cuenta» y sin asiento Vigente (las que tienen cuenta ya están arriba).
  const deFactura = registrosVentas
    .filter((r) => idsOf(r.fields?.[VF.comprobantesEmitidos]).length > 0 && idsOf(r.fields?.[VF.categoriaCuenta]).length === 0)
    .map((r) => ({ id: r.id, clave: typeof r.fields?.[VF.claveArca] === "string" ? r.fields[VF.claveArca] : "", conCuenta: true, facturas: idsOf(r.fields?.[VF.comprobantesEmitidos]) }));
  const facturasSinAsiento = ventasSinAsientoVigente(deFactura, asientos).map((v) => ({ id: v.id, clave: v.clave, facturas: v.facturas }));
  const referencias = referenciasContables(request, baseId, schemaSource);
  const ventasDescuadradas = await ventasQueNoCoinciden(referencias, schemaSource, registrosVentas, asientos, lineas, DATOS);
  // CC-F6-05b: Compras de la importación con asiento («Categoría cuenta») sin asiento Vigente. Las viejas
  // (sin «Categoría cuenta») nunca cuentan. Misma regla que Ventas, con el link «Compra» del asiento.
  const CT = schemaTable("compras", schemaSource);
  const CF = CT.fields;
  const DATOS_COMPRA = ["fecha", "tipo", "puntoVenta", "numeroDesde", "denominacionEmisor", "moneda", "tipoCambio", "impTotal", "totalIva", "otrosTributos"];
  const registrosCompras = await readRecords(request, baseId, CT.id, [
    CF.claveArca,
    CF.categoriaCuenta,
    CF.formaDePago,
    CF.cuentaOtrosTributos,
    CF.tipoComprobante,
    CF.proyecto,
    CF.unidadNegocio,
    CF.proveedor,
    ...DATOS_COMPRA.map((k) => CF[k]),
  ]);
  const compras = registrosCompras.map((r) => ({
    id: r.id,
    clave: typeof r.fields?.[CF.claveArca] === "string" ? r.fields[CF.claveArca] : "",
    conCuenta: idsOf(r.fields?.[CF.categoriaCuenta]).length > 0,
  }));
  const comprasSinAsiento = ventasSinAsientoVigente(
    compras,
    asientos.map((a) => ({ estado: a.estado, venta: a.compra })),
  ).map((c) => ({ id: c.id, clave: c.clave }));
  const comprasDescuadradas = await comprasQueNoCoinciden(referencias, schemaSource, registrosCompras, asientos, lineas, DATOS_COMPRA);
  return { ...detectarInconsistencias(asientos, lineas, ahora), ventasSinAsiento, facturasSinAsiento, ventasDescuadradas, comprasSinAsiento, comprasDescuadradas, asientos: asientos.length, lineas: lineas.length };
}

/**
 * Lo que se necesita para volver a armar un asiento desde su comprobante: signo por Tipo, UN por Proyecto y el
 * Plan de cuentas. Se lee una sola vez (y solo si algún comprobante tiene «Categoría cuenta»).
 */
function referenciasContables(request, baseId, schemaSource) {
  let leidas;
  return () =>
    (leidas ??= (async () => {
      const TC = schemaTable("tiposComprobante", schemaSource);
      const PR = schemaTable("proyectos", schemaSource);
      const PC = schemaTable("planDeCuentas", schemaSource);
      const signos = new Map((await readRecords(request, baseId, TC.id, [TC.fields.signo])).map((r) => [r.id, typeof r.fields?.[TC.fields.signo] === "number" ? r.fields[TC.fields.signo] : 0]));
      const unDeProyecto = new Map((await readRecords(request, baseId, PR.id, [PR.fields.unidadNegocio])).map((r) => [r.id, idsOf(r.fields?.[PR.fields.unidadNegocio])[0] ?? null]));
      const P = PC.fields;
      const cuentas = (await readRecords(request, baseId, PC.id, [P.codigo, P.imputable, P.estado, P.moneda, P.requiereUn, P.requiereProyecto])).map((r) => ({
        id: r.id,
        codigo: typeof r.fields?.[P.codigo] === "string" ? r.fields[P.codigo].trim() : "",
        imputable: r.fields?.[P.imputable] === true,
        estado: r.fields?.[P.estado] === "Activa" ? "Activa" : "Inactiva",
        moneda: typeof r.fields?.[P.moneda] === "string" ? r.fields[P.moneda] : "ARS",
        requiereUN: r.fields?.[P.requiereUn] === true,
        requiereProyecto: r.fields?.[P.requiereProyecto] === true,
      }));
      return { signos, unDeProyecto, cuentas };
    })());
}

/**
 * CC-F6-04c: Ventas con «Categoría cuenta» y UN asiento Vigente cuyas líneas no coinciden con lo que la
 * Venta guardada pide (`diferenciasAsientoVenta`: se vuelven a armar con `armarAsientoVenta`). Así se
 * detecta una edición a medias. Las que tienen 0 o más de un Vigente ya las marcan los otros chequeos.
 * Solo lee (Tipos de comprobante, Proyectos y Plan de cuentas, con el mismo ritmo de pedidos).
 */
async function ventasQueNoCoinciden(referencias, schemaSource, registrosVentas, asientos, lineas, DATOS) {
  const VF = schemaTable("ventas", schemaSource).fields;
  const conCuenta = registrosVentas.filter((r) => idsOf(r.fields?.[VF.categoriaCuenta]).length > 0);
  if (conCuenta.length === 0) return [];
  const { signos, unDeProyecto, cuentas } = await referencias();
  const porAsiento = new Map();
  for (const l of lineas) for (const a of l.asiento) porAsiento.set(a, [...(porAsiento.get(a) ?? []), l]);
  const out = [];
  for (const r of conCuenta) {
    const vigentes = asientos.filter((a) => a.estado === "Vigente" && a.venta.includes(r.id));
    if (vigentes.length !== 1) continue;
    const f = r.fields ?? {};
    const proyecto = idsOf(f[VF.proyecto])[0] ?? null;
    const datos = Object.fromEntries(DATOS.map((k) => [k, typeof f[VF[k]] === "string" || typeof f[VF[k]] === "number" ? f[VF[k]] : null]));
    const venta = {
      id: r.id,
      datos,
      signo: signos.get(idsOf(f[VF.tipoComprobante])[0]) ?? 0,
      cuenta: idsOf(f[VF.categoriaCuenta])[0],
      cuentaOt: idsOf(f[VF.cuentaOtrosTributos])[0] ?? null,
      proyecto,
      unidadNegocio: idsOf(f[VF.unidadNegocio])[0] ?? (proyecto ? (unDeProyecto.get(proyecto) ?? null) : null),
      cliente: idsOf(f[VF.cliente])[0] ?? null,
    };
    const diferencias = diferenciasAsientoVenta(venta, porAsiento.get(vigentes[0].id) ?? [], cuentas);
    if (diferencias.length > 0) out.push({ id: r.id, clave: typeof f[VF.claveArca] === "string" ? f[VF.claveArca] : "", asiento: vigentes[0].id, diferencias });
  }
  return out;
}

/**
 * CC-F6-05c: lo mismo para Compras (`diferenciasAsientoCompra`, `armarAsientoCompra`). Las Compras viejas
 * (sin «Categoría cuenta») se saltean. Solo lee.
 */
async function comprasQueNoCoinciden(referencias, schemaSource, registrosCompras, asientos, lineas, DATOS) {
  const CF = schemaTable("compras", schemaSource).fields;
  const conCuenta = registrosCompras.filter((r) => idsOf(r.fields?.[CF.categoriaCuenta]).length > 0);
  if (conCuenta.length === 0) return [];
  const { signos, unDeProyecto, cuentas } = await referencias();
  const porAsiento = new Map();
  for (const l of lineas) for (const a of l.asiento) porAsiento.set(a, [...(porAsiento.get(a) ?? []), l]);
  const out = [];
  for (const r of conCuenta) {
    const vigentes = asientos.filter((a) => a.estado === "Vigente" && a.compra.includes(r.id));
    if (vigentes.length !== 1) continue;
    const f = r.fields ?? {};
    const proyecto = idsOf(f[CF.proyecto])[0] ?? null;
    const datos = Object.fromEntries(DATOS.map((k) => [k, typeof f[CF[k]] === "string" || typeof f[CF[k]] === "number" ? f[CF[k]] : null]));
    const compra = {
      id: r.id,
      datos,
      signo: signos.get(idsOf(f[CF.tipoComprobante])[0]) ?? 0,
      cuenta: idsOf(f[CF.categoriaCuenta])[0],
      cuentaOt: idsOf(f[CF.cuentaOtrosTributos])[0] ?? null,
      formaDePago: idsOf(f[CF.formaDePago])[0] ?? null,
      proyecto,
      unidadNegocio: idsOf(f[CF.unidadNegocio])[0] ?? (proyecto ? (unDeProyecto.get(proyecto) ?? null) : null),
      proveedor: idsOf(f[CF.proveedor])[0] ?? null,
    };
    const diferencias = diferenciasAsientoCompra(compra, porAsiento.get(vigentes[0].id) ?? [], cuentas);
    if (diferencias.length > 0) out.push({ id: r.id, clave: typeof f[CF.claveArca] === "string" ? f[CF.claveArca] : "", asiento: vigentes[0].id, diferencias });
  }
  return out;
}

/**
 * @param {{ token?: string, baseId?: string, verifyOnly?: boolean, fetch?: typeof fetch,
 *           sleep?: (ms: number) => Promise<void>, log?: (s: string) => void,
 *           error?: (s: string) => void, schemaSource?: string, now?: () => number }} options
 * @returns {Promise<0 | 1>}
 */
export async function setupAsientos({
  token,
  baseId,
  verifyOnly = false,
  fetch: fetchImpl = fetch,
  sleep = sleepDefault,
  log = console.log,
  error = console.error,
  schemaSource,
  now = Date.now,
}) {
  if (!token || !baseId) {
    error("✖ Faltan AIRTABLE_TOKEN o AIRTABLE_BASE_ID en .env.local.");
    return 1;
  }
  const request = makeRequester(fetchImpl, token, sleep);
  const meta = `https://api.airtable.com/v0/meta/bases/${baseId}/tables`;
  const parametros = schemaTable("parametros", schemaSource);
  const P = parametros.fields;
  const changes = [];

  let tables;
  let existentes;
  try {
    tables = (await request("GET", meta)).tables;
    existentes = await readParametros(request, baseId, parametros);
  } catch (err) {
    error(`✖ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (!verifyOnly) {
    try {
      for (const spec of TABLE_SPECS) {
        const byName = new Map(tables.map((t) => [t.name, t]));
        const tableIdOf = (key) => (EXISTING_TARGETS.includes(key) ? schemaTable(key, schemaSource).id : byName.get(TABLE_SPECS.find((s) => s.key === key).name)?.id);
        let table = byName.get(spec.name);
        if (!table) {
          try {
            table = await request("POST", meta, { name: spec.name, description: spec.description, fields: spec.fields.map(withoutKey) });
            changes.push(`tabla «${spec.name}» creada (${table.id})`);
          } catch (err) {
            if (!spec.fallbackPrimary || err.status !== 422) throw err;
            table = await request("POST", meta, { name: spec.name, description: spec.description, fields: [spec.fallbackPrimary, ...spec.fields].map(withoutKey) });
            changes.push(`tabla «${spec.name}» creada (${table.id}) con el primario de texto «${spec.fallbackPrimary.name}»: Airtable rechazó «${spec.fields[0].name}» (número) como primario`);
          }
          tables = [...tables, table];
        }
        const simpleMissing = spec.fields.filter((f) => !table.fields.some((x) => x.name === f.name));
        for (const f of simpleMissing.map(withoutKey)) {
          const created = await request("POST", `${meta}/${table.id}/fields`, f);
          table.fields.push(created);
          changes.push(`campo «${spec.name} › ${f.name}» creado (${created.id})`);
        }
        for (const link of spec.links) {
          if (table.fields.some((x) => x.name === link.name)) continue;
          const target = tableIdOf(link.target);
          if (!target) throw new Error(`no existe la tabla destino de ${spec.name} › ${link.name}`);
          const created = await request("POST", `${meta}/${table.id}/fields`, linkField(link, target));
          table.fields.push(created);
          changes.push(`link «${spec.name} › ${link.name}» creado (${created.id})`);
        }
      }

      const nuevos = PARAMETROS.filter((p) => !existentes.has(p.concepto));
      if (nuevos.length > 0) {
        await request("POST", `https://api.airtable.com/v0/${baseId}/${parametros.id}`, {
          records: nuevos.map((p) => ({ fields: { [P.concepto]: p.concepto, [P.valor]: p.valor, [P.descripcion]: p.descripcion } })),
        });
        for (const p of nuevos) changes.push(`Parámetros › «${p.concepto}» = «${p.valor}» creado`);
      }
      const vacios = PARAMETROS.filter((p) => existentes.get(p.concepto)?.valor === "");
      if (vacios.length > 0) {
        await request("PATCH", `https://api.airtable.com/v0/${baseId}/${parametros.id}`, {
          records: vacios.map((p) => ({ id: existentes.get(p.concepto).id, fields: { [P.valor]: p.valor } })),
        });
        for (const p of vacios) changes.push(`Parámetros › «${p.concepto}» estaba vacío: ahora «${p.valor}»`);
      }
      if (changes.length > 0) {
        tables = (await request("GET", meta)).tables;
        existentes = await readParametros(request, baseId, parametros);
      }
    } catch (err) {
      error(`✖ ${err instanceof Error ? err.message : String(err)}`);
      for (const c of changes) error(`  hecho antes del error: ${c}`);
      error("  Corré el script de nuevo: reusa lo que ya existe.");
      return 1;
    }
  }

  const { problems, real } = verifyBase(tables, schemaSource);
  problems.push(...parametroProblems(existentes));
  for (const c of changes) log(`+ ${c}`);
  if (problems.length > 0) {
    error(`✖ Las tablas contables no coinciden con el spec o con lib/airtable/schema.ts${verifyOnly ? " (modo --verify: no se crea nada)" : ""}:`);
    for (const p of problems) error(`  - ${p}`);
    error("IDs reales:");
    for (const line of idLines(real, tables)) error(line);
    if (changes.length > 0) error(`✖ ${UPDATE_SCHEMA_MESSAGE}`);
    return 1;
  }
  log(`✔ Asientos, Líneas de asiento, Aplicaciones y Cierres mensuales existen y coinciden con lib/airtable/schema.ts (tipos, opciones, links, inversos e IDs).`);
  for (const p of PARAMETROS) log(`✔ Parámetros › «${p.concepto}» = «${p.valor}»`);
  for (const line of idLines(real, tables)) log(line);
  if (!verifyOnly) return 0;

  let datos;
  try {
    datos = await revisarDatos(request, baseId, schemaSource, now());
  } catch (err) {
    error(`✖ No se pudieron leer los asientos: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  for (const id of datos.borradores) log(`⚠ Borrador huérfano (no Vigente, sin vincular, de más de 10 minutos): ${id}`);
  for (const id of datos.lineasSueltas) log(`⚠ Línea de asiento sin asiento: ${id}`);
  for (const id of datos.lineasColgadas) log(`⚠ Línea de asiento que apunta a un asiento que no existe: ${id}`);
  const comprasSinAsiento = datos.comprasSinAsiento ?? [];
  if (hayErrores(datos) || datos.ventasSinAsiento.length > 0 || datos.facturasSinAsiento.length > 0 || datos.ventasDescuadradas.length > 0 || datos.comprasDescuadradas.length > 0 || comprasSinAsiento.length > 0) {
    if (datos.facturasSinAsiento.length > 0) {
      error(`✖ Ventas de una Factura A emitida sin asiento Vigente (falta la cuenta; un Admin la elige en Ventas › editar, o «Completar registro» con la «Cuenta de ingresos por defecto»):`);
      for (const v of datos.facturasSinAsiento) error(`  - ${v.id} · Clave ARCA ${v.clave || "(vacía)"} · factura ${v.facturas.join(", ")}`);
    }
    if (datos.ventasDescuadradas.length > 0) {
      error(`✖ Ventas cuyo asiento Vigente no coincide con la venta (una edición que quedó a medias o un cambio a mano; guardar de nuevo la venta en Comprobantes regenera el asiento):`);
      for (const v of datos.ventasDescuadradas) error(`  - venta ${v.id} · Clave ARCA ${v.clave || "(vacía)"} · asiento ${v.asiento}: ${v.diferencias.join("; ")}`);
    }
    if (datos.comprasDescuadradas.length > 0) {
      error(`✖ Compras cuyo asiento Vigente no coincide con la compra (una edición que quedó a medias o un cambio a mano; guardar de nuevo la compra en Comprobantes regenera el asiento):`);
      for (const c of datos.comprasDescuadradas) error(`  - compra ${c.id} · Clave ARCA ${c.clave || "(vacía)"} · asiento ${c.asiento}: ${c.diferencias.join("; ")}`);
    }
    if (datos.ventasSinAsiento.length > 0) {
      error(`✖ Ventas con «Categoría cuenta» y sin asiento Vigente (una importación que no terminó; reimportar el archivo las muestra «Falta asiento» y las repara):`);
      for (const v of datos.ventasSinAsiento) error(`  - ${v.id} · Clave ARCA ${v.clave || "(vacía)"}`);
    }
    if (comprasSinAsiento.length > 0) {
      error(`✖ Compras con «Categoría cuenta» y sin asiento Vigente (una importación o un borrado que no terminó; reimportar el archivo las muestra «Falta asiento» y las repara, o se guardan en Comprobantes):`);
      for (const c of comprasSinAsiento) error(`  - ${c.id} · Clave ARCA ${c.clave || "(vacía)"}`);
    }
    if (datos.duplicados.length > 0) {
      error(`✖ Orígenes con más de un asiento Vigente (del más viejo al más nuevo; reconciliarOrigen deja el más nuevo sano y, si ninguno es sano, no toca nada):`);
      for (const d of datos.duplicados) error(`  - ${d.tabla} ${d.origen}: ${d.asientos.join(", ")}`);
    }
    if (datos.vigentesSinOrigen.length > 0) error(`✖ Asientos Vigentes de Venta, Compra o Tesorería sin el link a su origen: ${datos.vigentesSinOrigen.join(", ")}`);
    if (datos.vigentesConPocasLineas.length > 0) error(`✖ Asientos Vigentes con menos de 2 líneas: ${datos.vigentesConPocasLineas.join(", ")}`);
    if (datos.vigentesDesbalanceados.length > 0) error(`✖ Asientos Vigentes con Debe ≠ Haber: ${datos.vigentesDesbalanceados.join(", ")}`);
    if (datos.vigentesConImportesInvalidos.length > 0) error(`✖ Asientos Vigentes con una línea sin Debe o Haber numérico (no se toma como 0): ${datos.vigentesConImportesInvalidos.join(", ")}`);
    if (datos.vigentesConLineasInvalidas.length > 0) error(`✖ Asientos Vigentes con una línea inválida (Debe y Haber en 0, los dos positivos, negativos o fuera de rango): ${datos.vigentesConLineasInvalidas.join(", ")}`);
    if (datos.vigentesOrigenDesconocido.length > 0) error(`✖ Asientos Vigentes con Origen vacío o desconocido: ${datos.vigentesOrigenDesconocido.join(", ")}`);
    return 1;
  }
  const avisos = datos.borradores.length + datos.lineasSueltas.length + datos.lineasColgadas.length;
  log(`✔ Datos: ${datos.asientos} asientos y ${datos.lineas} líneas; ningún origen con más de un asiento Vigente, todos los Vigentes con origen, 2 o más líneas y Debe = Haber, ninguna Venta con «Categoría cuenta» o de una Factura A sin asiento Vigente y todas las que lo tienen coinciden con su asiento; ninguna Compra con «Categoría cuenta» sin asiento Vigente y todas las que lo tienen coinciden con su asiento${avisos > 0 ? " (hay avisos arriba)" : ""}.`);
  return 0;
}
