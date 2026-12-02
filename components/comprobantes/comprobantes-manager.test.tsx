// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FilaListado } from "@/lib/ventas-compras/listado";
import type { ListadoInicial } from "./comprobantes-manager";

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));
const { ComprobantesManager } = await import("./comprobantes-manager");
const { ToastProvider } = await import("@/components/ui");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fila = (over: Partial<FilaListado>): FilaListado => ({
  id: "recCOMPROBANTE001",
  clave: "11|2|7|30711111118",
  datos: { fecha: "2026-10-15", tipo: "11 - Factura C", puntoVenta: 2, numeroDesde: 7, denominacionReceptor: "QA Cliente", nroDocReceptor: "30711111118", moneda: "$", impTotal: 1210 },
  importes: { total: 121000, iva: 21000, neto: 100000, impacto: 0, cuentaSocio: 0 },
  contraparte: { id: "recCLIENTE0000001", nombre: "QA Cliente" },
  mesDevengado: "2026-10-01",
  proyecto: null,
  unidadNegocio: null,
  categoria: null,
  socio: null,
  observaciones: "",
  guardado: { mesDevengado: "", proyecto: "", unidadNegocio: "", categoria: "", socio: "", observaciones: "" },
  control: "OK",
  ...over,
});

const INITIAL: ListadoInicial = {
  range: { desde: "2026-01-01", hasta: "2026-12-31" },
  filas: [fila({}), fila({ id: "recCOMPROBANTE002", clave: "11|2|8|30722222221", contraparte: null, control: "Cliente sin identificar" })],
  cantidad: 2,
  pagina: 1,
  paginas: 1,
  totales: { total: 242000, iva: 42000, neto: 200000, impacto: 0, cuentaSocio: 0 },
  opciones: {
    contrapartes: [],
    contexto: { proyectos: [], unidades: [], categorias: [], socios: [], categoriaVentasPorDefecto: { nombre: "Ingresos por servicios", id: null } },
  },
};

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  window.scrollTo = () => {};
  act(() =>
    root.render(
      <ToastProvider>
        <ComprobantesManager kind="ventas" today="2026-11-13" initial={INITIAL} />
      </ToastProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

describe("ComprobantesManager", () => {
  it("encabezado: «Subir Excel de ARCA» y «Sincronizar con ARCA» (CC-F5-03)", () => {
    const links = [...container.querySelectorAll("header a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      ["Subir Excel de ARCA", "/ventas/importar"],
      ["Sincronizar con ARCA", "/ventas/importar?origen=arca"],
    ]);
    expect(container.textContent).not.toContain("Importar desde ARCA");
  });

  it("totales del conjunto filtrado; filas con observaciones atenuadas (no en rojo)", () => {
    expect(container.textContent).toContain("2.420,00");
    expect(container.textContent).toContain("2.000,00");
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows[0].getAttribute("data-control")).toBe("ok");
    expect(rows[1].getAttribute("data-control")).toBe("observado");
    expect(rows[1].className).toContain("text-muted");
    expect(rows[1].innerHTML).not.toContain("text-danger");
  });

  it("borrar: el diálogo muestra Clave ARCA, Fecha, Denominación y Total $; Cancelar no borra; confirmar → DELETE", async () => {
    await act(async () => (container.querySelector('button[aria-label="Borrar 11|2|7|30711111118"]') as HTMLButtonElement).click());
    const dialog = document.querySelector('[role="alertdialog"]')!;
    for (const text of ["11|2|7|30711111118", "15/10/2026", "QA Cliente", "1.210,00"]) expect(dialog.textContent).toContain(text);
    await act(async () => ([...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancelar") as HTMLButtonElement).click());
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => (container.querySelector('button[aria-label="Borrar 11|2|7|30711111118"]') as HTMLButtonElement).click());
    fetchMock.mockReturnValueOnce(json(200, { ok: true, id: "recCOMPROBANTE001" }));
    fetchMock.mockReturnValueOnce(json(200, { ok: true, ...INITIAL, filas: [INITIAL.filas[1]], cantidad: 1 }));
    await act(async () => ([...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === "Sí, borrar") as HTMLButtonElement).click());
    await act(async () => {});
    expect(fetchMock.mock.calls[0][0]).toBe("/api/admin/comprobantes/ventas/recCOMPROBANTE001");
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("DELETE");
  });
});

describe("CC-F6-04c · Ventas: cuenta contable en la edición y columnas de la lista", () => {
  const cuenta = (id: string, codigo: string, nombre: string, extra: Partial<{ requiereUN: boolean; requiereProyecto: boolean; estado: "Activa" | "Inactiva" }> = {}) => ({
    id,
    codigo,
    nombre,
    imputable: true,
    estado: "Activa" as const,
    moneda: "ARS" as const,
    requiereUN: false,
    requiereProyecto: false,
    ...extra,
  });
  const plan = [
    cuenta("recC11201", "1.1.2.01", "Deudores por ventas"),
    cuenta("recC21301", "2.1.3.01", "IVA Débito Fiscal"),
    cuenta("recC41101", "4.1.1.01", "Honorarios por consultoría", { requiereUN: true, requiereProyecto: true }),
    cuenta("recC42103", "4.2.1.03", "Otros ingresos"),
    cuenta("recC42101", "4.2.1.01", "Intereses ganados"),
    cuenta("recC61101", "6.1.1.01", "Caja B"),
  ];
  const contable = (over: Partial<NonNullable<FilaListado["contable"]>> = {}): NonNullable<FilaListado["contable"]> => ({
    cuenta: "recC42103",
    cuentaOt: null,
    asiento: "recASIENTO0000001",
    signo: 1,
    importes: { total: 121000, iva: 21000, otros: 0, neto: 100000 },
    clientePorCuit: { id: "recCLIENTE0000001", nombre: "QA Cliente" },
    ...over,
  });
  const CONTABLE: ListadoInicial = {
    ...INITIAL,
    filas: [
      fila({ contable: contable() }),
      fila({ id: "recCOMPROBANTE002", clave: "11|2|8|30722222221", categoria: { id: "recCATEGORIA00001", nombre: "Ingresos por servicios" }, contable: contable({ cuenta: null, asiento: null }) }),
      fila({ id: "recCOMPROBANTE003", clave: "11|2|9|30733333331", contable: contable({ asiento: null }) }),
    ],
    opciones: { ...INITIAL.opciones, contexto: { ...INITIAL.opciones.contexto, contable: { plan, cuentaPorDefecto: "recC42103", avisoPorDefecto: null } } },
  };
  /** La pantalla guarda el `initial` en su estado: para otro listado se vuelve a montar. */
  const montar = (initial: ListadoInicial) => {
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
      root.render(
        <ToastProvider>
          <ComprobantesManager kind="ventas" today="2026-11-13" initial={initial} />
        </ToastProvider>,
      ),
    );
  };
  beforeEach(() => montar(CONTABLE));
  const campo = (label: string) => {
    const l = [...container.querySelectorAll("label")].find((x) => x.textContent?.trim().startsWith(label))!;
    return container.querySelector<HTMLSelectElement>(`#${CSS.escape(l.htmlFor)}`)!;
  };
  const elegir = (s: HTMLSelectElement, v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(s, v);
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const editar = (clave: string) => act(async () => (container.querySelector(`button[aria-label="Editar ${clave}"]`) as HTMLButtonElement).click());

  it("lista: Categoría = «código nombre» de la cuenta, o la vieja con «legado»; «Ver asiento» al Diario, o «Falta asiento»", () => {
    const filas = [...container.querySelectorAll("tbody tr")];
    expect(filas[0].textContent).toContain("4.2.1.03 Otros ingresos");
    const ver = filas[0].querySelector("a[href^='/contabilidad/diario/']");
    expect([ver?.textContent, ver?.getAttribute("href")]).toEqual(["Ver asiento", "/contabilidad/diario/recASIENTO0000001"]);
    expect(filas[1].textContent).toContain("Ingresos por servicios");
    expect(filas[1].textContent).toContain("legado");
    expect(filas[1].querySelector("a[href^='/contabilidad/diario/']")).toBeNull();
    expect(filas[2].textContent).toContain("Falta asiento");
    expect([...container.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(expect.arrayContaining(["Categoría", "Asiento"]));
  });

  it("edición: selector «código nombre» solo con cuentas válidas, precargado con la guardada; legado de solo lectura; el Control del asiento cambia con la cuenta", async () => {
    await editar("11|2|7|30711111118");
    const s = campo("Categoría (cuenta)");
    expect(s.value).toBe("recC42103");
    const opciones = [...s.options].map((o) => o.textContent);
    expect(opciones).toEqual(expect.arrayContaining(["4.2.1.03 Otros ingresos", "4.2.1.01 Intereses ganados", "4.1.1.01 Honorarios por consultoría"]));
    expect(opciones.join("|")).not.toMatch(/6\.1\.1\.01|1\.1\.2\.01|2\.1\.3\.01/);
    expect(container.textContent).toContain("Categoría (legado)");
    expect(container.textContent).toContain("Control del asiento");
    expect(container.textContent).not.toContain("Cuenta Otros Tributos");
    await elegir(s, "recC41101");
    expect(container.textContent).toContain("La cuenta requiere");
    fetchMock.mockReturnValueOnce(json(200, { ok: true, id: "recCOMPROBANTE001" })).mockImplementation(() => json(200, { ok: true, ...CONTABLE }));
    await elegir(s, "recC42101");
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Guardar")!.click());
    await act(async () => {});
    const patch = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({ cuenta: "recC42101" });
    expect(JSON.parse(String((patch[1] as RequestInit).body))).not.toHaveProperty("categoria");
  });

  it("CC-F6-04d: una Venta de Factura A sin cuenta ni asiento se ve «Sin cuenta · Factura A» y «Falta asiento» (no como vieja); al editar, el aviso de Factura A", async () => {
    montar({ ...CONTABLE, filas: [fila({ contable: contable({ cuenta: null, asiento: null, facturaA: true }) })] });
    const [r] = [...container.querySelectorAll("tbody tr")];
    expect(r.textContent).toContain("Sin cuenta");
    expect(r.textContent).toContain("Factura A");
    expect(r.textContent).toContain("Falta asiento");
    expect(r.textContent).not.toContain("legado");
    await editar("11|2|7|30711111118");
    expect(container.textContent).toContain("Factura A sin asiento: elegí la cuenta y al guardar se registra su asiento.");
  });

  it("con Otros Tributos: aparece el selector de su cuenta", async () => {
    montar({ ...CONTABLE, filas: [fila({ contable: contable({ importes: { total: 131000, iva: 21000, otros: 10000, neto: 100000 } }) })] });
    await editar("11|2|7|30711111118");
    expect(container.textContent).toContain("Cuenta Otros Tributos");
  });
});
