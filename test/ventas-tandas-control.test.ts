/**
 * CC-F6-04b, partes puras: el armado de tandas (lib/ventas-compras/tandas.ts) y el Control de Ventas
 * que bloquea (lib/contabilidad/ventas-importacion.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CONTROL_VENTA_MESSAGES, controlVenta, cuentasDeFila, etiquetaCuenta, type ContextoContableVentas, type CuentaOpcionVenta } from "@/lib/contabilidad/ventas-importacion";
import { VENTAS_CONTABLE_MESSAGES } from "@/lib/contabilidad/ventas";
import { MENSAJES, evaluar } from "@/lib/ventas-compras/rules";
import { confirmarEnTandas, dividirEnTandas, progresoTexto, TANDA_MAX, type RespuestaTanda } from "@/lib/ventas-compras/tandas";
import type { Contexto, Ediciones, FilaBase } from "@/lib/ventas-compras/types";

import { ROOT } from "./source-files";

describe("tandas: dividir", () => {
  it("TANDA_MAX es 20; parte en orden; el tamaño es inyectable; tamaños inválidos lanzan", () => {
    expect(TANDA_MAX).toBe(20);
    const items = Array.from({ length: 87 }, (_, i) => i + 1);
    const t = dividirEnTandas(items);
    expect(t.map((x) => x.length)).toEqual([20, 20, 20, 20, 7]);
    expect(t.flat()).toEqual(items);
    expect(dividirEnTandas([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(dividirEnTandas([], 2)).toEqual([]);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => dividirEnTandas([1], bad)).toThrow();
  });

  it("progreso en es-AR", () => {
    expect(progresoTexto({ desde: 21, hasta: 40, total: 87 })).toBe("Importando 21 a 40 de 87…");
    expect(progresoTexto({ desde: 1, hasta: 1, total: 1 })).toBe("Importando 1 comprobante…");
  });
});

describe("tandas: confirmar en secuencia", () => {
  const okTanda = (importadas: number, yaImportadas = 0, enParalelo = 0): RespuestaTanda => ({ ok: true, data: { importadas, omitidas: { yaImportadas, enParalelo } } });

  it("todas bien: una por vez, en orden, agrega importadas / ya importadas / en paralelo; avisa el progreso y marca la última", async () => {
    const enviadas: number[][] = [];
    let enVuelo = 0;
    const enviar = vi.fn(async (tanda: number[]) => {
      expect(++enVuelo).toBe(1); // nunca dos a la vez
      enviadas.push(tanda);
      await Promise.resolve();
      enVuelo--;
      return okTanda(tanda.length - 1, 1, 0);
    });
    const progresos: unknown[] = [];
    const r = await confirmarEnTandas([1, 2, 3, 4, 5], enviar, { tamano: 2, onProgreso: (p) => progresos.push(p) });
    expect(enviadas).toEqual([[1, 2], [3, 4], [5]]);
    expect(r).toMatchObject({ total: 5, tandasOk: 3, importadas: 2, yaImportadas: 3, enParalelo: 0, fallo: null, pendientes: 0, restantes: [] });
    expect(progresos).toEqual([
      { tanda: 0, tandas: 3, desde: 1, hasta: 2, total: 5, ultima: false },
      { tanda: 1, tandas: 3, desde: 3, hasta: 4, total: 5, ultima: false },
      { tanda: 2, tandas: 3, desde: 5, hasta: 5, total: 5, ultima: true },
    ]);
  });

  it("falla la tanda 2 → corta: no manda la 3; restantes = desde la tanda que falló", async () => {
    const enviar = vi.fn(async (tanda: number[]) => (tanda[0] === 3 ? ({ ok: false, error: "se revirtió" } as const) : okTanda(tanda.length)));
    const r = await confirmarEnTandas([1, 2, 3, 4, 5], enviar, { tamano: 2 });
    expect(enviar).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ tandasOk: 1, importadas: 2, pendientes: 3, restantes: [3, 4, 5], fallo: { tanda: 1, desde: 3, hasta: 4, total: 5, error: "se revirtió" } });
  });

  it("un `enviar` que lanza (red) cuenta como falla de esa tanda; nunca lanza", async () => {
    const r = await confirmarEnTandas(["a", "b"], async () => Promise.reject(new Error("red")), { tamano: 1 });
    expect(r.fallo).toMatchObject({ tanda: 0, error: expect.stringMatching(/conectarnos/) });
    expect(r.restantes).toEqual(["a", "b"]);
  });
});

// ── Control de Ventas ─────────────────────────────────────────────────────────

const PLAN: CuentaOpcionVenta[] = readFileSync(join(ROOT, "scripts/data/plan-de-cuentas.csv"), "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => line.split("|"))
  .map(([codigo, nombre, , imputable, , requiereUn, requiereProyecto, moneda, , estado]) => ({
    id: `rec${codigo.replaceAll(".", "_")}`,
    codigo,
    nombre,
    imputable: imputable === "S",
    estado: estado.trim() === "Activa" ? ("Activa" as const) : ("Inactiva" as const),
    moneda: moneda as CuentaOpcionVenta["moneda"],
    requiereUN: requiereUn === "S",
    regularizadora: false,
    requiereProyecto: requiereProyecto === "S",
  }));
const id = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!.id;
const CONTABLE: ContextoContableVentas = { plan: PLAN, cuentaPorDefecto: id("4.2.1.03"), avisoPorDefecto: null };
const CLIENTE = { id: "recCLI0000000000A", nombre: "QA Cliente" };
const CTX: Contexto = {
  proyectos: [{ id: "recPROY000000000A", codigo: "QA - Web", activo: true, cliente: CLIENTE, unidadNegocio: { id: "recUN00000000000A", nombre: "QA UN" } }],
  unidades: [{ id: "recUN00000000000A", nombre: "QA UN" }],
  categorias: [],
  socios: [],
  categoriaVentasPorDefecto: { nombre: null, id: null },
  contable: CONTABLE,
} as unknown as Contexto;

function fila(over: Partial<FilaBase> = {}, datos: Record<string, unknown> = {}): FilaBase {
  return {
    fila: 4,
    clave: "11|2|1|30111111118",
    datos: { fecha: "2026-10-15", tipo: "11 - Factura C", puntoVenta: 2, numeroDesde: 1, nroDocReceptor: "30111111118", moneda: "$", impTotal: 1000, ...datos },
    codigo: 11,
    signo: 1,
    tipoComprobanteId: "recTIPO0000000011",
    importes: { total: 100000, iva: 0, otros: 0, neto: 100000 },
    mesFecha: "2026-10-01",
    clientePorCuit: CLIENTE,
    proveedor: null,
    ...over,
  } as FilaBase;
}
const control = (f: FilaBase, ed: Ediciones = {}, contable = CONTABLE) => {
  const r = controlVenta(f, ed, evaluar("ventas", f, ed, CTX), contable);
  return r.ok ? MENSAJES.ok : r.control;
};

describe("controlVenta: lo que bloquea una fila nueva de Ventas", () => {
  const M = CONTROL_VENTA_MESSAGES;

  it("fila completa con la cuenta por defecto → OK con el asiento (Deudores / Ingreso) y las cuentas a escribir", () => {
    const f = fila();
    const r = controlVenta(f, {}, evaluar("ventas", f, {}, CTX), CONTABLE);
    expect(r).toMatchObject({ ok: true, categoria: id("4.2.1.03"), otrosTributos: null });
    if (r.ok) expect(r.asiento.lineas).toHaveLength(2);
  });

  it.each<[string, () => string, string]>([
    ["tipo no reconocido", () => control(fila({ signo: 0 } as Partial<FilaBase>)), MENSAJES.tipoNoReconocido],
    ["proyecto inexistente", () => control(fila(), { proyecto: "recNOEXISTE00000X" }), MENSAJES.proyectoInexistente],
    ["moneda extranjera sin tipo de cambio", () => control(fila({}, { moneda: "DOL", tipoCambio: null })), VENTAS_CONTABLE_MESSAGES.usdSinTc],
    ["TC con más de 4 decimales", () => control(fila({}, { moneda: "DOL", tipoCambio: 1000.12345 })), M.tcDecimales],
    ["sin cuenta (sin la por defecto)", () => control(fila(), {}, { ...CONTABLE, cuentaPorDefecto: null }), M.faltaCuenta],
    ["cuenta que no es de ingresos", () => control(fila(), { cuenta: id("5.1.1.01") }), M.cuentaNoPermitida],
    ["Otros Tributos sin cuenta", () => control(fila({ importes: { total: 105000, iva: 0, otros: 5000, neto: 100000 } })), M.faltaCuentaOt],
    ["Otros Tributos con cuenta no permitida", () => control(fila({ importes: { total: 105000, iva: 0, otros: 5000, neto: 100000 } }), { cuentaOt: id("4.2.1.01") }), M.cuentaOtNoPermitida],
    ["cuenta que pide Proyecto", () => control(fila(), { cuenta: id("4.1.1.01") }), M.requiereProyecto],
    ["cuenta que pide UN (con Proyecto sin UN elegida ni propia)", () => control(fila(), { cuenta: id("4.1.1.01"), proyecto: "recPROY000000000B" }), MENSAJES.proyectoInexistente],
    ["Cliente sin identificar", () => control(fila({ clientePorCuit: null })), MENSAJES.sinCliente],
  ])("%s → bloquea", (_n, run, esperado) => {
    expect(run()).toBe(esperado);
  });

  it("4.1.1.01 con Proyecto (trae UN y Cliente) → OK; Otros Tributos con cuenta permitida → OK con 3 líneas", () => {
    expect(control(fila(), { cuenta: id("4.1.1.01"), proyecto: "recPROY000000000A" })).toBe(MENSAJES.ok);
    const f = fila({ importes: { total: 105000, iva: 0, otros: 5000, neto: 100000 } });
    const r = controlVenta(f, { cuentaOt: id("2.1.3.03") }, evaluar("ventas", f, { cuentaOt: id("2.1.3.03") }, CTX), CONTABLE);
    expect(r).toMatchObject({ ok: true, otrosTributos: id("2.1.3.03") });
    if (r.ok) expect(r.asiento.lineas).toHaveLength(3);
  });

  it("USD con TC de 4 decimales → OK", () => {
    // Importes en pesos = original × TC (como los arma la vista previa).
    const pesos = Math.round(1000 * 1000.1234 * 100);
    expect(control(fila({ importes: { total: pesos, iva: 0, otros: 0, neto: pesos } }, { moneda: "DOL", tipoCambio: 1000.1234 }))).toBe(MENSAJES.ok);
  });

  it("cuentasDeFila: la elegida le gana a la por defecto; la de Otros Tributos solo si hay Otros Tributos; etiqueta «código nombre»", () => {
    expect(cuentasDeFila(fila(), {}, CONTABLE)).toEqual({ categoria: id("4.2.1.03"), otrosTributos: null });
    expect(cuentasDeFila(fila(), { cuenta: id("4.1.1.02"), cuentaOt: id("2.1.3.03") }, CONTABLE)).toEqual({ categoria: id("4.1.1.02"), otrosTributos: null });
    expect(cuentasDeFila(fila({ importes: { total: 1, iva: 0, otros: 1, neto: 0 } }), { cuentaOt: id("2.1.3.03") }, CONTABLE).otrosTributos).toBe(id("2.1.3.03"));
    expect(etiquetaCuenta({ codigo: "4.2.1.03", nombre: "Otros ingresos" })).toBe("4.2.1.03 Otros ingresos");
  });
});
