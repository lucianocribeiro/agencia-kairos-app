/**
 * Tablas contables de Fase 6 (CC-F6-02a): Asientos, Líneas de asiento, Aplicaciones y Cierres
 * mensuales. Solo estructura: IDs, acceso (solo Admin) y que los links inversos que crearon en
 * tablas existentes no aparezcan en ninguna pantalla, ABM, lista, exportación ni reporte.
 */
import { describe, expect, it } from "vitest";

import { MAESTRO_SLUGS, maestroInputKeys } from "@/lib/abm/maestros";
import { MAESTRO_CONFIGS } from "@/lib/abm/server/maestros-config";
import { canReadField, readableFields, redactFields } from "@/lib/airtable/access";
import {
  COMPUTED_FIELDS,
  CONTABLE_FIELDS,
  CONTABLE_INVERSE_FIELDS,
  CONTABLE_LINK_FIELDS,
  CONTABLE_TABLES,
  FIELD_TABLE,
  READ_ONLY_FIELDS,
  REFERENCE_FIELDS,
  RESTRICTED_FIELDS,
  TABLES,
} from "@/lib/airtable/schema";
import type { Role } from "@/lib/roles";

import { CLASES, ESTADOS_ASIENTO, ESTADOS_CIERRE, MONEDAS, ORIGENES, TABLE_SPECS } from "../scripts/lib/setup-asientos.mjs";
import { read, sourceFiles, stripComments } from "./source-files";

const NUEVAS = ["asientos", "lineasAsiento", "aplicaciones", "cierresMensuales"] as const;
const camposDe = (key: (typeof CONTABLE_TABLES)[number]) => Object.values(TABLES[key].fields) as string[];
const TODOS = [...new Set([...CONTABLE_TABLES.flatMap(camposDe), ...CONTABLE_INVERSE_FIELDS, ...CONTABLE_LINK_FIELDS])];
/** Las tablas existentes que recibieron un inverso → sus claves en schema.ts. */
const INVERSOS_EN_EXISTENTES = {
  planDeCuentas: ["lineasDeAsiento", "ventasCategoria", "ventasOtrosTributos", "comprasCategoria", "comprasFormaDePago", "comprasOtrosTributos", "tesoreriaCuentaContable"],
  ventas: ["asientos", "aplicaciones"],
  compras: ["asientos", "aplicaciones"],
  tesoreria: ["asientos", "aplicaciones"],
  unidadesNegocio: ["lineasDeAsiento"],
  proyectos: ["lineasDeAsiento"],
  clientes: ["lineasDeAsiento"],
  proveedores: ["lineasDeAsiento"],
} as const;

describe("tablas contables · schema.ts", () => {
  it("las 4 tablas con todos los campos del spec de setup:asientos (y nada más que sus inversos)", () => {
    for (const spec of TABLE_SPECS) {
      const t = TABLES[spec.key as (typeof NUEVAS)[number]];
      const own = [...spec.fields, ...spec.links].map((f: { key: string }) => f.key);
      const inversos = TABLE_SPECS.flatMap((s: { links: { target: string; inverse: string }[] }) => s.links.filter((l) => l.target === spec.key).map((l) => l.inverse));
      expect(Object.keys(t.fields).sort()).toEqual([...own, ...inversos].sort());
      expect(t.name).toBe(spec.name);
    }
  });

  it("las opciones de los selects coinciden con el script", () => {
    expect(TABLES.asientos.choices.origen).toEqual(ORIGENES);
    expect(TABLES.asientos.choices.estado).toEqual(ESTADOS_ASIENTO);
    expect(TABLES.asientos.choices.clase).toEqual(CLASES);
    expect(TABLES.lineasAsiento.choices.monedaOriginal).toEqual(MONEDAS);
    expect(TABLES.cierresMensuales.choices.estado).toEqual(ESTADOS_CIERRE);
  });

  it("Aplicaciones: solo Importe aplicado y los 3 links (sin campo de moneda)", () => {
    expect(Object.keys(TABLES.aplicaciones.fields).sort()).toEqual(["compra", "importeAplicado", "movimientoTesoreria", "venta"]);
  });

  it("19 inversos registrados (13 de F6-02a, 2 de F6-04a, 3 de F6-05a y 1 de F6-06a en Plan de cuentas), cada uno en su tabla; de solo lectura; bloquean el borrado solo los de Clientes, Proveedores, Proyectos y UN", () => {
    expect(CONTABLE_INVERSE_FIELDS).toHaveLength(19);
    for (const [table, keys] of Object.entries(INVERSOS_EN_EXISTENTES)) {
      for (const key of keys) {
        const id = (TABLES[table as keyof typeof INVERSOS_EN_EXISTENTES].fields as Record<string, string>)[key];
        expect(CONTABLE_INVERSE_FIELDS).toContain(id);
        expect(FIELD_TABLE.get(id)).toBe(TABLES[table as keyof typeof INVERSOS_EN_EXISTENTES].id);
      }
    }
    expect(CONTABLE_INVERSE_FIELDS).toContain(TABLES.asientos.fields.lineas);
    expect(CONTABLE_INVERSE_FIELDS).toContain(TABLES.asientos.fields.cierresMensuales);
    // CC-F6-02b: bloquean el borrado solo los «Líneas de asiento» de Clientes, Proveedores, Proyectos y UN.
    const referencias = new Set<string>(Object.values(REFERENCE_FIELDS).flat());
    const bloquean = [TABLES.clientes.fields.lineasDeAsiento, TABLES.proveedores.fields.lineasDeAsiento, TABLES.proyectos.fields.lineasDeAsiento, TABLES.unidadesNegocio.fields.lineasDeAsiento];
    for (const id of CONTABLE_INVERSE_FIELDS) {
      expect(READ_ONLY_FIELDS.has(id)).toBe(true);
      expect(referencias.has(id)).toBe((bloquean as string[]).includes(id));
    }
  });

  it("CC-F6-04a / CC-F6-05a / CC-F6-06a: los 2 links contables de Ventas, los 3 de Compras y el de Tesorería (a Plan de cuentas) son contables y escribibles (no de solo lectura ni referencias); sin campo «Asiento» nuevo", () => {
    const deVentas = [TABLES.ventas.fields.categoriaCuenta, TABLES.ventas.fields.cuentaOtrosTributos];
    const deCompras = [TABLES.compras.fields.categoriaCuenta, TABLES.compras.fields.formaDePago, TABLES.compras.fields.cuentaOtrosTributos];
    const deTesoreria = [TABLES.tesoreria.fields.cuentaContable];
    expect(CONTABLE_LINK_FIELDS).toEqual([...deVentas, ...deCompras, ...deTesoreria]);
    const referencias = new Set<string>(Object.values(REFERENCE_FIELDS).flat());
    for (const id of CONTABLE_LINK_FIELDS) {
      expect(FIELD_TABLE.get(id)).toBe((deVentas as string[]).includes(id) ? TABLES.ventas.id : (deCompras as string[]).includes(id) ? TABLES.compras.id : TABLES.tesoreria.id);
      expect(READ_ONLY_FIELDS.has(id)).toBe(false);
      expect(referencias.has(id)).toBe(false);
      expect(CONTABLE_INVERSE_FIELDS).not.toContain(id);
    }
    expect(Object.keys(TABLES.ventas.fields)).not.toContain("asiento");
    expect(Object.keys(TABLES.compras.fields)).not.toContain("asiento");
    // CC-F6-06a (D1): tampoco en Tesorería; la relación es el inverso «Asientos».
    expect(Object.keys(TABLES.tesoreria.fields)).not.toContain("asiento");
    expect(TABLES.tesoreria.choices.tipoContable).toEqual(["Cobranza", "Pago a proveedores", "Otros"]);
    for (const id of [TABLES.tesoreria.fields.tipoContable, TABLES.tesoreria.fields.tcAsignado]) {
      expect(RESTRICTED_FIELDS.has(id)).toBe(true);
      expect(READ_ONLY_FIELDS.has(id)).toBe(false);
    }
    // «Asignación» (CC-F6-05a) no es un link contable: es solo Admin (RESTRICTED_FIELDS) y se escribe.
    expect(RESTRICTED_FIELDS.has(TABLES.compras.fields.asignacion)).toBe(true);
    expect(CONTABLE_FIELDS.has(TABLES.compras.fields.asignacion)).toBe(false);
    expect(READ_ONLY_FIELDS.has(TABLES.compras.fields.asignacion)).toBe(false);
    expect(TABLES.compras.choices.asignacion).toEqual(["Corporativo", "SK", "LR"]);
    // Los inversos en Plan de cuentas no bloquean el borrado de una cuenta (lo hace bloqueoBorradoCuenta).
    expect(REFERENCE_FIELDS.planDeCuentas).toEqual([]);
  });

  it("ningún campo calculado: el número de asiento no se guarda (ni campo createdTime ni autoNumber)", () => {
    for (const key of NUEVAS) for (const id of camposDe(key)) expect(COMPUTED_FIELDS.has(id)).toBe(false);
    expect(Object.keys(TABLES.asientos.fields)).not.toContain("numero");
  });
});

describe("tablas contables · acceso: solo Admin", () => {
  it("Empleado y Cliente no leen ningún campo de las tablas contables ni sus inversos; Admin sí", () => {
    for (const id of TODOS) {
      expect(CONTABLE_FIELDS.has(id)).toBe(true);
      expect(RESTRICTED_FIELDS.has(id)).toBe(true);
      expect(canReadField(id, "Admin")).toBe(true);
      for (const role of ["Empleado", "Cliente"] as Role[]) expect(canReadField(id, role)).toBe(false);
    }
  });

  it("readableFields y redactFields los sacan para Empleado y Cliente", () => {
    const ventas = [TABLES.ventas.fields.claveArca, TABLES.ventas.fields.asientos, TABLES.ventas.fields.aplicaciones, TABLES.ventas.fields.categoriaCuenta, TABLES.ventas.fields.cuentaOtrosTributos];
    expect(readableFields(ventas, "Admin")).toEqual(ventas);
    for (const role of ["Empleado", "Cliente"] as Role[]) {
      expect(readableFields(ventas, role)).toEqual([TABLES.ventas.fields.claveArca]);
      expect(readableFields(camposDe("asientos"), role)).toEqual([]);
      const record = Object.fromEntries(TODOS.map((id) => [id, ["recXXXXXXXXXXXXXX"]]));
      expect(redactFields(record, role)).toEqual({});
    }
  });

  it("nadie escribe los inversos (READ_ONLY_FIELDS, guard del cliente de Airtable) y ninguna ruta de Empleado ni Cliente toca una tabla contable", () => {
    for (const id of CONTABLE_INVERSE_FIELDS) expect(READ_ONLY_FIELDS.has(id)).toBe(true);
    const files = [...sourceFiles("app/api/me"), ...sourceFiles("app/api/cliente"), ...sourceFiles("lib/cliente"), ...sourceFiles("app/(empleado)"), ...sourceFiles("app/(cliente)")];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(stripComments(read(file))).not.toMatch(/contabilidad|planDeCuentas|asientos|lineasAsiento|aplicaciones|cierresMensuales|categoriaCuenta|cuentaOtrosTributos/);
  });
});

describe("tablas contables · los inversos no se exponen", () => {
  it("ningún Maestro los lee, los muestra ni los acepta en un body", () => {
    for (const slug of MAESTRO_SLUGS) {
      const ids = Object.values(MAESTRO_CONFIGS[slug].fieldIds) as string[];
      for (const id of [...CONTABLE_INVERSE_FIELDS, ...CONTABLE_LINK_FIELDS]) expect(ids).not.toContain(id);
      for (const keys of Object.values(INVERSOS_EN_EXISTENTES)) for (const key of keys) {
        if (MAESTRO_CONFIGS[slug].table !== "planDeCuentas" && !Object.keys(INVERSOS_EN_EXISTENTES).includes(MAESTRO_CONFIGS[slug].table)) continue;
        expect(maestroInputKeys(slug)).not.toContain(key);
      }
    }
  });

  it("ningún archivo de la app los nombra ni lee todos los campos de una tabla que los tiene (salvo schema.ts y lib/contabilidad)", () => {
    const permitido = (f: string) => f === "lib/airtable/schema.ts" || f.startsWith("lib/contabilidad/") || /\.test\.tsx?$/.test(f);
    const files = [...sourceFiles("lib"), ...sourceFiles("app"), ...sourceFiles("components")].filter((f) => !permitido(f));
    const inversos = /\.(lineasDeAsiento|aplicaciones|asientos|ventasCategoria|ventasOtrosTributos|categoriaCuenta|cuentaOtrosTributos)\b|fields\.(lineas|cierresMensuales)\b/;
    const tablas = /TABLES\.(asientos|lineasAsiento|aplicaciones|cierresMensuales)\b|TABLES\[["'](asientos|lineasAsiento|aplicaciones|cierresMensuales)["']\]/;
    const todos = /Object\.(values|entries|keys)\(\s*(TABLES|T)\.(ventas|compras|tesoreria|planDeCuentas|unidadesNegocio|proyectos|clientes|proveedores)\.fields\s*\)/;
    const ids = new RegExp([...CONTABLE_INVERSE_FIELDS, ...CONTABLE_LINK_FIELDS].join("|"));
    const hits = files.filter((f) => {
      const code = stripComments(read(f));
      return inversos.test(code) || tablas.test(code) || todos.test(code) || ids.test(code);
    });
    expect(hits).toEqual([]);
  });
});
