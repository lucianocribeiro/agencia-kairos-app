import { describe, expect, it } from "vitest";

import { canReadField, readableFields, redactFields } from "./access";
import { COMPUTED_FIELDS, CONTABLE_FIELDS, CONTABLE_INVERSE_FIELDS, CONTABLE_LINK_FIELDS, FIELD_TABLE, INVERSE_ONLY_FIELDS, READ_ONLY_FIELDS, REFERENCE_FIELDS, RESTRICTED_FIELDS, TABLES } from "./schema";

const H = TABLES.horas.fields;
const U = TABLES.usuarios.fields;
const P = TABLES.proyectos.fields;

describe("schema", () => {
  it("todos los IDs tienen formato válido", () => {
    for (const table of Object.values(TABLES)) {
      expect(table.id).toMatch(/^tbl[A-Za-z0-9]{14}$/);
      for (const id of Object.values(table.fields)) expect(id).toMatch(/^fld[A-Za-z0-9]{14}$/);
    }
  });

  it("no hay IDs repetidos", () => {
    const tableIds = Object.values(TABLES).map((t) => t.id);
    const fieldIds = Object.values(TABLES).flatMap((t) => Object.values(t.fields));
    expect(new Set(tableIds).size).toBe(tableIds.length);
    expect(new Set(fieldIds).size).toBe(fieldIds.length);
    expect(FIELD_TABLE.size).toBe(fieldIds.length);
  });

  it("incluye las 24 tablas (Leads desde CC-F4-06, Sincronizaciones ARCA desde CC-F5-03, Comprobantes emitidos desde CC-F5-10, Plan de cuentas desde CC-F6-01, las 4 contables desde CC-F6-02a)", () => {
    expect(Object.keys(TABLES)).toHaveLength(24);
    expect(TABLES.asientos.id).toBe("tblGesiLfVCJvcXSj");
    expect(TABLES.lineasAsiento.id).toBe("tblrmgYGuKCuyS7fV");
    expect(TABLES.aplicaciones.id).toBe("tblgOcd3WtBn3XY8Z");
    expect(TABLES.cierresMensuales.id).toBe("tblcKjoRVrqerO5dP");
    expect(TABLES.planDeCuentas.id).toBe("tblUULwrSfkwV1IT6");
    expect(TABLES.comprobantesEmitidos.id).toBe("tbllqb380hkGEuJTc");
    expect(TABLES.leads.id).toBe("tblZfsKxIckVSNRlV");
    expect(TABLES.sincronizacionesArca.id).toBe("tblxWFfPyzwSgggpc");
  });

  it("campos que llena Airtable (autoNumber y createdTime): solo N° de Horas y Tesorería y Creado de Horas", () => {
    expect([...COMPUTED_FIELDS].sort()).toEqual([H.numero, H.creado, TABLES.tesoreria.fields.numero].sort());
  });

  it("links inversos de solo lectura = todas las referencias", () => {
    for (const id of [U.horasReverse, U.horas2Reverse, P.usuarios, TABLES.clientes.fields.proyectos, TABLES.categorias.fields.proveedores]) {
      expect(READ_ONLY_FIELDS.has(id)).toBe(true);
    }
    // Los inversos «Líneas de asiento» de Clientes, Proveedores, Proyectos y UN están en REFERENCE_FIELDS y en CONTABLE_INVERSE_FIELDS (CC-F6-02b).
    expect(READ_ONLY_FIELDS.size).toBe(new Set([...Object.values(REFERENCE_FIELDS).flat(), ...INVERSE_ONLY_FIELDS, ...CONTABLE_INVERSE_FIELDS]).size);
    // los links que sí se escriben no son de solo lectura
    for (const id of [P.cliente, TABLES.usuarios.fields.proyectosAsignados, TABLES.proveedores.fields.categoriaPorDefecto]) {
      expect(READ_ONLY_FIELDS.has(id)).toBe(false);
    }
  });

  it("Clientes › Leads: link inverso de solo lectura que no bloquea el borrado de un cliente; Leads › Cliente sí se escribe", () => {
    expect([...INVERSE_ONLY_FIELDS]).toEqual([TABLES.clientes.fields.leads]);
    expect(READ_ONLY_FIELDS.has(TABLES.clientes.fields.leads)).toBe(true);
    expect((REFERENCE_FIELDS.clientes as readonly string[]).includes(TABLES.clientes.fields.leads)).toBe(false);
    expect(READ_ONLY_FIELDS.has(TABLES.leads.fields.cliente)).toBe(false);
    expect(REFERENCE_FIELDS.leads).toEqual([]);
  });

  it("cada referencia pertenece a su tabla", () => {
    for (const [key, ids] of Object.entries(REFERENCE_FIELDS)) {
      for (const id of ids) expect(FIELD_TABLE.get(id)).toBe(TABLES[key as keyof typeof TABLES].id);
    }
  });

  it("campos restringidos", () => {
    const sync = Object.values(TABLES.sincronizacionesArca.fields);
    const emitidos = Object.values(TABLES.comprobantesEmitidos.fields);
    const contables = [...CONTABLE_FIELDS];
    expect([...RESTRICTED_FIELDS].sort()).toEqual([U.passwordHash, P.valorHora, P.monedaValorHora, P.cliente, H.estadoFacturacion, U.sincronizacionesArca, ...sync, U.comprobantesEmitidos, H.comprobantesEmitidos, ...emitidos, ...contables, TABLES.compras.fields.asignacion, TABLES.tesoreria.fields.tipoContable, TABLES.tesoreria.fields.tcAsignado].sort());
  });

  it("CC-F6-01 / CC-F6-02a / CC-F6-04a: contables = todos los campos de las 5 tablas contables + los inversos que crearon + los links contables de Ventas; nadie las referencia todavía", () => {
    const tablas = [TABLES.planDeCuentas, TABLES.asientos, TABLES.lineasAsiento, TABLES.aplicaciones, TABLES.cierresMensuales];
    expect([...CONTABLE_FIELDS].sort()).toEqual([...new Set([...tablas.flatMap((t) => Object.values(t.fields)), ...CONTABLE_INVERSE_FIELDS, ...CONTABLE_LINK_FIELDS])].sort());
    for (const key of ["planDeCuentas", "asientos", "lineasAsiento", "aplicaciones", "cierresMensuales"] as const) expect(REFERENCE_FIELDS[key]).toEqual([]);
    const contableIds = new Set<string>(tablas.map((t) => t.id));
    for (const id of CONTABLE_FIELDS) {
      if (![...CONTABLE_INVERSE_FIELDS, ...CONTABLE_LINK_FIELDS].includes(id as never)) expect(contableIds.has(FIELD_TABLE.get(id)!)).toBe(true);
    }
  });

  it("CC-F5-10: los inversos de Comprobantes emitidos bloquean borrados (Clientes, Ventas, Horas, Usuarios) y son de solo lectura", () => {
    expect(REFERENCE_FIELDS.clientes).toContain(TABLES.clientes.fields.comprobantesEmitidos);
    expect(REFERENCE_FIELDS.ventas).toEqual([TABLES.ventas.fields.comprobantesEmitidos]);
    expect(REFERENCE_FIELDS.horas).toEqual([H.comprobantesEmitidos]);
    expect(REFERENCE_FIELDS.usuarios).toContain(U.comprobantesEmitidos);
    expect(REFERENCE_FIELDS.comprobantesEmitidos).toEqual([TABLES.comprobantesEmitidos.fields.corregidoPor]);
    for (const id of [TABLES.clientes.fields.comprobantesEmitidos, TABLES.ventas.fields.comprobantesEmitidos, H.comprobantesEmitidos, U.comprobantesEmitidos, TABLES.comprobantesEmitidos.fields.corregidoPor]) expect(READ_ONLY_FIELDS.has(id)).toBe(true);
    // Los links de Comprobantes emitidos sí se escriben (los escribe el servidor).
    for (const id of [TABLES.comprobantesEmitidos.fields.cliente, TABLES.comprobantesEmitidos.fields.horas, TABLES.comprobantesEmitidos.fields.venta]) expect(READ_ONLY_FIELDS.has(id)).toBe(false);
  });
});

describe("access", () => {
  it("passwordHash nunca se devuelve, ni a Admin", () => {
    expect(canReadField(U.passwordHash, "Admin")).toBe(false);
    expect(canReadField(U.passwordHash, "Empleado")).toBe(false);
  });

  it("Empleado no ve valores ni importes; Admin sí", () => {
    expect(canReadField(P.valorHora, "Empleado")).toBe(false);
    expect(canReadField(P.valorHora, "Admin")).toBe(true);
    expect(readableFields([H.fecha, H.tarea, P.valorHora, P.monedaValorHora], "Empleado")).toEqual([H.fecha, H.tarea]);
  });

  it("Proyectos › cliente: Empleado no lo ve; Admin sí", () => {
    expect(canReadField(P.cliente, "Empleado")).toBe(false);
    expect(canReadField(P.cliente, "Admin")).toBe(true);
    expect(readableFields([P.codigo, P.estado, P.cliente], "Empleado")).toEqual([P.codigo, P.estado]);
    expect(redactFields({ [P.codigo]: "QZ - Uno", [P.cliente]: ["recCLIENTE0000000"] }, "Empleado")).toEqual({ [P.codigo]: "QZ - Uno" });
  });

  it("CC-F6-01: Empleado y Cliente no leen ninguna tabla contable (Plan de cuentas); Admin sí", () => {
    const plan = Object.values(TABLES.planDeCuentas.fields);
    for (const id of plan) {
      expect(canReadField(id, "Admin")).toBe(true);
      expect(canReadField(id, "Empleado")).toBe(false);
      expect(canReadField(id, "Cliente")).toBe(false);
    }
    expect(readableFields([H.fecha, ...plan], "Empleado")).toEqual([H.fecha]);
    expect(readableFields([...plan], "Cliente")).toEqual([]);
    expect(readableFields([...plan], "Admin")).toEqual(plan);
    const row = Object.fromEntries(plan.map((id) => [id, "x"]));
    expect(redactFields(row, "Empleado")).toEqual({});
    expect(redactFields(row, "Cliente")).toEqual({});
  });

  it("Empleado no recibe ningún campo restringido (incluye las tablas contables)", () => {
    const all = Object.values(TABLES).flatMap((t) => Object.values(t.fields as Record<string, string>));
    const empleado = readableFields(all, "Empleado");
    expect(empleado.filter((id) => RESTRICTED_FIELDS.has(id) || CONTABLE_FIELDS.has(id))).toEqual([]);
  });

  it("redactFields saca campos no permitidos", () => {
    expect(redactFields({ [H.tarea]: "x", [P.monedaValorHora]: "USD", [U.passwordHash]: "h" }, "Empleado")).toEqual({ [H.tarea]: "x" });
    expect(redactFields({ [P.monedaValorHora]: "USD", [U.passwordHash]: "h" }, "Admin")).toEqual({ [P.monedaValorHora]: "USD" });
  });
});
