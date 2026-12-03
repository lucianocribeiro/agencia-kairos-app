/**
 * Ventas · base contable (CC-F6-04a): cuentas permitidas, armarAsientoVenta (decisión A de moneda) y
 * lectura de los Parámetros de cuentas por defecto. Las cuentas salen del CSV real del Plan de cuentas
 * (scripts/data/plan-de-cuentas.csv): rubro 4 y 2.1.3.xx solo ARS, 1.1.2.01 Ambas, 4.1.1.0x con UN y Proyecto.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ASIENTO_MESSAGES, convertirAPesos, validarAsiento, type CuentaContable, type Linea } from "@/lib/contabilidad/asientos";
import { CUENTAS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import { cuentaPorDefecto, cuentaPorDefectoDeParametros, PARAMETROS_CUENTAS, PARAMETROS_CUENTAS_MESSAGES } from "@/lib/contabilidad/parametros-cuentas";
import { rubroDe } from "@/lib/contabilidad/plan-de-cuentas";
import {
  armarAsientoVenta,
  cuentasCategoriaVentas,
  cuentasOtrosTributosVentas,
  monedaDeVenta,
  monedaYTcDeVenta,
  motivoCategoriaVenta,
  VENTAS_CONTABLE_MESSAGES as M,
  type CuentaVenta,
  type VentaParaAsiento,
} from "@/lib/contabilidad/ventas";
import { calcularImportes, tcAplicado } from "@/lib/ventas-compras/rules";

// ── Plan de cuentas real (CSV) ───────────────────────────────────────────────

const idDe = (codigo: string) => `rec${codigo.replaceAll(".", "x")}`.padEnd(17, "0").slice(0, 17);
const PLAN: CuentaVenta[] = readFileSync("scripts/data/plan-de-cuentas.csv", "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => {
    const [codigo, , , imputable, , requiereUn, requiereProyecto, moneda, regularizadora, estado] = line.split("|");
    return {
      id: idDe(codigo),
      codigo,
      imputable: imputable === "S",
      estado: estado === "Activa" ? "Activa" : "Inactiva",
      moneda: moneda as CuentaContable["moneda"],
      requiereUN: requiereUn === "S",
      requiereProyecto: requiereProyecto === "S",
      regularizadora: regularizadora === "S",
    };
  });
const porCodigo = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!;
const HONORARIOS = porCodigo("4.1.1.01");
const OTROS_INGRESOS = porCodigo("4.2.1.03");
const DEUDORES = porCodigo(CUENTAS_SISTEMA.deudoresPorVentas);
const IVA = porCodigo(CUENTAS_SISTEMA.ivaDebitoFiscal);
const PERCEPCION_IIBB = porCodigo(CUENTAS_SISTEMA.otrosTributosVentas[4]);

/** Extras para los rechazos (no están en el plan real). */
const INACTIVA = { ...HONORARIOS, id: "recINACTIVA000001", codigo: "4.1.1.98", estado: "Inactiva" as const };
const SOLO_USD = { ...OTROS_INGRESOS, id: "recSOLOUSD0000001", codigo: "4.2.1.97", moneda: "USD" as const };
const CUENTAS: CuentaVenta[] = [...PLAN, INACTIVA, SOLO_USD];

const UN = "recUN000000000001";
const PROYECTO = { id: "recPROYECTO000001", codigo: "P-1", activo: true, cliente: null, unidadNegocio: UN };
const CLIENTE = { id: "recCLIENTE0000001", nombre: "Cliente SA" };

/** Una venta como la deja la importación: columnas ARCA, signo e importes de calcularImportes. */
function venta(o: {
  total: number;
  iva?: number;
  otros?: number;
  signo?: 1 | -1;
  moneda?: string;
  tc?: number | null;
  categoria?: string | null;
  otrosTributos?: string | null;
  conProyecto?: boolean;
  cliente?: boolean;
}): VentaParaAsiento {
  const signo = o.signo ?? 1;
  const tc = o.tc ?? null;
  return {
    fila: {
      datos: { fecha: "2026-11-15", tipo: signo === 1 ? "1 - Factura A" : "3 - Nota de Crédito A", puntoVenta: 2, numeroDesde: 123, denominacionReceptor: "Cliente SA", moneda: o.moneda ?? "$", tipoCambio: tc, impTotal: o.total, totalIva: o.iva ?? 0, otrosTributos: o.otros ?? 0 },
      signo,
      importes: calcularImportes(o.total, o.iva ?? 0, o.otros ?? 0, tcAplicado(tc), signo),
    },
    ev: { unidadNegocio: o.conProyecto === false ? null : UN, proyecto: o.conProyecto === false ? null : PROYECTO, cliente: o.cliente === false ? null : CLIENTE },
    categoria: o.categoria === undefined ? HONORARIOS.id : o.categoria,
    otrosTributos: o.otrosTributos ?? null,
  };
}

function ok(v: VentaParaAsiento): Linea[] {
  const r = armarAsientoVenta(v, CUENTAS);
  if (!r.ok) throw new Error(r.error);
  // Siempre pasa el motor con origen Venta y balancea en centavos.
  expect(validarAsiento(r.asiento.lineas, { origen: "Venta" }, CUENTAS)).toEqual({ ok: true });
  expect(r.asiento.lineas.reduce((s, l) => s + l.debe, 0)).toBe(r.asiento.lineas.reduce((s, l) => s + l.haber, 0));
  return r.asiento.lineas;
}
const resumen = (lineas: Linea[]) => lineas.map((l) => [CUENTAS.find((c) => c.id === l.cuenta)!.codigo, l.debe, l.haber, l.monedaOriginal, l.importeOriginal, l.tc]);

// ── Cuentas permitidas ───────────────────────────────────────────────────────

describe("cuentas que puede usar una venta", () => {
  it("Categoría: solo imputables, activas, del rubro 4 y que aceptan ARS (del plan real: las 6 del rubro 4)", () => {
    expect(cuentasCategoriaVentas(CUENTAS).map((c) => c.codigo)).toEqual(["4.1.1.01", "4.1.1.02", "4.1.1.03", "4.2.1.01", "4.2.1.02", "4.2.1.03"]);
    expect(motivoCategoriaVenta(porCodigo("5.1.1.01") ?? { ...HONORARIOS, codigo: "5.1.1.01" })).toBe(M.categoriaRubro("5.1.1.01"));
    expect(motivoCategoriaVenta(porCodigo("4.1"))).toBe(M.categoriaNoImputable("4.1"));
    expect(motivoCategoriaVenta(INACTIVA)).toBe(M.categoriaInactiva("4.1.1.98"));
    expect(motivoCategoriaVenta(SOLO_USD)).toBe(M.categoriaSoloUsd("4.2.1.97"));
  });

  it("CC-F6-06a · Regularizadora: marcada o sin la marca leída (undefined, null) nunca sirve; solo exactamente false", () => {
    const marcada: CuentaVenta = { ...OTROS_INGRESOS, regularizadora: true };
    expect(motivoCategoriaVenta(marcada)).toBe(M.categoriaRegularizadora("4.2.1.03"));
    for (const regularizadora of [undefined, null, "false", 0]) {
      const sinMarca = { ...OTROS_INGRESOS, regularizadora } as unknown as CuentaVenta;
      expect(motivoCategoriaVenta(sinMarca)).toBe(M.categoriaSinMarcaRegularizadora("4.2.1.03"));
    }
    expect(motivoCategoriaVenta({ ...OTROS_INGRESOS, regularizadora: false })).toBeNull();
    expect(cuentasCategoriaVentas([marcada, HONORARIOS]).map((c) => c.codigo)).toEqual(["4.1.1.01"]);
    const r = armarAsientoVenta(venta({ total: 1000, categoria: marcada.id }), [marcada, DEUDORES, IVA]);
    expect(r).toEqual({ ok: false, error: M.categoriaRegularizadora("4.2.1.03") });
  });

  it("Otros Tributos: exactamente los 7 de CUENTAS_SISTEMA.otrosTributosVentas", () => {
    expect(cuentasOtrosTributosVentas(CUENTAS).map((c) => c.codigo)).toEqual([...CUENTAS_SISTEMA.otrosTributosVentas]);
  });

  it("moneda de la venta: pesos → ARS; DOL/USD → USD; otra → null", () => {
    for (const m of ["$", "PES", "", null]) expect(monedaDeVenta(m)).toBe("ARS");
    for (const m of ["DOL", "usd", "U$S"]) expect(monedaDeVenta(m)).toBe("USD");
    expect(monedaDeVenta("EUR")).toBeNull();
  });
});

// ── armarAsientoVenta ────────────────────────────────────────────────────────

describe("armarAsientoVenta · pesos", () => {
  it("Factura con IVA: Deudores (Cliente) = Total; Categoría (UN y Proyecto) = Neto; IVA Débito = IVA; datos de origen", () => {
    const r = armarAsientoVenta(venta({ total: 1210, iva: 210 }), CUENTAS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.asiento).toMatchObject({ origen: { origen: "Venta" }, fecha: "2026-11-15", clase: "Normal", concepto: "Venta · Factura A 00002-00000123 · Cliente SA" });
    expect(resumen(r.asiento.lineas)).toEqual([
      [DEUDORES.codigo, 121000, 0, "ARS", 121000, 1],
      [HONORARIOS.codigo, 0, 100000, "ARS", 100000, 1],
      [IVA.codigo, 0, 21000, "ARS", 21000, 1],
    ]);
    const [d, c, i] = r.asiento.lineas;
    expect([d.cliente, d.unidadNegocio, d.proyecto]).toEqual([CLIENTE.id, null, null]);
    expect([c.cliente, c.unidadNegocio, c.proyecto]).toEqual([null, UN, PROYECTO.id]);
    expect([i.cliente, i.unidadNegocio, i.proyecto]).toEqual([null, null, null]);
    expect(r.asiento.lineas.map((l) => l.orden)).toEqual([1, 2, 3]);
  });

  it("sin IVA (IVA 0, exento o no gravado): la línea de IVA no va → 2 líneas", () => {
    expect(resumen(ok(venta({ total: 500 })))).toEqual([
      [DEUDORES.codigo, 50000, 0, "ARS", 50000, 1],
      [HONORARIOS.codigo, 0, 50000, "ARS", 50000, 1],
    ]);
  });

  it("con Otros Tributos: línea en la cuenta elegida; Neto = Total − IVA − OT", () => {
    expect(resumen(ok(venta({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IIBB.id })))).toEqual([
      [DEUDORES.codigo, 124000, 0, "ARS", 124000, 1],
      [HONORARIOS.codigo, 0, 100000, "ARS", 100000, 1],
      [IVA.codigo, 0, 21000, "ARS", 21000, 1],
      [PERCEPCION_IIBB.codigo, 0, 3000, "ARS", 3000, 1],
    ]);
  });

  it("Otros Tributos en 0: aunque venga una cuenta, no hay línea", () => {
    expect(ok(venta({ total: 1210, iva: 210, otrosTributos: PERCEPCION_IIBB.id }))).toHaveLength(3);
  });

  it("nota de crédito (Signo −1): las mismas líneas con Debe y Haber invertidos", () => {
    const fac = ok(venta({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IIBB.id }));
    const nc = ok(venta({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IIBB.id, signo: -1 }));
    expect(nc.map((l) => [l.cuenta, l.debe, l.haber])).toEqual(fac.map((l) => [l.cuenta, l.haber, l.debe]));
    expect(nc[0].cliente).toBe(CLIENTE.id);
  });

  it("redondeo: Neto = Total − IVA − OT en centavos (nunca recalculado)", () => {
    const v = venta({ total: 100.01, iva: 17.36, otros: 0.01, otrosTributos: PERCEPCION_IIBB.id });
    const l = ok(v);
    expect(l[1].haber).toBe(10001 - 1736 - 1);
    expect(l[1].haber).toBe(v.fila.importes.neto);
  });
});

describe("armarAsientoVenta · USD (decisión A: solo Deudores en USD)", () => {
  it("Deudores en USD (Imp. Total y TC del comprobante); Categoría, IVA y OT en ARS con TC 1", () => {
    const lineas = ok(venta({ total: 121.06, iva: 21.01, moneda: "DOL", tc: 1050.25, otros: 0 }));
    expect(resumen(lineas)).toEqual([
      [DEUDORES.codigo, 12714327, 0, "USD", 12106, 1050.25],
      [HONORARIOS.codigo, 0, 10507752, "ARS", 10507752, 1],
      [IVA.codigo, 0, 2206575, "ARS", 2206575, 1],
    ]);
    // El caso de v1 que fallaba: ROUND(neto USD × TC) daba 1 centavo menos; ahora el Neto va en ARS.
    expect(convertirAPesos(10005, 1050.25)).toBe(10507751);
  });

  it("nota de crédito en USD: invertida, Deudores sigue en USD", () => {
    const l = ok(venta({ total: 121.06, iva: 21.01, moneda: "DOL", tc: 1050.25, signo: -1 }));
    expect(l[0]).toMatchObject({ debe: 0, haber: 12714327, monedaOriginal: "USD", importeOriginal: 12106, tc: 1050.25 });
  });

  it("grilla de redondeo de v1 (Neto USD 100,00 a 103,99, IVA 21 %, 4 TC): todos pasan validarAsiento y balancean", () => {
    let casos = 0;
    for (const tc of [1050.25, 1234.5678, 987.1234, 1000.5]) {
      for (let neto = 10000; neto < 10400; neto++) {
        const iva = Math.round(neto * 0.21);
        const r = armarAsientoVenta(venta({ total: (neto + iva) / 100, iva: iva / 100, moneda: "DOL", tc }), CUENTAS);
        expect(r.ok, `neto ${neto} TC ${tc}`).toBe(true);
        if (!r.ok) continue;
        const l = r.asiento.lineas;
        expect(l.reduce((s, x) => s + x.debe - x.haber, 0)).toBe(0);
        expect(validarAsiento(l, { origen: "Venta" }, CUENTAS).ok).toBe(true);
        casos++;
      }
    }
    expect(casos).toBe(1600);
  });

  it("TC con más de 4 decimales: lo rechaza la regla 7 (no se redondea a escondidas)", () => {
    const r = armarAsientoVenta(venta({ total: 121, iva: 21, moneda: "DOL", tc: 1050.123456 }), CUENTAS);
    expect(r).toMatchObject({ ok: false, regla: 7, error: ASIENTO_MESSAGES.tcInvalido(1) });
  });
});

describe("armarAsientoVenta · rechazos", () => {
  it.each([
    ["Categoría de otro rubro", { categoria: porCodigo("5.1.1.01")?.id ?? IVA.id }, (c: string) => c.includes("no es de ingresos")],
    ["Categoría inactiva", { categoria: INACTIVA.id }, (c: string) => c === M.categoriaInactiva("4.1.1.98")],
    ["Categoría no imputable", { categoria: porCodigo("4.1").id }, (c: string) => c === M.categoriaNoImputable("4.1")],
    ["Categoría solo USD", { categoria: SOLO_USD.id }, (c: string) => c === M.categoriaSoloUsd("4.2.1.97")],
    ["sin Categoría", { categoria: null }, (c: string) => c === M.sinCategoria],
    ["Categoría inexistente", { categoria: "recNOEXISTE000001" }, (c: string) => c === M.cuentaNoExiste],
  ])("%s", (_, extra, check) => {
    const r = armarAsientoVenta(venta({ total: 1210, iva: 210, ...extra }), CUENTAS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(check(r.error)).toBe(true);
  });

  it("Otros Tributos ≠ 0 sin cuenta: error claro (nunca inventa una cuenta)", () => {
    expect(armarAsientoVenta(venta({ total: 1240, iva: 210, otros: 30 }), CUENTAS)).toEqual({ ok: false, error: M.faltaCuentaOtrosTributos });
  });

  it("Otros Tributos en una cuenta que no es de la lista de Ventas", () => {
    const r = armarAsientoVenta(venta({ total: 1240, iva: 210, otros: 30, otrosTributos: IVA.id }), CUENTAS);
    expect(r).toEqual({ ok: false, error: M.otrosTributosNoPermitida(IVA.codigo) });
  });

  it("4.1.1.01 sin UN ni Proyecto: lo rechaza validarAsiento (regla 6) en la línea de la Categoría", () => {
    const r = armarAsientoVenta(venta({ total: 1210, iva: 210, conProyecto: false }), CUENTAS);
    expect(r).toEqual({ ok: false, regla: 6, linea: 2, error: ASIENTO_MESSAGES.requiereUN(2, "4.1.1.01") });
    // Una categoría sin esas exigencias sí pasa sin UN ni Proyecto.
    expect(ok(venta({ total: 1210, iva: 210, conProyecto: false, categoria: OTROS_INGRESOS.id }))).toHaveLength(3);
  });

  it("sin Cliente: lo rechaza validarAsiento (regla 8)", () => {
    expect(armarAsientoVenta(venta({ total: 1210, iva: 210, cliente: false }), CUENTAS)).toMatchObject({ ok: false, regla: 8 });
  });

  it("regla 5: nunca hay rubro 6 en una venta (la Categoría lo rechaza antes; ninguna cuenta del asiento es del rubro 6)", () => {
    const rubro6 = PLAN.find((c) => rubroDe(c.codigo) === 6 && c.imputable)!;
    expect(armarAsientoVenta(venta({ total: 1210, iva: 210, categoria: rubro6.id }), CUENTAS)).toEqual({ ok: false, error: M.categoriaRubro(rubro6.codigo) });
    const l = ok(venta({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IIBB.id }));
    expect(l.every((x) => rubroDe(CUENTAS.find((c) => c.id === x.cuenta)!.codigo) !== 6)).toBe(true);
  });

  it("tipo no reconocido, sin fecha, moneda no soportada, Total 0 e importes incoherentes", () => {
    const base = venta({ total: 1210, iva: 210 });
    expect(armarAsientoVenta({ ...base, fila: { ...base.fila, signo: 0 } }, CUENTAS)).toEqual({ ok: false, error: M.tipoNoReconocido });
    expect(armarAsientoVenta({ ...base, fila: { ...base.fila, datos: { ...base.fila.datos, fecha: null } } }, CUENTAS)).toEqual({ ok: false, error: M.sinFecha });
    expect(armarAsientoVenta(venta({ total: 100, moneda: "EUR", tc: 1100 }), CUENTAS)).toEqual({ ok: false, error: M.monedaNoSoportada("EUR") });
    expect(armarAsientoVenta(venta({ total: 0 }), CUENTAS)).toEqual({ ok: false, error: M.importeCero });
    expect(armarAsientoVenta(venta({ total: 100, iva: 150 }), CUENTAS)).toEqual({ ok: false, error: M.importesInconsistentes });
  });

  it("falta una cuenta del sistema o está repetida: error, no se arma", () => {
    const sinIva = CUENTAS.filter((c) => c.codigo !== CUENTAS_SISTEMA.ivaDebitoFiscal);
    expect(armarAsientoVenta(venta({ total: 1210, iva: 210 }), sinIva)).toEqual({ ok: false, error: M.cuentaSistemaFalta(CUENTAS_SISTEMA.ivaDebitoFiscal) });
    const dup = [...CUENTAS, { ...DEUDORES, id: "recDEUDORESDUP001" }];
    expect(armarAsientoVenta(venta({ total: 1210, iva: 210 }), dup)).toEqual({ ok: false, error: M.cuentaSistemaRepetida(CUENTAS_SISTEMA.deudoresPorVentas) });
  });
});

// ── Moneda y TC coherentes (CC-F6-04a-FIX · F6-04a-01) ──────────────────────

describe("armarAsientoVenta · Moneda y Tipo de cambio coherentes", () => {
  /** La venta del hallazgo: Moneda vacía, Imp. Total 100, TC 1000 (calcularImportes ya dio $ 100.000). */
  it("el escenario del hallazgo: Moneda vacía, TC 1000, Total 100 → error, ninguna línea", () => {
    const v = venta({ total: 100, moneda: "", tc: 1000 });
    expect(v.fila.importes.total).toBe(10_000_000);
    const r = armarAsientoVenta(v, CUENTAS);
    expect(r).toEqual({ ok: false, error: M.sinMonedaConTc(1000) });
    expect(r).not.toHaveProperty("asiento");
    expect(M.sinMonedaConTc(1000)).toBe("La venta no tiene Moneda y tiene un Tipo de cambio distinto de 1 (1000): no se puede registrar el asiento. Revisá la moneda del comprobante.");
  });

  it("Moneda vacía (o null) con TC 1 o sin TC → asiento en ARS como siempre", () => {
    for (const moneda of ["", "  "]) for (const tc of [1, null]) {
      expect(resumen(ok(venta({ total: 1210, iva: 210, moneda, tc })))).toEqual([
        [DEUDORES.codigo, 121000, 0, "ARS", 121000, 1],
        [HONORARIOS.codigo, 0, 100000, "ARS", 100000, 1],
        [IVA.codigo, 0, 21000, "ARS", 21000, 1],
      ]);
    }
    const sinMoneda = venta({ total: 100 });
    expect(ok({ ...sinMoneda, fila: { ...sinMoneda.fila, datos: { ...sinMoneda.fila.datos, moneda: null } } })).toHaveLength(2);
  });

  it("«$» o «PES» con TC 1000 → error (no se ignora el TC); con TC 1 o sin TC → OK", () => {
    for (const moneda of ["$", "PES", " pes "]) {
      expect(armarAsientoVenta(venta({ total: 100, moneda, tc: 1000 }), CUENTAS)).toEqual({ ok: false, error: M.pesosConTc(moneda.trim(), 1000) });
      expect(armarAsientoVenta(venta({ total: 100, moneda, tc: 0.5 }), CUENTAS)).toEqual({ ok: false, error: M.pesosConTc(moneda.trim(), 0.5) });
      expect(ok(venta({ total: 100, moneda, tc: 1 }))[0]).toMatchObject({ debe: 10000, monedaOriginal: "ARS", tc: 1 });
      expect(ok(venta({ total: 100, moneda, tc: null }))[0]).toMatchObject({ debe: 10000, monedaOriginal: "ARS", tc: 1 });
    }
  });

  it("USD sin TC, con TC null, 0 o negativo → error (nunca se toma TC 1); con TC válido → Deudores USD y el resto ARS", () => {
    const sinTc = venta({ total: 121, iva: 21, moneda: "DOL" });
    const { tipoCambio: _omitido, ...datosSinTc } = sinTc.fila.datos;
    expect(armarAsientoVenta({ ...sinTc, fila: { ...sinTc.fila, datos: datosSinTc } }, CUENTAS)).toEqual({ ok: false, error: M.usdSinTc });
    for (const tc of [null, 0, -1050]) expect(armarAsientoVenta(venta({ total: 121, iva: 21, moneda: "DOL", tc }), CUENTAS)).toEqual({ ok: false, error: M.usdSinTc });
    expect(resumen(ok(venta({ total: 121, iva: 21, moneda: "DOL", tc: 1000 })))).toEqual([
      [DEUDORES.codigo, 12100000, 0, "USD", 12100, 1000],
      [HONORARIOS.codigo, 0, 10000000, "ARS", 10000000, 1],
      [IVA.codigo, 0, 2100000, "ARS", 2100000, 1],
    ]);
  });

  it("cada grafía aceptada (mayúsculas y espacios) y una moneda desconocida", () => {
    for (const m of ["DOL", "dol", " USD ", "usd", "U$S", "u$s", "US$", " us$ "]) {
      expect(monedaDeVenta(m)).toBe("USD");
      expect(monedaYTcDeVenta(m, 1000)).toEqual({ moneda: "USD", tc: 1000 });
    }
    for (const m of ["$", "PES", "pes", " Pes ", "", null, undefined]) {
      expect(monedaDeVenta(m)).toBe("ARS");
      expect(monedaYTcDeVenta(m, 1)).toEqual({ moneda: "ARS", tc: 1 });
    }
    for (const m of ["EUR", "U$D", "DOLAR", "060"]) {
      expect(monedaDeVenta(m)).toBeNull();
      expect(monedaYTcDeVenta(m, 1000)).toEqual({ error: M.monedaNoSoportada(m) });
    }
    expect(armarAsientoVenta(venta({ total: 100, moneda: "EUR", tc: 1100 }), CUENTAS)).toEqual({ ok: false, error: M.monedaNoSoportada("EUR") });
    // Un TC que no es un número finito cuenta como ausente.
    expect(monedaYTcDeVenta("", Number.NaN)).toEqual({ moneda: "ARS", tc: 1 });
    expect(monedaYTcDeVenta("DOL", Number.POSITIVE_INFINITY)).toEqual({ error: M.usdSinTc });
  });
});

describe("armarAsientoVenta · casos que faltaban (auditoría CX-F6-04a v1)", () => {
  it("Otros Tributos = Total (Neto 0): la línea de Categoría no va; quedan Deudores y Otros Tributos (2 líneas). La Categoría igual se exige", () => {
    const l = ok(venta({ total: 30, otros: 30, otrosTributos: PERCEPCION_IIBB.id }));
    expect(resumen(l)).toEqual([
      [DEUDORES.codigo, 3000, 0, "ARS", 3000, 1],
      [PERCEPCION_IIBB.codigo, 0, 3000, "ARS", 3000, 1],
    ]);
    expect(l.map((x) => x.orden)).toEqual([1, 2]);
    expect(armarAsientoVenta(venta({ total: 30, otros: 30, otrosTributos: PERCEPCION_IIBB.id, categoria: null }), CUENTAS)).toEqual({ ok: false, error: M.sinCategoria });
  });

  it("Nota de Débito (Signo 1): mismo lado que una factura", () => {
    const fac = venta({ total: 1210, iva: 210 });
    const nd: VentaParaAsiento = { ...fac, fila: { ...fac.fila, datos: { ...fac.fila.datos, tipo: "2 - Nota de Débito A" } } };
    const r = armarAsientoVenta(nd, CUENTAS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.asiento.concepto).toBe("Venta · Nota de Débito A 00002-00000123 · Cliente SA");
    expect(r.asiento.lineas.map((x) => [x.debe, x.haber])).toEqual(ok(fac).map((x) => [x.debe, x.haber]));
  });

  it("importe muy grande ($ 9.000.000.000,00 con IVA 21 %): centavos enteros, sin deriva, balancea", () => {
    const l = ok(venta({ total: 9_000_000_000, iva: 1_561_983_471.07 }));
    expect(resumen(l)).toEqual([
      [DEUDORES.codigo, 900_000_000_000, 0, "ARS", 900_000_000_000, 1],
      [HONORARIOS.codigo, 0, 743_801_652_893, "ARS", 743_801_652_893, 1],
      [IVA.codigo, 0, 156_198_347_107, "ARS", 156_198_347_107, 1],
    ]);
    for (const x of l) for (const n of [x.debe, x.haber, x.importeOriginal]) expect(Number.isSafeInteger(n)).toBe(true);
  });

  it("USD con fracción de centavo (USD 100,01 × 1000,5 = 100.060,005): Deudores redondeado mitad arriba y cumple la regla 7", () => {
    const l = ok(venta({ total: 100.01, moneda: "USD", tc: 1000.5 }));
    expect(l[0]).toMatchObject({ debe: 10_006_001, monedaOriginal: "USD", importeOriginal: 10_001, tc: 1000.5 });
    expect(convertirAPesos(l[0].importeOriginal, l[0].tc)).toBe(l[0].debe);
    const l2 = ok(venta({ total: 121.07, iva: 21.01, moneda: "USD", tc: 1234.5678 }));
    expect(l2[0]).toMatchObject({ debe: 14_946_912, importeOriginal: 12_107 });
    expect(convertirAPesos(12_107, 1234.5678)).toBe(14_946_912);
    expect(l2[1].haber + l2[2].haber).toBe(l2[0].debe);
  });
});

// ── Parámetros de cuentas por defecto ────────────────────────────────────────

describe("Parámetros · cuentas por defecto", () => {
  const PM = PARAMETROS_CUENTAS_MESSAGES;
  const ING = PARAMETROS_CUENTAS.ingresos.concepto;
  const EGR = PARAMETROS_CUENTAS.egresos.concepto;
  const GASTO = PLAN.find((c) => rubroDe(c.codigo) === 5 && c.imputable)!;

  it("vacío (o no texto) → sin cuenta por defecto, sin aviso", () => {
    for (const v of ["", "   ", null, undefined, 4]) expect(cuentaPorDefecto(v, "ingresos", PLAN)).toEqual({ cuenta: null, aviso: null });
  });

  it("válido: el código de una cuenta activa, imputable y del rubro correcto", () => {
    expect(cuentaPorDefecto(" 4.1.1.01 ", "ingresos", PLAN)).toEqual({ cuenta: HONORARIOS, aviso: null });
    expect(cuentaPorDefecto(GASTO.codigo, "egresos", PLAN)).toEqual({ cuenta: GASTO, aviso: null });
  });

  it("inválido → sin cuenta por defecto y un aviso; nunca lanza", () => {
    expect(cuentaPorDefecto("9.9.9", "ingresos", PLAN)).toEqual({ cuenta: null, aviso: PM.noExiste(ING, "9.9.9") });
    expect(cuentaPorDefecto("4.1.1.01", "egresos", PLAN)).toEqual({ cuenta: null, aviso: PM.rubro(EGR, "4.1.1.01", 5) });
    expect(cuentaPorDefecto("4.1", "ingresos", PLAN)).toEqual({ cuenta: null, aviso: PM.noImputable(ING, "4.1") });
    expect(cuentaPorDefecto("4.1.1.98", "ingresos", CUENTAS)).toEqual({ cuenta: null, aviso: PM.inactiva(ING, "4.1.1.98") });
    expect(cuentaPorDefecto("4.1.1.01", "ingresos", [...PLAN, { ...HONORARIOS, id: "recOTRA0000000001" }])).toEqual({ cuenta: null, aviso: PM.repetida(ING, "4.1.1.01") });
  });

  it("desde los registros: ausente → sin aviso; repetido → aviso; uno → su Valor", () => {
    expect(cuentaPorDefectoDeParametros([], "ingresos", PLAN)).toEqual({ cuenta: null, aviso: null });
    expect(cuentaPorDefectoDeParametros([{ concepto: ING, valor: "4.1.1.01" }], "ingresos", PLAN).cuenta).toEqual(HONORARIOS);
    expect(cuentaPorDefectoDeParametros([{ concepto: ING, valor: "" }, { concepto: ING, valor: "4.1.1.01" }], "ingresos", PLAN).aviso).toContain("está 2 veces");
    expect(cuentaPorDefectoDeParametros([{ concepto: ING, valor: "4.1.1.01" }], "egresos", PLAN)).toEqual({ cuenta: null, aviso: null });
  });
});
