/**
 * CC-F6-05b, partes puras: el Control de Compras que bloquea (lib/contabilidad/compras-importacion.ts), las
 * ediciones efectivas y la Asignación → «Imputar a socio». Espejo de test/ventas-tandas-control.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { COMPRAS_CONTABLE_MESSAGES, cuentasCategoriaCompras, cuentasFormaDePago } from "@/lib/contabilidad/compras";
import {
  ASIGNACIONES,
  CONTROL_COMPRA_MESSAGES as M,
  controlCompra,
  cuentasDeFilaCompra,
  edicionesEfectivasCompra,
  PROVEEDOR_A_CREAR,
  socioDeAsignacion,
  type ContextoContableCompras,
  type CuentaOpcionCompra,
} from "@/lib/contabilidad/compras-importacion";
import { evaluar, MENSAJES } from "@/lib/ventas-compras/rules";
import type { CompraReparable, Contexto, Ediciones, FilaBase } from "@/lib/ventas-compras/types";

import { ROOT } from "./source-files";

// El Plan real (codigo|cuenta|tipo|imputable|rubro_er|requiere_un|requiere_proyecto|moneda|regularizadora|estado).
const PLAN: CuentaOpcionCompra[] = readFileSync(join(ROOT, "scripts/data/plan-de-cuentas.csv"), "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => line.split("|"))
  .map(([codigo, nombre, , imputable, , requiereUn, requiereProyecto, moneda, regularizadora, estado]) => ({
    id: `rec${codigo.replaceAll(".", "_")}`,
    codigo,
    nombre,
    imputable: imputable === "S",
    estado: estado.trim() === "Activa" ? ("Activa" as const) : ("Inactiva" as const),
    moneda: moneda as CuentaOpcionCompra["moneda"],
    requiereUN: requiereUn === "S",
    requiereProyecto: requiereProyecto === "S",
    regularizadora: regularizadora === "S",
  }));
const id = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!.id;
const SK = "recSOCIOSK000000A";
const LR = "recSOCIOLR000000A";
const CONTABLE: ContextoContableCompras = {
  plan: PLAN,
  cuentaPorDefecto: id("5.2.1.06"),
  avisoPorDefecto: null,
  formaDePagoPorDefecto: id("2.1.1.01"),
  sociosAsignacion: { SK, LR },
};
const PROVEEDOR = { id: "recPROV0000000000A", nombre: "QA Proveedor", cuit: "30333333338", categoriaPorDefecto: null };
const UN = { id: "recUN00000000000A", nombre: "QA UN" };
const CTX = {
  proyectos: [{ id: "recPROY000000000A", codigo: "QA - Web", activo: true, cliente: null, unidadNegocio: UN }],
  unidades: [UN],
  categorias: [],
  socios: [
    { id: SK, nombre: "SK", sigla: "SK" },
    { id: LR, nombre: "LR", sigla: "LR" },
  ],
  categoriaVentasPorDefecto: { nombre: null, id: null },
  contableCompras: CONTABLE,
} as unknown as Contexto;

function fila(over: Partial<FilaBase> = {}, datos: Record<string, unknown> = {}): FilaBase {
  return {
    fila: 4,
    clave: "11|2|1|30333333338",
    estado: "nueva",
    error: null,
    datos: { fecha: "2026-10-15", tipo: "11 - Factura C", puntoVenta: 2, numeroDesde: 1, nroDocEmisor: "30333333338", moneda: "$", impTotal: 1000, ...datos },
    codigo: 11,
    signo: 1,
    tipoComprobanteId: "recTIPO0000000011",
    importes: { total: 100000, iva: 0, otros: 0, neto: 100000 },
    mesFecha: "2026-10-01",
    clientePorCuit: null,
    proveedor: PROVEEDOR,
    ...over,
  } as FilaBase;
}
const run = (f: FilaBase, propias: Ediciones = {}, contable = CONTABLE) => {
  const ed = edicionesEfectivasCompra(f, propias, contable);
  return controlCompra(f, ed, evaluar("compras", f, ed, CTX), contable);
};
const control = (f: FilaBase, propias: Ediciones = {}, contable = CONTABLE) => {
  const r = run(f, propias, contable);
  return r.ok ? MENSAJES.ok : r.control;
};
const OT = { total: 105000, iva: 0, otros: 5000, neto: 100000 };

describe("controlCompra: lo que bloquea una fila importable de Compras (CC-F6-05b)", () => {
  it("fila completa con los valores por defecto → OK: asiento Gasto / Proveedores, Corporativo sin socio", () => {
    const r = run(fila());
    expect(r).toMatchObject({ ok: true, categoria: id("5.2.1.06"), formaDePago: id("2.1.1.01"), otrosTributos: null, asignacion: "Corporativo", socio: null });
    if (!r.ok) return;
    expect(r.asiento.lineas.map((l) => l.cuenta)).toEqual([id("5.2.1.06"), id("2.1.1.01")]);
    expect(r.asiento.lineas.find((l) => l.cuenta === id("2.1.1.01"))!.proveedor).toBe(PROVEEDOR.id);
  });

  it.each<[string, () => string, string]>([
    ["tipo no reconocido", () => control(fila({ signo: 0 } as Partial<FilaBase>)), MENSAJES.tipoNoReconocido],
    ["proyecto inexistente", () => control(fila(), { proyecto: "recNOEXISTE00000X" }), MENSAJES.proyectoInexistente],
    ["USD sin tipo de cambio", () => control(fila({}, { moneda: "DOL", tipoCambio: null })), COMPRAS_CONTABLE_MESSAGES.usdSinTc],
    ["pesos con TC ≠ 1", () => control(fila({}, { moneda: "$", tipoCambio: 1200 })), COMPRAS_CONTABLE_MESSAGES.pesosConTc("$", 1200)],
    ["TC con más de 4 decimales", () => control(fila({}, { moneda: "DOL", tipoCambio: 1000.12345 })), M.tcDecimales],
    ["Falta cuenta (sin la por defecto)", () => control(fila(), {}, { ...CONTABLE, cuentaPorDefecto: null }), M.faltaCuenta],
    ["cuenta de ingresos", () => control(fila(), { cuenta: id("4.1.1.01") }), M.cuentaNoPermitida],
    ["regularizadora 1.2.1.99", () => control(fila(), { cuenta: id("1.2.1.99") }), M.cuentaNoPermitida],
    ["Otros Tributos ≠ 0 sin cuenta", () => control(fila({ importes: OT })), M.faltaCuentaOt],
    ["Otros Tributos con cuenta no permitida", () => control(fila({ importes: OT }), { cuentaOt: id("2.1.3.81") }), M.cuentaOtNoPermitida],
    ["Falta forma de pago", () => control(fila(), {}, { ...CONTABLE, formaDePagoPorDefecto: null }), M.faltaFormaDePago],
    ["forma de pago que no es Caja/Bancos/Proveedores/Tarjetas", () => control(fila(), { formaDePago: id("2.1.1.02") }), M.formaDePagoNoPermitida],
    ["forma de pago en pesos para una compra en USD", () => control(fila({}, { moneda: "DOL", tipoCambio: 1000 }), { formaDePago: id("1.1.1.01") }), M.formaDePagoMoneda],
    ["requiere Proyecto (5.1.1.01 sin proyecto)", () => control(fila(), { cuenta: id("5.1.1.01"), unidadNegocio: UN.id }), M.requiereProyecto],
    ["Asignación desconocida", () => control(fila(), { asignacion: "Otro" }), M.asignacionInvalida],
    ["Asignación SK sin socio SK", () => control(fila(), { asignacion: "SK" }, { ...CONTABLE, sociosAsignacion: { SK: null, LR } }), M.socioDeAsignacion("SK")],
    ["Proveedores (2.1.1.01) sin proveedor (regla 8)", () => control(fila({ proveedor: null })), M.sinProveedor],
  ])("%s → bloquea", (_n, got, esperado) => {
    expect(got()).toBe(esperado);
  });

  it("requiere UN: con proyecto sin UN y una cuenta que pide solo UN", () => {
    const plan = PLAN.map((c) => (c.codigo === "5.1.1.01" ? { ...c, requiereProyecto: false } : c));
    expect(control(fila(), { cuenta: id("5.1.1.01") }, { ...CONTABLE, plan })).toBe(M.requiereUn);
    expect(control(fila(), { cuenta: id("5.1.1.01"), unidadNegocio: UN.id }, { ...CONTABLE, plan })).toBe(MENSAJES.ok);
  });

  it("USD: Tarjetas (Ambas) o Caja U$S aceptan; solo la línea de la Forma de pago va en USD (diseño A)", () => {
    // 100 USD × TC 1000 = $ 100.000 (en centavos).
    const f = fila({ importes: { total: 10000000, iva: 0, otros: 0, neto: 10000000 } }, { moneda: "DOL", tipoCambio: 1000, impTotal: 100 });
    const r = run(f, { formaDePago: id("1.1.1.02") });
    expect(r.ok ? MENSAJES.ok : r.control).toBe(MENSAJES.ok);
    if (!r.ok) return;
    const pago = r.asiento.lineas.find((l) => l.cuenta === id("1.1.1.02"))!;
    const gasto = r.asiento.lineas.find((l) => l.cuenta === id("5.2.1.06"))!;
    expect(pago.monedaOriginal).toBe("USD");
    expect(gasto.monedaOriginal ?? "ARS").toBe("ARS");
    expect(control(f, { formaDePago: id("2.1.1.03") })).toBe(MENSAJES.ok);
  });

  it("Otros Tributos con cuenta permitida → OK con 3 líneas", () => {
    const r = run(fila({ importes: OT }), { cuentaOt: id("1.1.3.81") });
    expect(r).toMatchObject({ ok: true, otrosTributos: id("1.1.3.81") });
    if (r.ok) expect(r.asiento.lineas).toHaveLength(3);
  });

  it("proveedor nuevo (sin ID) → el Control corre con PROVEEDOR_A_CREAR (el servidor lo reemplaza por el real)", () => {
    const r = run(fila({ proveedor: { nombre: "QA Nuevo", cuit: "27444444458", id: null } as unknown as FilaBase["proveedor"] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.asiento.lineas.find((l) => l.cuenta === id("2.1.1.01"))!.proveedor).toBe(PROVEEDOR_A_CREAR);
  });

  it("Caja $ como Forma de pago no exige proveedor", () => {
    expect(control(fila({ proveedor: null }), { formaDePago: id("1.1.1.01") })).toBe(MENSAJES.ok);
  });

  it("el Control legado (texto de `evaluar`) sigue para mostrar: no decide", () => {
    const f = fila({ proveedor: null });
    expect(evaluar("compras", f, {}, CTX).control).not.toBe(MENSAJES.ok);
  });
});

describe("cuentas ofrecidas (CC-F6-05b)", () => {
  it("1.2.1.99 (regularizadora) nunca se ofrece como Categoría; sí los gastos, bienes de uso y 1.1.4.02", () => {
    const codigos = cuentasCategoriaCompras(PLAN).map((c) => c.codigo);
    expect(codigos).not.toContain("1.2.1.99");
    expect(codigos).toEqual(expect.arrayContaining(["5.2.1.06", "1.2.1.01", "1.1.4.02"]));
    expect(codigos.some((c) => c.startsWith("4."))).toBe(false);
  });

  it("formas de pago: Caja y Bancos, Proveedores y Tarjetas", () => {
    const codigos = cuentasFormaDePago(PLAN).map((c) => c.codigo);
    expect(codigos).toEqual(expect.arrayContaining(["1.1.1.01", "1.1.1.02", "2.1.1.01", "2.1.1.03"]));
    expect(codigos).not.toContain("2.1.1.02");
  });
});

describe("Asignación → «Imputar a socio» (legado)", () => {
  it("Corporativo → ninguno; SK / LR → el socio con esa sigla; sin socio único → error", () => {
    expect(ASIGNACIONES).toEqual(["Corporativo", "SK", "LR"]);
    expect(socioDeAsignacion("Corporativo", CONTABLE)).toEqual({ socio: null });
    expect(socioDeAsignacion("SK", CONTABLE)).toEqual({ socio: SK });
    expect(socioDeAsignacion("LR", CONTABLE)).toEqual({ socio: LR });
    expect(socioDeAsignacion("LR", { sociosAsignacion: { SK, LR: null } })).toEqual({ error: M.socioDeAsignacion("LR") });
    expect(socioDeAsignacion("XX", CONTABLE)).toEqual({ error: M.asignacionInvalida });
  });

  it("las ediciones efectivas de una fila nueva: sin Categoría vieja ni socio elegido; el socio sale de la Asignación", () => {
    expect(edicionesEfectivasCompra(fila(), { categoria: "recCAT", socio: "recOTRO", asignacion: "SK", observaciones: "x" }, CONTABLE)).toEqual({ asignacion: "SK", observaciones: "x", socio: SK });
    expect(edicionesEfectivasCompra(fila(), { asignacion: "Corporativo" }, CONTABLE)).toEqual({ asignacion: "Corporativo" });
  });

  it("OK con Asignación LR → socio LR para «Imputar a socio»", () => {
    expect(run(fila(), { asignacion: "LR" })).toMatchObject({ ok: true, asignacion: "LR", socio: LR });
  });
});

describe("«Falta asiento»: solo lo guardado en la Compra", () => {
  const guardada: CompraReparable = {
    id: "recCOMPRA00000000A",
    cuenta: id("5.2.1.04"),
    cuentaOt: null,
    formaDePago: id("2.1.1.03"),
    proyecto: null,
    unidadNegocio: null,
    proveedor: PROVEEDOR.id,
    asignacion: "SK",
  };

  it("usa las cuentas, la Forma de pago y el Proveedor guardados; ignora lo que mande el usuario", () => {
    const f = fila({ estado: "falta_asiento", compraExistente: guardada });
    expect(cuentasDeFilaCompra(f, { cuenta: id("5.2.1.06"), formaDePago: id("1.1.1.01") }, CONTABLE)).toEqual({ categoria: guardada.cuenta, otrosTributos: null, formaDePago: guardada.formaDePago });
    expect(edicionesEfectivasCompra(f, { proyecto: "recPROY000000000A", asignacion: "LR" }, CONTABLE)).toEqual({});
    const r = run(f, { cuenta: id("5.2.1.06") });
    expect(r).toMatchObject({ ok: true, categoria: guardada.cuenta, formaDePago: guardada.formaDePago, asignacion: "SK" });
  });

  it("cuenta guardada inactiva → bloquea con «La cuenta guardada en la compra ya no es válida…»", () => {
    const plan = PLAN.map((c) => (c.id === guardada.cuenta ? { ...c, estado: "Inactiva" as const } : c));
    const f = fila({ estado: "falta_asiento", compraExistente: guardada });
    expect(control(f, {}, { ...CONTABLE, plan })).toBe(M.cuentaGuardadaInvalida(M.cuentaNoPermitida));
  });

  it("sin Forma de pago guardada → bloquea (la importación no la completa)", () => {
    const f = fila({ estado: "falta_asiento", compraExistente: { ...guardada, formaDePago: null } });
    expect(control(f)).toBe(M.cuentaGuardadaInvalida(M.faltaFormaDePago));
  });
});
