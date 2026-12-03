// @vitest-environment jsdom
/**
 * Vista previa de Ventas con cuentas y confirmación en tandas (CC-F6-04b).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CONTROL_VENTA_MESSAGES, type ContextoContableVentas, type CuentaOpcion, type CuentaOpcionVenta } from "@/lib/contabilidad/ventas-importacion";
import { MENSAJES } from "@/lib/ventas-compras/rules";
import type { FilaBase, Preview } from "@/lib/ventas-compras/types";

const { ImportManager, TANDAS_UI_MESSAGES } = await import("./import-manager");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// El Plan real (CSV del setup: codigo|cuenta|tipo|imputable|rubro_er|requiere_un|requiere_proyecto|moneda|regularizadora|estado).
const PLAN: CuentaOpcionVenta[] = readFileSync(join(process.cwd(), "scripts/data/plan-de-cuentas.csv"), "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => line.split("|"))
  .map(([codigo, nombre, , imputable, , requiereUn, requiereProyecto, moneda, , estado]) => ({
    id: `rec${codigo.replaceAll(".", "_")}`,
    codigo,
    nombre,
    imputable: imputable === "S",
    estado: estado.trim() === "Activa" ? "Activa" : "Inactiva",
    moneda: moneda as CuentaOpcion["moneda"],
    requiereUN: requiereUn === "S",
    regularizadora: false,
    requiereProyecto: requiereProyecto === "S",
  }));
const id = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!.id;
const CLIENTE = { id: "recCLI0000000000A", nombre: "QA Cliente" };

function fila(n: number, over: Partial<FilaBase> = {}): Preview["filas"][number] {
  return {
    fila: n,
    clave: `11|2|${n}|30111111118`,
    estado: "nueva",
    error: null,
    datos: { fecha: "2026-10-15", tipo: "11 - Factura C", puntoVenta: 2, numeroDesde: n, nroDocReceptor: "30111111118", denominacionReceptor: "QA", moneda: "$", impTotal: 1000 },
    codigo: 11,
    signo: 1,
    tipoComprobanteId: "recTIPO0000000011",
    importes: { total: 100000, iva: 0, otros: 0, neto: 100000 },
    mesFecha: "2026-10-01",
    clientePorCuit: CLIENTE,
    proveedor: null,
    ...over,
  } as Preview["filas"][number];
}

function preview(filas: Preview["filas"], contable: Partial<ContextoContableVentas> = {}): Preview {
  return {
    tipo: "ventas",
    filas,
    contexto: {
      proyectos: [],
      unidades: [],
      categorias: [],
      socios: [],
      categoriaVentasPorDefecto: { nombre: null, id: null },
      contable: { plan: PLAN, cuentaPorDefecto: id("4.2.1.03"), avisoPorDefecto: null, ...contable },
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
const ok = (importadas: number, yaImportadas = 0) => json(200, { ok: true, importadas, omitidas: { yaImportadas, duplicadasEnArchivo: 0, enParalelo: 0 }, conError: [], proveedoresCreados: [] });
const button = (text: RegExp) => [...container.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""));
const select = (label: string) => container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null;
const flush = async () => {
  for (let i = 0; i < 10; i++) await act(async () => {});
};

async function abrir(p: Preview, tandaTamano?: number) {
  act(() => root.render(<ImportManager kind="ventas" tandaTamano={tandaTamano} />));
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [new File([new Uint8Array([0x50, 0x4b, 3, 4])], "arca.xlsx")], configurable: true });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  fetchMock.mockReturnValueOnce(json(200, { ok: true, ...p }));
  await act(async () => button(/Ver vista previa/)!.click());
  await flush();
}
const claves = (call: number) => JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body instanceof FormData ? ((fetchMock.mock.calls[call][1] as RequestInit).body as FormData).get("claves") : ""));
const ediciones = (call: number) => JSON.parse(String(((fetchMock.mock.calls[call][1] as RequestInit).body as FormData).get("ediciones")));

describe("Ventas · selector de cuenta y Controles que bloquean (CC-F6-04b)", () => {
  it("la Categoría es un selector de cuentas «código nombre» precargado con la cuenta por defecto; solo cuentas de ingresos permitidas", async () => {
    await abrir(preview([fila(1)]));
    const s = select("Categoría, fila 1")!;
    expect(s).not.toBeNull();
    expect(s.value).toBe(id("4.2.1.03"));
    const labels = [...s.options].map((o) => o.textContent);
    expect(labels).toContain("4.1.1.01 Honorarios por consultoría");
    expect(labels).toContain("4.2.1.03 Otros ingresos");
    expect(labels.some((l) => l?.startsWith("4.1 "))).toBe(false); // no imputable
    expect(labels.some((l) => l?.startsWith("5."))).toBe(false);
    expect(select("Cuenta Otros Tributos, fila 1")).toBeNull(); // sin Otros Tributos
    expect(button(/Importar 1 comprobante/)).toBeDefined();
  });

  it("sin cuenta por defecto: aviso y «Falta cuenta» bloquea; al elegir una cuenta con Proyecto obligatorio → «La cuenta requiere Proyecto»", async () => {
    await abrir(preview([fila(1)], { cuentaPorDefecto: null }));
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.sinCuentaPorDefecto);
    expect(container.textContent).toContain(CONTROL_VENTA_MESSAGES.faltaCuenta);
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.bloqueadas(1));
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.todasBloqueadas);
    expect((button(/Importar 0 comprobantes/) as HTMLButtonElement).disabled).toBe(true);
    const s = select("Categoría, fila 1")!;
    await act(async () => {
      s.value = id("4.1.1.01");
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain(CONTROL_VENTA_MESSAGES.requiereProyecto);
  });

  it("Otros Tributos ≠ 0: aparece el selector; sin elegir → «Falta cuenta de Otros Tributos»; al elegir queda OK", async () => {
    await abrir(preview([fila(1, { importes: { total: 105000, iva: 0, otros: 5000, neto: 100000 } })]));
    expect(container.textContent).toContain(CONTROL_VENTA_MESSAGES.faltaCuentaOt);
    const ot = select("Cuenta Otros Tributos, fila 1")!;
    expect([...ot.options].map((o) => o.textContent)).toContain(`2.1.3.03 ${PLAN.find((c) => c.codigo === "2.1.3.03")!.nombre}`);
    await act(async () => {
      ot.value = id("2.1.3.03");
      ot.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).not.toContain(CONTROL_VENTA_MESSAGES.faltaCuentaOt);
    expect(button(/Importar 1 comprobante/)).toBeDefined();
  });

  it("«Cliente sin identificar» y el Tipo de cambio con más de 4 decimales bloquean; las filas con error siguen «No se importa»", async () => {
    await abrir(
      preview([
        fila(1, { clientePorCuit: null }),
        fila(2, { datos: { ...fila(2).datos, moneda: "DOL", tipoCambio: 1000.12345 } }),
        fila(3),
        { ...fila(4), estado: "error", clave: null, error: "Tipo de comprobante no reconocido" },
      ]),
    );
    expect(container.textContent).toContain(MENSAJES.sinCliente);
    expect(container.textContent).toContain(CONTROL_VENTA_MESSAGES.tcDecimales);
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.bloqueadas(2));
    expect(container.textContent).toContain("No se importa");
    fetchMock.mockReturnValueOnce(ok(1));
    await act(async () => button(/Importar 1 comprobante/)!.click());
    await flush();
    expect(claves(1)).toEqual(["11|2|3|30111111118"]);
    // La cuenta efectiva (la por defecto) viaja explícita.
    expect(ediciones(1)["11|2|3|30111111118"]).toEqual({ cuenta: id("4.2.1.03") });
    expect(container.textContent).toContain("Importación terminada");
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.bloqueadasResultado);
    expect(container.textContent).toContain(`Fila 1: ${MENSAJES.sinCliente}`);
    expect(container.textContent).toContain("Tipo de comprobante no reconocido"); // la fila con error sigue informada
  });
});

describe("Ventas · confirmación en tandas (CC-F6-04b)", () => {
  it("5 filas con tandas de 2 → 3 pedidos en secuencia con sus claves; el resultado suma las tandas", async () => {
    await abrir(preview([1, 2, 3, 4, 5].map((n) => fila(n))), 2);
    let liberar!: () => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((r) => (liberar = () => void ok(2).then(r))));
    fetchMock.mockReturnValueOnce(ok(2));
    fetchMock.mockReturnValueOnce(ok(1));
    await act(async () => button(/Importar 5 comprobantes/)!.click());
    await act(async () => {});
    expect(container.textContent).toContain("Importando 1 a 2 de 5…");
    expect(container.querySelector('[role="progressbar"]')).not.toBeNull();
    liberar();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect([1, 2, 3].map(claves)).toEqual([
      ["11|2|1|30111111118", "11|2|2|30111111118"],
      ["11|2|3|30111111118", "11|2|4|30111111118"],
      ["11|2|5|30111111118"],
    ]);
    expect(container.textContent).toContain("Importación terminada");
    expect(container.textContent).toMatch(/Importadas: 5/);
  });

  it("falla la tanda 2 → pantalla «quedó a medias» con lo importado y el error; Reintentar manda solo lo que falta", async () => {
    await abrir(preview([1, 2, 3, 4, 5].map((n) => fila(n))), 2);
    fetchMock.mockReturnValueOnce(ok(2));
    fetchMock.mockReturnValueOnce(json(503, { error: "No se pudo registrar el asiento de la fila 3: falla. No se importó ningún comprobante de esta tanda; podés reintentar." }));
    await act(async () => button(/Importar 5 comprobantes/)!.click());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3); // la tanda 3 no se mandó
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.incompletaTitulo);
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.importadas(2));
    expect(container.textContent).toContain("La tanda de los comprobantes 3 a 4 de 5 falló y se revirtió entera (ninguno de esos quedó importado): No se pudo registrar el asiento de la fila 3");
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.reintentoSeguro);
    expect(button(/Importar 5 comprobantes/)).toBeUndefined();
    expect(select("Categoría, fila 1")).toBeNull(); // ya no se edita

    fetchMock.mockReturnValueOnce(ok(2));
    fetchMock.mockReturnValueOnce(ok(1));
    await act(async () => button(/Reintentar 3 comprobantes/)!.click());
    await flush();
    expect([3, 4].map(claves)).toEqual([["11|2|3|30111111118", "11|2|4|30111111118"], ["11|2|5|30111111118"]]);
    expect(container.textContent).toContain("Importación terminada");
    expect(container.textContent).toMatch(/Importadas: 5/);
  });
});

describe("Ventas · la tarjeta de la tanda fallida depende de la respuesta (CC-F6-05c)", () => {
  const incompleto = "El cambio quedó incompleto. Avisá a un administrador. Ventas sin asiento (aparecen «Falta asiento» al volver a cargar el archivo): recVENTA00000001.";
  const parcial = "No se pudo registrar el asiento de la fila 1: falla. Se deshizo la tanda salvo estas ventas, no revertidas (apareció un asiento ajeno; quedan importadas con ese asiento): recVENTA00000001. Podés reintentar.";

  it.each<[string, () => Promise<Response>, string]>([
    ["500 «quedó incompleto»", () => json(500, { error: incompleto }), incompleto],
    ["503 de una reversión parcial", () => json(503, { error: parcial }), parcial],
    ["corte de red", () => Promise.reject(new TypeError("Failed to fetch")), "No pudimos conectarnos. Revisá tu conexión y probá de nuevo."],
    ["503 sin mensaje del servidor", () => json(503, {}), "Ocurrió un error. Probá de nuevo."],
  ])("%s → sin afirmar que se revirtió: el mensaje tal cual, con Reintentar", async (_n, respuesta, mensaje) => {
    await abrir(preview([fila(1)]));
    fetchMock.mockImplementationOnce(respuesta);
    await act(async () => button(/Importar 1 comprobante/)!.click());
    await flush();
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.tandaConError(1, 1, 1));
    expect(container.textContent).toContain(mensaje);
    expect(container.textContent).not.toContain("se revirtió entera");
    expect(button(/Reintentar 1 comprobante/)).toBeDefined();
  });
});

describe("Ventas · «Falta asiento» y lo que queda pendiente (CC-F6-04b-FIX)", () => {
  const conPendientes = (importadas: number, extra: Record<string, unknown>) =>
    json(200, { ok: true, importadas, omitidas: { yaImportadas: 0, duplicadasEnArchivo: 0, enParalelo: 0 }, conError: [], proveedoresCreados: [], ...extra });

  it("una fila «Falta asiento» muestra la cuenta guardada en SOLO LECTURA («código nombre»), se confirma sin mandar cuentas y se informa como reparada", async () => {
    const ventaExistente = { id: "recVENTA00000001", cuenta: id("4.2.1.01"), cuentaOt: null, proyecto: null, unidadNegocio: null, cliente: CLIENTE.id };
    const p = preview([fila(1, { estado: "falta_asiento", ventaExistente } as Partial<FilaBase>), fila(2)]);
    await abrir(p);
    expect(container.textContent).toContain("Falta asiento");
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.faltaAsientoInfo);
    expect(container.textContent).toContain("1 falta asiento");
    expect(select("Categoría, fila 1")).toBeNull(); // sin selector: no se puede cambiar
    expect(select("Proyecto, fila 1")).toBeNull();
    const guardada = container.querySelector('[data-cuenta-guardada="Categoría, fila 1"]');
    const c = PLAN.find((x) => x.id === id("4.2.1.01"))!;
    expect(guardada?.textContent).toBe(`${c.codigo} ${c.nombre}`);
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.cuentaGuardada);
    expect(select("Categoría, fila 2")!.value).toBe(id("4.2.1.03"));
    fetchMock.mockReturnValueOnce(conPendientes(1, { reparadas: 1, pendientes: 0 }));
    await act(async () => button(/Importar 2 comprobantes/)!.click());
    await flush();
    expect(claves(1)).toEqual(["11|2|1|30111111118", "11|2|2|30111111118"]);
    expect(ediciones(1)["11|2|1|30111111118"]).toBeUndefined(); // el servidor usa solo lo guardado
    expect(container.textContent).toMatch(/Importadas: 1/);
    expect(container.textContent).toContain(`${TANDAS_UI_MESSAGES.reparadas}: 1`);
    expect(container.textContent).not.toContain("Quedan");
  });

  it("cuenta guardada inválida → la fila «Falta asiento» queda bloqueada con el Control de cuenta guardada", async () => {
    const ventaExistente = { id: "recVENTA00000001", cuenta: id("5.1.1.01"), cuentaOt: null, proyecto: null, unidadNegocio: null, cliente: CLIENTE.id };
    await abrir(preview([fila(1, { estado: "falta_asiento", ventaExistente } as Partial<FilaBase>), fila(2)]));
    expect(container.textContent).toContain(CONTROL_VENTA_MESSAGES.cuentaGuardadaInvalida(CONTROL_VENTA_MESSAGES.cuentaNoPermitida));
    expect(button(/Importar 1 comprobante/)).toBeDefined();
  });

  it("respuesta perdida: la tanda falla por red, Reintentar recibe «ya importadas» y la pantalla suma bien (importadas ahora + ya importadas)", async () => {
    await abrir(preview([1, 2, 3, 4].map((n) => fila(n))), 2);
    fetchMock.mockReturnValueOnce(ok(2));
    fetchMock.mockReturnValueOnce(Promise.reject(new TypeError("Failed to fetch"))); // el servidor importó, la respuesta se perdió
    await act(async () => button(/Importar 4 comprobantes/)!.click());
    await flush();
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.incompletaTitulo);
    fetchMock.mockReturnValueOnce(conPendientes(0, { yaImportadas: 2, pendientes: 0 }));
    await act(async () => button(/Reintentar 2 comprobantes/)!.click());
    await flush();
    expect(claves(3)).toEqual(["11|2|3|30111111118", "11|2|4|30111111118"]);
    expect(container.textContent).toContain("Importación terminada");
    expect(container.textContent).toMatch(/Importadas: 2/);
    expect(container.textContent).toContain(`${TANDAS_UI_MESSAGES.yaEstaban}: 2`);
    expect(container.textContent).toContain(`${TANDAS_UI_MESSAGES.totalConfirmado}: 4`);
  });

  it("la última tanda informa `pendientes` > 0 → aviso de que quedan comprobantes (no se da por terminada la sincronización)", async () => {
    await abrir(preview([fila(1), fila(2, { clientePorCuit: null })]));
    fetchMock.mockReturnValueOnce(conPendientes(1, { pendientes: 1 }));
    await act(async () => button(/Importar 1 comprobante/)!.click());
    await flush();
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.pendientes(1, false));
    expect(container.textContent).toContain("Queda 1 comprobante de este archivo sin importar");
    expect(container.textContent).toContain(TANDAS_UI_MESSAGES.tituloConPendientes);
    expect(container.textContent).not.toContain("Importación terminada");
    // En la sincronización el texto dice que sigue abierta.
    expect(TANDAS_UI_MESSAGES.pendientes(3, true)).toBe("Quedan 3 comprobantes de este período sin importar (bloqueados por el Control o sin asiento). La sincronización sigue abierta: podés volver a importarlos.");
  });

  it("el log de la sincronización no se pudo actualizar → aviso no bloqueante con el resultado", async () => {
    await abrir(preview([fila(1)]));
    fetchMock.mockReturnValueOnce(conPendientes(1, { pendientes: 0, avisoRegistro: "No se pudo actualizar el registro de la sincronización; las ventas se importaron." }));
    await act(async () => button(/Importar 1 comprobante/)!.click());
    await flush();
    expect(container.textContent).toContain("Importación terminada");
    expect(container.textContent).toContain("No se pudo actualizar el registro de la sincronización; las ventas se importaron.");
  });
});
