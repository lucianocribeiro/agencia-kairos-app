/**
 * Lógica de `npm run setup:tesoreria-contabilidad` (CC-F6-06a), con fetch, sleep y salida inyectables.
 * Mismo patrón que scripts/lib/setup-compras-contabilidad.mjs.
 *
 * Esquema ADITIVO para la contabilidad de Tesorería. Nunca modifica ni borra campos ni registros:
 * - Tesorería › «Tipo contable»: single select (Cobranza, Pago a proveedores, Otros), sin valor por defecto.
 * - Tesorería › «TC asignado»: number con 4 decimales.
 * - Tesorería › «Cuenta contable»: link a Plan de cuentas (multi-link: la Meta API no crea links de un solo
 *   registro; «uno o ninguno» lo hace cumplir la app). Airtable crea su inverso en Plan de cuentas.
 *   Convive con el link viejo «Cuenta» (→ Cuentas) hasta F6-10.
 * - Tesorería › «Asientos» ya existe (inverso de Asientos › Tesorería) y NO se crea ningún «Asiento».
 * - Aplicaciones («Importe aplicado», «Movimiento de Tesorería», «Venta», «Compra»): solo se comprueban.
 *
 * Modos: como setup:compras-contabilidad (dry-run, --apply, --verify). `--verify` solo hace GET.
 * ✖ (→ 1): un campo que falta, con otro tipo, destino, opciones o decimales, sin inverso o con otro ID que
 * schema.ts; un campo «Asiento» en Tesorería; un movimiento con más de una «Cuenta contable»; una fila de
 * Aplicaciones sin exactamente un movimiento y exactamente una Venta o una Compra, con un link que no es una
 * lista, o con un «Importe aplicado» que no es un número finito, mayor a 0 y en centavos enteros.
 * CC-F6-06b, cruces (solo lectura), con los IDs: un comprobante con más aplicado que su Total en su moneda;
 * un movimiento que mezcla ventas y compras o monedas; una aplicación a una nota de crédito, a una compra de
 * contado, a un comprobante que no existe o cuyo Total no se puede determinar; un comprobante nuevo (con
 * «Categoría cuenta», o Venta de una Factura A) aplicado y sin asiento Vigente.
 *
 * CC-F6-06c1: cada movimiento con «Tipo contable» = Cobranza (lib/contabilidad/verificar-cobranzas.ts): un
 * asiento Vigente igual al que arma `armarAsientoCobranza`, su «Cuenta contable», Cliente y Aplicaciones.
 *
 * Nunca imprime el token. Pedidos espaciados (≤ 4 por segundo; el límite de Airtable es 5).
 */
import { leerFilaGuardada } from "../../lib/contabilidad/aplicaciones.ts";
// CC-F6-06b: los cruces usan el mismo saldo que la app (alias `@/` y sin extensión: scripts/lib/ts-paths.mjs).
import { problemasDeAplicaciones } from "../../lib/contabilidad/verificar-aplicaciones.ts";
import { problemasDeCobranzas } from "../../lib/contabilidad/verificar-cobranzas.ts";
import { schemaTable } from "./schema-ids.mjs";

export const UPDATE_SCHEMA_MESSAGE = "Actualizá schema.ts con estos IDs antes de usar la app.";
export const MIN_INTERVAL_MS = 250;

/** Los campos nuevos de Tesorería, por clave de schema.ts. */
export const TESORERIA_CAMPOS = [
  {
    key: "tipoContable",
    name: "Tipo contable",
    type: "singleSelect",
    choices: ["Cobranza", "Pago a proveedores", "Otros"],
    description: "Tipo contable del movimiento: Cobranza, Pago a proveedores u Otros.",
  },
  { key: "tcAsignado", name: "TC asignado", type: "number", precision: 4, description: "Tipo de cambio asignado a la cobranza o el pago (hasta 4 decimales)." },
  {
    key: "cuentaContable",
    name: "Cuenta contable",
    type: "multipleRecordLinks",
    inverse: "tesoreriaCuentaContable",
    description: "Cuenta del Plan de cuentas del movimiento (Caja y Bancos). Una sola cuenta (regla de la app). Reemplazará a «Cuenta» (F6-10).",
  },
];

/** Aplicaciones: lo que tiene que existir (nunca se crea). `destino` = clave de la tabla linkeada. */
export const APLICACIONES_CAMPOS = [
  { key: "importeAplicado", name: "Importe aplicado", type: "number", precision: 2 },
  { key: "movimientoTesoreria", name: "Movimiento de Tesorería", type: "multipleRecordLinks", destino: "tesoreria" },
  { key: "venta", name: "Venta", type: "multipleRecordLinks", destino: "ventas" },
  { key: "compra", name: "Compra", type: "multipleRecordLinks", destino: "compras" },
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

const nombresDeOpciones = (f) => (f.options?.choices ?? []).map((c) => c.name);

/** Diferencias de un campo existente contra el spec (sin contar el ID ni el inverso). */
function revisarCampo(where, f, spec, destinoId, problems) {
  if (f.type !== spec.type) return void problems.push(`${where} es ${f.type}, se esperaba ${spec.type}`);
  if (spec.choices && nombresDeOpciones(f).join("|") !== spec.choices.join("|")) problems.push(`${where}: opciones «${nombresDeOpciones(f).join(", ")}», se esperaban «${spec.choices.join(", ")}»`);
  if (spec.precision !== undefined && f.options?.precision !== spec.precision) problems.push(`${where}: ${f.options?.precision} decimales, se esperaban ${spec.precision}`);
  if (destinoId && f.options?.linkedTableId !== destinoId) problems.push(`${where} apunta a ${f.options?.linkedTableId}, se esperaba ${destinoId}`);
}

/** Estado de la base frente al spec: qué falta crear, qué está mal (nunca se arregla solo) y los IDs reales. */
export function analizar(tables, ids) {
  const problems = [];
  const faltan = [];
  const real = { tesoreria: {}, planDeCuentas: {}, aplicaciones: {} };
  const tabla = (clave, nombre) => {
    const t = tables.find((x) => x.id === ids[clave]);
    if (!t) problems.push(`no existe la tabla ${nombre} (${ids[clave]})`);
    return t;
  };
  const tesoreria = tabla("tesoreria", "Tesorería");
  const plan = tabla("planDeCuentas", "Plan de cuentas");
  const aplicaciones = tabla("aplicaciones", "Aplicaciones");
  if (tesoreria && plan) {
    for (const spec of TESORERIA_CAMPOS) {
      const iguales = tesoreria.fields.filter((f) => f.name === spec.name);
      if (iguales.length === 0) {
        faltan.push(spec);
        continue;
      }
      const f = iguales[0];
      const where = `Tesorería › ${spec.name}`;
      if (iguales.length > 1) problems.push(`${where}: hay ${iguales.length} campos con ese nombre`);
      revisarCampo(where, f, spec, spec.inverse ? plan.id : undefined, problems);
      if (f.type !== spec.type) continue;
      real.tesoreria[spec.key] = f.id;
      if (!spec.inverse) continue;
      const inverso = f.options?.inverseLinkFieldId ? plan.fields.find((x) => x.id === f.options.inverseLinkFieldId) : undefined;
      if (!inverso) problems.push(`${where}: no tiene campo inverso en Plan de cuentas`);
      else {
        real.planDeCuentas[spec.inverse] = inverso.id;
        if (inverso.type !== "multipleRecordLinks" || inverso.options?.linkedTableId !== tesoreria.id) problems.push(`Plan de cuentas › ${inverso.name}: no es el inverso de ${where}`);
      }
    }
    const asientos = tesoreria.fields.find((f) => f.id === ids.tesoreriaAsientos);
    if (!asientos) problems.push(`Tesorería › «Asientos» (${ids.tesoreriaAsientos}) no existe: corré setup:asientos`);
    else if (asientos.type !== "multipleRecordLinks") problems.push(`Tesorería › «Asientos» es ${asientos.type}, se esperaba multipleRecordLinks`);
    if (tesoreria.fields.some((f) => f.name === "Asiento")) problems.push("Tesorería › «Asiento» no tiene que existir: la relación con Asientos es «Asientos»");
  }
  if (aplicaciones) {
    for (const spec of APLICACIONES_CAMPOS) {
      const f = aplicaciones.fields.find((x) => x.name === spec.name);
      const where = `Aplicaciones › ${spec.name}`;
      if (!f) {
        problems.push(`${where} no existe: corré setup:asientos`);
        continue;
      }
      revisarCampo(where, f, spec, spec.destino ? ids[spec.destino] : undefined, problems);
      real.aplicaciones[spec.key] = f.id;
    }
  }
  return { problems, faltan, real };
}

/** Diferencias entre los IDs reales y schema.ts. */
export function contraSchema(real, schemas) {
  const problems = [];
  const comparar = (tabla, clave, id) => {
    if (id && schemas[tabla].fields[clave] !== id) problems.push(`${tabla}.${clave}: real ${id} ≠ schema.ts ${schemas[tabla].fields[clave] ?? "(falta)"}`);
  };
  for (const s of TESORERIA_CAMPOS) {
    comparar("tesoreria", s.key, real.tesoreria[s.key]);
    if (s.inverse) comparar("planDeCuentas", s.inverse, real.planDeCuentas[s.inverse]);
  }
  for (const s of APLICACIONES_CAMPOS) comparar("aplicaciones", s.key, real.aplicaciones[s.key]);
  return problems;
}

function idLines(real) {
  const conInverso = TESORERIA_CAMPOS.filter((s) => s.inverse);
  return [
    "  tesoreria",
    ...TESORERIA_CAMPOS.map((s) => `    ${s.key}: "${real.tesoreria[s.key] ?? "(falta)"}",  // Tesorería › ${s.name} (${s.type})`),
    "  planDeCuentas",
    ...conInverso.map((s) => `    ${s.inverse}: "${real.planDeCuentas[s.inverse] ?? "(falta)"}",  // Plan de cuentas › inverso de Tesorería › ${s.name}`),
  ];
}

const cuerpoDe = (spec, planId) => ({
  name: spec.name,
  type: spec.type,
  description: spec.description,
  options: spec.choices ? { choices: spec.choices.map((name) => ({ name })) } : spec.precision !== undefined ? { precision: spec.precision } : { linkedTableId: planId },
});

const detalle = (spec) => (spec.choices ? `single select: ${spec.choices.join(", ")}` : spec.precision !== undefined ? `number, ${spec.precision} decimales` : "link a Plan de cuentas");

/**
 * @param {{ token?: string, baseId?: string, mode?: "dry-run" | "apply" | "verify", fetch?: typeof fetch,
 *           sleep?: (ms: number) => Promise<void>, log?: (s: string) => void,
 *           error?: (s: string) => void, schemaSource?: string }} options
 * @returns {Promise<0 | 1>}
 */
export async function setupTesoreriaContabilidad({ token, baseId, mode = "dry-run", fetch: fetchImpl = fetch, sleep = sleepDefault, log = console.log, error = console.error, schemaSource }) {
  if (!token || !baseId) {
    error("✖ Faltan AIRTABLE_TOKEN o AIRTABLE_BASE_ID en .env.local.");
    return 1;
  }
  const request = makeRequester(fetchImpl, token, sleep);
  const meta = `https://api.airtable.com/v0/meta/bases/${baseId}/tables`;
  const schemas = Object.fromEntries(["tesoreria", "planDeCuentas", "aplicaciones", "ventas", "compras", "tiposComprobante", "asientos", "lineasAsiento"].map((k) => [k, schemaTable(k, schemaSource)]));
  const ids = { ...Object.fromEntries(Object.entries(schemas).map(([k, s]) => [k, s.id])), tesoreriaAsientos: schemas.tesoreria.fields.asientos };

  let tables;
  try {
    tables = (await request("GET", meta)).tables;
  } catch (err) {
    error(`✖ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let estado = analizar(tables, ids);
  if (estado.problems.length > 0) {
    error("✖ La base no coincide con lo esperado (no se crea nada):");
    for (const p of estado.problems) error(`  - ${p}`);
    return 1;
  }
  const pendientes = estado.faltan.length;

  if (mode === "dry-run" && pendientes > 0) {
    log("Dry-run (no se escribe nada). Con --apply se crearía:");
    for (const s of estado.faltan) {
      log(`  + Tesorería › «${s.name}» (${detalle(s)})`);
      if (s.inverse) log(`  + Plan de cuentas › inverso de «${s.name}» (lo crea Airtable)`);
    }
    log(`Total: ${pendientes} campo(s) en Tesorería, ${estado.faltan.filter((s) => s.inverse).length} inverso(s) en Plan de cuentas. Ningún registro se escribe; «Asientos» y los campos de Aplicaciones ya existen.`);
    return 0;
  }

  if (mode === "verify" && pendientes > 0) {
    error("✖ Falta crear (corré con --apply):");
    for (const s of estado.faltan) error(`  - Tesorería › «${s.name}» (${detalle(s)})`);
    return 1;
  }

  if (mode === "apply" && pendientes > 0) {
    const changes = [];
    try {
      for (const s of estado.faltan) {
        const created = await request("POST", `${meta}/${ids.tesoreria}/fields`, cuerpoDe(s, ids.planDeCuentas));
        changes.push(`«Tesorería › ${s.name}» creado (${created.id})${s.inverse ? ` y su inverso en Plan de cuentas (${created.options?.inverseLinkFieldId ?? "?"})` : ""}`);
      }
      tables = (await request("GET", meta)).tables;
    } catch (err) {
      error(`✖ ${err instanceof Error ? err.message : String(err)}`);
      for (const c of changes) error(`  hecho antes del error: ${c}`);
      error("  Corré el script de nuevo: reusa lo que ya existe.");
      return 1;
    }
    for (const c of changes) log(`+ ${c}`);
    estado = analizar(tables, ids);
    if (estado.problems.length > 0 || estado.faltan.length > 0) {
      error("✖ Después de crear, la base sigue sin coincidir:");
      for (const p of estado.problems) error(`  - ${p}`);
      return 1;
    }
  }

  const schemaProblems = contraSchema(estado.real, schemas);
  if (schemaProblems.length > 0) {
    error("✖ Los IDs reales no coinciden con lib/airtable/schema.ts:");
    for (const p of schemaProblems) error(`  - ${p}`);
    error("IDs reales:");
    for (const line of idLines(estado.real)) error(line);
    error(`✖ ${UPDATE_SCHEMA_MESSAGE}`);
    return 1;
  }
  if (mode !== "verify" && pendientes === 0) log("Nada para crear: todo existe.");
  log("✔ Tesorería › «Tipo contable», «TC asignado» y «Cuenta contable» (con su inverso) y los 4 campos de Aplicaciones coinciden con lib/airtable/schema.ts; «Asientos» existe.");
  for (const line of idLines(estado.real)) log(line);

  // Datos (solo lectura): «uno o ninguno» en «Cuenta contable» y las filas de Aplicaciones.
  let movimientos;
  let filas;
  const AP = schemas.aplicaciones.fields;
  const cuentaContable = schemas.tesoreria.fields.cuentaContable;
  try {
    const M = schemas.tesoreria.fields;
    movimientos = await readRecords(request, baseId, ids.tesoreria, [cuentaContable, M.tipoContable, M.tcAsignado, M.cliente, M.fecha, M.importe, M.movimiento]);
    filas = await readRecords(request, baseId, ids.aplicaciones, [AP.importeAplicado, AP.movimientoTesoreria, AP.venta, AP.compra]);
  } catch (err) {
    error(`✖ No se pudieron leer los datos: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const cuantos = (r, f) => (r.fields?.[f] ?? []).length;
  const multiples = movimientos.filter((r) => cuantos(r, cuentaContable) > 1).map((r) => r.id);
  const leidas = filas.map((r) => ({
    id: r.id,
    fila: leerFilaGuardada(r.id, { importe: r.fields?.[AP.importeAplicado], movimiento: r.fields?.[AP.movimientoTesoreria], venta: r.fields?.[AP.venta], compra: r.fields?.[AP.compra] }),
  }));
  const malas = leidas.filter((l) => !l.fila).map((l) => l.id);
  if (multiples.length > 0) error(`✖ Movimientos con más de una «Cuenta contable»: ${multiples.join(", ")}`);
  if (malas.length > 0) error(`✖ Filas de Aplicaciones sin exactamente un movimiento, exactamente una Venta o Compra y un importe mayor a 0 en centavos: ${malas.join(", ")}`);
  // Cruces con los comprobantes (solo las filas bien formadas; las otras ya se informaron).
  let cruces;
  let cobranzas = [];
  const sanas = leidas.flatMap((l) => (l.fila ? [l.fila] : []));
  const deCobranza = movimientos.filter((r) => r.fields?.[schemas.tesoreria.fields.tipoContable] === "Cobranza");
  try {
    const comprobantes = await leerComprobantes(request, baseId, schemas);
    cruces = problemasDeAplicaciones(sanas, comprobantes);
    if (deCobranza.length > 0) cobranzas = await revisarCobranzas(request, baseId, schemas, deCobranza, sanas, comprobantes);
  } catch (err) {
    error(`✖ No se pudieron leer los comprobantes: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (cruces.length > 0) {
    error("✖ Cruces de Aplicaciones:");
    for (const p of cruces) error(`  - ${p}`);
  }
  if (cobranzas.length > 0) {
    error("✖ Cobranzas:");
    for (const p of cobranzas) error(`  - ${p}`);
  }
  if (multiples.length > 0 || malas.length > 0 || cruces.length > 0 || cobranzas.length > 0) return 1;
  log(`✔ Datos: ${movimientos.length} movimientos, ninguno con más de una «Cuenta contable»; ${filas.length} aplicaciones, todas bien formadas.`);
  log("✔ Cruces: ningún comprobante aplicado de más, ningún movimiento que mezcle ventas y compras o monedas, ninguna aplicación a una nota de crédito, a una compra de contado o a un comprobante sin su asiento.");
  log(`✔ Cobranzas: ${deCobranza.length}, cada una con un asiento Vigente que coincide con el movimiento y sus Aplicaciones.`);
  return 0;
}

const primero = (v) => (Array.isArray(v) && typeof v[0] === "string" ? v[0] : null);
const hay = (v) => Array.isArray(v) && v.length > 0;

/** Las Ventas y Compras con lo que piden los cruces (todas las tablas, por páginas; solo GET). */
async function leerComprobantes(request, baseId, schemas) {
  const { ventas, compras, tiposComprobante, planDeCuentas, asientos } = schemas;
  const leer = (schema, claves) => readRecords(request, baseId, schema.id, claves.map((k) => schema.fields[k]));
  const comunes = ["impTotal", "moneda", "tipoCambio", "tipoComprobante", "categoriaCuenta"];
  const ventasDeCliente = ventas.fields.cliente;
  const tipos = new Map((await leer(tiposComprobante, ["signo"])).map((r) => [r.id, r.fields?.[tiposComprobante.fields.signo]]));
  const codigos = new Map((await leer(planDeCuentas, ["codigo"])).map((r) => [r.id, String(r.fields?.[planDeCuentas.fields.codigo] ?? "").trim()]));
  const conVigente = new Set();
  const A = asientos.fields;
  for (const a of await leer(asientos, ["estado", "venta", "compra"])) {
    if (a.fields?.[A.estado] !== "Vigente") continue;
    for (const id of [...(a.fields[A.venta] ?? []), ...(a.fields[A.compra] ?? [])]) conVigente.add(id);
  }
  const salida = [];
  for (const [tipo, schema, extra] of [
    ["venta", ventas, "comprobantesEmitidos"],
    ["compra", compras, "formaDePago"],
  ]) {
    const F = schema.fields;
    for (const r of await leer(schema, [...comunes, extra, ...(tipo === "venta" ? ["cliente"] : [])])) {
      const f = r.fields ?? {};
      const conCuenta = hay(f[F.categoriaCuenta]);
      const forma = tipo === "compra" ? primero(f[F.formaDePago]) : null;
      const signo = tipos.get(primero(f[F.tipoComprobante]));
      salida.push({
        tipo,
        id: r.id,
        moneda: f[F.moneda],
        tipoCambio: f[F.tipoCambio],
        impTotal: f[F.impTotal],
        signo: typeof signo === "number" ? signo : 0,
        conCuenta,
        cliente: tipo === "venta" ? primero(f[ventasDeCliente]) : null,
        formaDePago: forma ? { codigo: codigos.get(forma) ?? null } : null,
        requiereAsiento: conCuenta || (tipo === "venta" && hay(f[F.comprobantesEmitidos])),
        vigente: conVigente.has(r.id),
      });
    }
  }
  return salida;
}

/** Las cobranzas (CC-F6-06c1): lee el Plan, los asientos de Tesorería y sus líneas (solo GET, por páginas). */
async function revisarCobranzas(request, baseId, schemas, movimientos, aplicaciones, comprobantes) {
  const { tesoreria, planDeCuentas, asientos, lineasAsiento } = schemas;
  const leer = (schema, claves) => readRecords(request, baseId, schema.id, claves.map((k) => schema.fields[k]));
  const P = planDeCuentas.fields;
  const cuentas = (await leer(planDeCuentas, ["codigo", "moneda"])).map((r) => ({ id: r.id, codigo: String(r.fields?.[P.codigo] ?? "").trim(), moneda: r.fields?.[P.moneda] ?? "" }));
  const M = tesoreria.fields;
  const A = asientos.fields;
  const L = lineasAsiento.fields;
  const lineas = new Map();
  for (const r of await leer(lineasAsiento, ["asiento", "orden", "cuenta", "debe", "haber", "monedaOriginal", "importeMonedaOriginal", "tc", "unidadNegocio", "proyecto", "cliente", "proveedor"])) {
    const f = r.fields ?? {};
    const asiento = primero(f[L.asiento]);
    if (!asiento) continue;
    if (!lineas.has(asiento)) lineas.set(asiento, []);
    lineas.get(asiento).push({
      orden: f[L.orden] ?? null,
      cuenta: primero(f[L.cuenta]),
      debe: f[L.debe] ?? null,
      haber: f[L.haber] ?? null,
      monedaOriginal: f[L.monedaOriginal] ?? null,
      importeOriginal: f[L.importeMonedaOriginal] ?? null,
      tc: f[L.tc] ?? null,
      unidadNegocio: primero(f[L.unidadNegocio]),
      proyecto: primero(f[L.proyecto]),
      cliente: primero(f[L.cliente]),
      proveedor: primero(f[L.proveedor]),
    });
  }
  const propios = new Set(movimientos.map((r) => r.id));
  const deMovimientos = (await leer(asientos, ["estado", "fecha", "origen", "tesoreria"])).flatMap((r) => {
    const movimiento = (r.fields?.[A.tesoreria] ?? []).find((id) => propios.has(id));
    return movimiento ? [{ id: r.id, movimiento, fecha: r.fields[A.fecha], origen: r.fields[A.origen], estado: r.fields[A.estado], lineas: lineas.get(r.id) ?? [] }] : [];
  });
  return problemasDeCobranzas(
    movimientos.map((r) => ({ id: r.id, fecha: r.fields?.[M.fecha], movimiento: r.fields?.[M.movimiento], importe: r.fields?.[M.importe], tcAsignado: r.fields?.[M.tcAsignado], cuentaContable: r.fields?.[M.cuentaContable] ?? [], cliente: r.fields?.[M.cliente] ?? [] })),
    { aplicaciones, ventas: comprobantes.filter((c) => c.tipo === "venta"), asientos: deMovimientos, cuentas },
  );
}
