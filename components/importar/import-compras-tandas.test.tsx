// @vitest-environment jsdom
/**
 * Vista previa de Compras con cuentas, Forma de pago y Asignación, y confirmación en tandas (CC-F6-05b).
 * Espejo de import-ventas-tandas.test.tsx.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CONTROL_COMPRA_MESSAGES, type ContextoContableCompras, type CuentaOpcionCompra } from "@/lib/contabilidad/compras-importacion";
import { MENSAJES } from "@/lib/ventas-compras/rules";
import type { CompraReparable, FilaBase, Preview } from "@/lib/ventas-compras/types";

const { ImportManager, TANDAS_UI_MESSAGES } = await import("./import-manager");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PLAN: CuentaOpcionCompra[] = readFileSync(join(process.cwd(), "scripts/data/plan-de-cuentas.csv"), "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => line.split("|"))
  .map(([codigo, nombre, , imputable, , requiereUn, requiereProyecto, moneda, regularizadora, estado]) => ({
    id: `rec${codigo.replaceAll(".", "_")}`,
    codigo,
    nombre,
    imputable: imputable === "S",
    estado: estado.trim() === "Activa" ? "Activa" : "Inactiva",
    moneda: moneda as CuentaOpcionCompra["moneda"],
    requiereUN: requiereUn === "S",
    requiereProyecto: requiereProyecto === "S",
    regularizadora: regularizadora === "S",
  }));
const id = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!.id;
const etiqueta = (codigo: string) => `${codigo} ${PLAN.find((c) => c.codigo === codigo)!.nombre}`;
const PROVEEDOR = { id: "recPROV0000000000A", nombre: "QA Proveedor", cuit: "30333333338", categoriaPorDefecto: null };
const SK = "recSOCIOSK000000A";
const LR = "recSOCIOLR000000A";
const CLAVE = (n: number) => `11|2|${n}|30333333338`;

function fila(n: number, over: Partial<FilaBase> = {}): Preview["filas"][number] {
  return {
    fila: n,
    clave: CLAVE(n),
    estado: "nueva",
    error: null,
    datos: { fecha: "2026-10-15", tipo: "11 - Factura C", puntoVenta: 2, numeroDesde: n, nroDocEmisor: "30333333338", denominacionEmisor: "QA Proveedor", moneda: "$", impTotal: 1000 },
    codigo: 11,
    signo: 1,
    tipoComprobanteId: "recTIPO0000000011",
    importes: { total: 100000, iva: 0, otros: 0, neto: 100000 },
    mesFecha: "2026-10-01",
    clientePorCuit: null,
    proveedor: PROVEEDOR,
    ...over,
  } as Preview["filas"][number];
}

function preview(filas: Preview["filas"], contable: Partial<ContextoContableCompras> = {}): Preview {
  return {
    tipo: "compras",
    filas,
    contexto: {
      proyectos: [],
      unidades: [],
      categorias: [],
      socios: [
        { id: SK, nombre: "Socio SK" },
        { id: LR, nombre: "Socio LR" },
      ],
      categoriaVentasPorDefecto: { nombre: null, id: null },
      contableCompras: { plan: PLAN, cuentaPorDefecto: id("5.2.1.06"), avisoPorDefecto: null, formaDePagoPorDefecto: id("2.1.1.01"), sociosAsignacion: { SK, LR }, ...contable },
    },
    resumen: {
      total: filas.length,
      nuevas: filas.filter((f) => f.estado === "nueva").length,
      yaImportadas: filas.filter((f) => f.estado === "ya_importada").length,
      faltaAsiento: filas.filter((f) => f.estado === "falta_asiento").length,
      duplicadas: 0,
      conError: filas.filter((f) => f.estado === "error").length,
    },
    proveedoresNuevos: [],
  } as Preview;
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const ok = (importadas: number, extra: Record<string, unknown> = {}) =>
  json(200, { ok: true, importadas, omitidas: { yaImportadas: 0, duplicadasEnArchivo: 0, enParalelo: 0 }, conError: [], proveedoresCreados: [], ...extra });
const button = (text: RegExp) => [...container.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""));
const select = (label: string) => container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null;
const flush = async () => {
  for (let i = 0; i < 10; i++) await act(async () => {});
};
async function elegir(label: string, value: string) {
  const s = select(label)!;
  await act(async () => {
    s.value = value;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function abrir(p: Preview, tandaTamano?: number) {
  act(() => root.render(<ImportManager kind="compras" tandaTamano={tandaTamano} />));
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [new File([new Uint8Array([0x50, 0x4b, 3, 4])], "arca.xlsx")], configurable: true });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  fetchMock.mockReturnValueOnce(json(200, { ok: true, ...p }));
  await act(async () => button(/Ver vista previa/)!.click());
  await flush();
}
const form = (call: number) => (fetchMock.mock.calls[call][1] as RequestInit).body as FormData;
const claves = (call: number) => JSON.parse(String(form(call).get("claves")));
const ediciones = (call: number) => JSON.parse(String(form(call).get("ediciones")));

describe("Compras · columnas y valores por defecto de la vista previa (CC-F6-05b)", () => {
  it("Categoría «código nombre» precargada con la egresos por defecto (sin 1.2.1.99 ni ingresos); Forma de pago 2.1.1.01; Asignación Corporativo / SK / LR; sin Imputar a socio", async () => {
    await abrir(preview([fila(1)]));
    const cat = select("Categoría, fila 1")!;
    expect(cat.value).toBe(id("5.2.1.06"));
    const labels = [...cat.options].map((o) => o.textContent);
    expect(labels).toContain(etiqueta("5.2.1.06"));
    expect(labels).toContain(etiqueta("1.2.1.01"));
    expect(labels).not.toContain(etiqueta("1.2.1.99"));
    expect(labels.some((l) => l?.startsWith("4."))).toBe(false);
    const pago = select("Forma de pago, fila 1")!;
    expect(pago.value).toBe(id("2.1.1.01"));
    expect([...pago.options].map((o) => o.textContent)).toEqual(expect.arrayContaining([etiqueta("1.1.1.01"), etiqueta("2.1.1.03")]));
    const asig = select("Asignación, fila 1")!;
    expect(asig.value).toBe("Corporativo");
    expect([...asig.options].map((o) => o.value)).toEqual(["Corporativo", "SK", "LR"]);
    expect(select("Cuenta Otros Tributos, fila 1")).toBeNull();
    expect(select("Imputar a socio, fila 1")).toBeNull();
    const headers = [...container.querySelectorAll("th")].map((h) => h.textContent);
    expect(headers).toEqual(expect.arrayContaining(["Categoría", "Forma de pago", "Asignación"]));
    expect(headers).not.toContain("Imputar a socio");
    expect(button(/Importar 1 comprobante/)).toBeDefined();
  });

  it("sin egresos por defecto (como hoy): aviso, Categoría vacía y «Falta cuenta» bloquea; al elegir una queda OK", async () => {
    await abrir(preview([fila(1)], { cuentaPorDefecto: null }));
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.sinCuentaPorDefectoCompras);
    expect(select("Categoría, fila 1")!.value).toBe("");
    expect(container.textContent).toContain(CONTROL_COMPRA_MESSAGES.faltaCuenta);
    expect((button(/Importar 0 comprobantes/) as HTMLButtonElement).disabled).toBe(true);
    await elegir("Categoría, fila 1", id("5.2.1.04"));
    expect(container.textContent).not.toContain(CONTROL_COMPRA_MESSAGES.faltaCuenta);
    expect(button(/Importar 1 comprobante/)).toBeDefined();
  });

  it("Otros Tributos ≠ 0 → selector de Cuenta OT (solo las de Compras); sin elegir bloquea", async () => {
    await abrir(preview([fila(1, { importes: { total: 105000, iva: 0, otros: 5000, neto: 100000 } })]));
    expect(container.textContent).toContain(CONTROL_COMPRA_MESSAGES.faltaCuentaOt);
    const ot = select("Cuenta Otros Tributos, fila 1")!;
    const labels = [...ot.options].map((o) => o.textContent);
    expect(labels).toContain(etiqueta("1.1.3.81"));
    expect(labels).not.toContain(etiqueta("2.1.3.81"));
    await elegir("Cuenta Otros Tributos, fila 1", id("1.1.3.81"));
    expect(button(/Importar 1 comprobante/)).toBeDefined();
  });

  it("Controles que bloquean: Proveedor sin identificar (2.1.1.01), moneda de la Forma de pago, TC con más de 4 decimales", async () => {
    await abrir(
      preview([
        fila(1, { proveedor: null }),
        fila(2, { datos: { ...fila(2).datos, moneda: "DOL", tipoCambio: 1000.12345 } }),
        fila(3, { datos: { ...fila(3).datos, moneda: "DOL", tipoCambio: 1000, impTotal: 1 }, importes: { total: 100000, iva: 0, otros: 0, neto: 100000 } }),
        fila(4),
      ]),
    );
    expect(container.textContent).toContain(CONTROL_COMPRA_MESSAGES.sinProveedor);
    expect(container.textContent).toContain(CONTROL_COMPRA_MESSAGES.tcDecimales);
    await elegir("Forma de pago, fila 3", id("1.1.1.01"));
    expect(container.textContent).toContain(CONTROL_COMPRA_MESSAGES.formaDePagoMoneda);
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.bloqueadas(3));
    expect(button(/Importar 1 comprobante/)).toBeDefined();
    // Caja $ no exige proveedor: la fila 1 queda OK.
    await elegir("Forma de pago, fila 1", id("1.1.1.01"));
    expect(button(/Importar 2 comprobantes/)).toBeDefined();
  });

  it("Asignación SK sin socio SK en Maestros → bloquea con el motivo", async () => {
    await abrir(preview([fila(1)], { sociosAsignacion: { SK: null, LR } }));
    await elegir("Asignación, fila 1", "SK");
    expect(container.textContent).toContain(CONTROL_COMPRA_MESSAGES.socioDeAsignacion("SK"));
  });
});

describe("Compras · confirmación en tandas (CC-F6-05b)", () => {
  it("3 filas con tandas de 2 → 2 pedidos con sus claves; viajan cuenta, Forma de pago y Asignación efectivas (nunca socio ni Categoría vieja)", async () => {
    await abrir(preview([1, 2, 3].map((n) => fila(n))), 2);
    await elegir("Asignación, fila 2", "LR");
    fetchMock.mockReturnValueOnce(ok(2, { proveedoresCreados: [{ nombre: "QA Nuevo", cuit: "27444444458" }] }));
    fetchMock.mockReturnValueOnce(ok(1));
    await act(async () => button(/Importar 3 comprobantes/)!.click());
    await flush();
    expect([1, 2].map(claves)).toEqual([[CLAVE(1), CLAVE(2)], [CLAVE(3)]]);
    expect(String(fetchMock.mock.calls[1][0])).toBe("/api/admin/importar/compras/confirmar");
    const ed = ediciones(1);
    expect(ed[CLAVE(1)]).toEqual({ cuenta: id("5.2.1.06"), formaDePago: id("2.1.1.01"), asignacion: "Corporativo" });
    expect(ed[CLAVE(2)]).toEqual({ cuenta: id("5.2.1.06"), formaDePago: id("2.1.1.01"), asignacion: "LR" });
    expect(container.textContent).toContain("Importación terminada");
    expect(container.textContent).toMatch(/Importadas: 3/);
    expect(container.textContent).toMatch(/Proveedores creados: 1/);
  });

  it("respuesta perdida: la tanda 2 falla por red; Reintentar recibe «ya importadas» → éxito, sin duplicar", async () => {
    await abrir(preview([1, 2, 3, 4].map((n) => fila(n))), 2);
    fetchMock.mockReturnValueOnce(ok(2));
    fetchMock.mockReturnValueOnce(Promise.reject(new TypeError("Failed to fetch")));
    await act(async () => button(/Importar 4 comprobantes/)!.click());
    await flush();
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.incompletaTitulo);
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.reintentoSeguro);
    fetchMock.mockReturnValueOnce(ok(0, { yaImportadas: 2, pendientes: 0 }));
    await act(async () => button(/Reintentar 2 comprobantes/)!.click());
    await flush();
    expect(claves(3)).toEqual([CLAVE(3), CLAVE(4)]);
    expect(container.textContent).toContain("Importación terminada");
    expect(container.textContent).toMatch(/Importadas: 2/);
    expect(container.textContent).toContain(`${TANDAS_UI_MESSAGES.yaEstaban}: 2`);
    expect(container.textContent).toContain(`${TANDAS_UI_MESSAGES.totalConfirmado}: 4`);
  });
});

describe("Compras · candado por CUIT ocupado (CC-F6-05b-FIX2)", () => {
  it("el 503 se muestra en la tanda fallida y se ofrece Reintentar con las mismas claves", async () => {
    const ocupado = "Hay otra importación de los mismos proveedores en curso. No se escribió nada; reintentá en unos minutos.";
    await abrir(preview([fila(1)]));
    fetchMock.mockReturnValueOnce(json(503, { error: ocupado }));
    await act(async () => button(/Importar 1 comprobante/)!.click());
    await flush();
    expect(container.textContent).toContain(`se revirtió entera (ninguno de esos quedó importado): ${ocupado}`);
    fetchMock.mockReturnValueOnce(ok(1, { pendientes: 0 }));
    await act(async () => button(/Reintentar 1 comprobante/)!.click());
    await flush();
    expect(claves(2)).toEqual([CLAVE(1)]);
    expect(container.textContent).toContain("Importación terminada");
  });
});

describe("Compras · la tarjeta de la tanda fallida con un 500 de compensación (CC-F6-05c)", () => {
  it("no afirma que se revirtió: muestra el mensaje del servidor tal cual y ofrece Reintentar", async () => {
    const incompleto = "El cambio quedó incompleto. Avisá a un administrador. Proveedores nuevos que no se pudieron borrar: recPROV0000000000Z (CUIT 27444444448).";
    await abrir(preview([fila(1)]));
    fetchMock.mockReturnValueOnce(json(500, { error: incompleto }));
    await act(async () => button(/Importar 1 comprobante/)!.click());
    await flush();
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.tandaConError(1, 1, 1));
    expect(container.textContent).toContain(incompleto);
    expect(container.textContent).not.toContain("se revirtió entera");
    expect(button(/Reintentar 1 comprobante/)).toBeDefined();
  });
});

describe("Compras · «Falta asiento» (CC-F6-05b)", () => {
  const compraExistente: CompraReparable = {
    id: "recCOMPRA0000001",
    cuenta: id("5.2.1.04"),
    cuentaOt: null,
    formaDePago: id("2.1.1.03"),
    proyecto: null,
    unidadNegocio: null,
    proveedor: PROVEEDOR.id,
    asignacion: "SK",
  };

  it("muestra lo guardado en SOLO LECTURA (Categoría, Forma de pago, Asignación); se confirma sin mandar nada y se informa reparada", async () => {
    await abrir(preview([fila(1, { estado: "falta_asiento", compraExistente } as Partial<FilaBase>), fila(2)]));
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.faltaAsientoInfoCompras);
    for (const l of ["Categoría", "Forma de pago", "Asignación", "Proyecto"]) expect(select(`${l}, fila 1`)).toBeNull();
    expect(container.querySelector('[data-cuenta-guardada="Categoría, fila 1"]')?.textContent).toBe(etiqueta("5.2.1.04"));
    expect(container.querySelector('[data-cuenta-guardada="Forma de pago, fila 1"]')?.textContent).toBe(etiqueta("2.1.1.03"));
    expect(container.querySelector('[data-cuenta-guardada="Asignación, fila 1"]')?.textContent).toBe("SK");
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.cuentaGuardadaCompra);
    fetchMock.mockReturnValueOnce(ok(1, { reparadas: 1, pendientes: 0 }));
    await act(async () => button(/Importar 2 comprobantes/)!.click());
    await flush();
    expect(claves(1)).toEqual([CLAVE(1), CLAVE(2)]);
    expect(ediciones(1)[CLAVE(1)]).toBeUndefined();
    expect(container.textContent).toContain(`${TANDAS_UI_MESSAGES.reparadasCompras}: 1`);
  });

  it("cuenta guardada inactiva → bloqueada con el Control de cuenta guardada", async () => {
    const plan = PLAN.map((c) => (c.codigo === "5.2.1.04" ? { ...c, estado: "Inactiva" as const } : c));
    await abrir(preview([fila(1, { estado: "falta_asiento", compraExistente } as Partial<FilaBase>), fila(2)], { plan }));
    expect(container.textContent).toContain(CONTROL_COMPRA_MESSAGES.cuentaGuardadaInvalida(CONTROL_COMPRA_MESSAGES.cuentaNoPermitida));
    expect(button(/Importar 1 comprobante/)).toBeDefined();
    expect(MENSAJES.ok).toBe("OK");
  });
});
