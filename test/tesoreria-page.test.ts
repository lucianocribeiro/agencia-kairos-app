/**
 * CC-F6-06c2: la página de Tesorería (servidor) pasa el Plan de cuentas al formulario de «Nueva operación».
 * Solo Admin: Empleado y Cliente no llegan a leer nada (las rutas de 06c1 siguen en 403, test/cobranzas.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requireAdmin = vi.fn();
const loadTesoreriaCtx = vi.fn();
const listTesoreria = vi.fn();
const cargarCuentasCompras = vi.fn();
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/lib/auth/guards", () => ({ requireAdmin }));
vi.mock("@/lib/tesoreria/server/movimientos", () => ({ loadTesoreriaCtx, listTesoreria }));
vi.mock("@/lib/contabilidad/server/cuentas-compras", () => ({ cargarCuentasCompras }));

const { TesoreriaPage } = await import("@/components/tesoreria/server/tesoreria-page");

const CUENTA = { id: "recCAJAARS0000001", codigo: "1.1.1.01", nombre: "Caja", imputable: true, estado: "Activa", moneda: "ARS", requiereUN: false, requiereProyecto: false, regularizadora: false };

beforeEach(() => {
  vi.clearAllMocks();
  requireAdmin.mockResolvedValue({ rol: "Admin", email: "a@kairos.test" });
  loadTesoreriaCtx.mockResolvedValue({ cuentas: [{ id: "recCUENTA00000001" }] });
  listTesoreria.mockResolvedValue({ ok: true, data: { filas: [] } });
  cargarCuentasCompras.mockResolvedValue([CUENTA]);
});

describe("TesoreriaPage · Plan de cuentas para Nueva operación", () => {
  it("Admin: pasa el Plan (sin la marca Regularizadora) al manager", async () => {
    const el = (await TesoreriaPage()) as { props: { plan: unknown } };
    const { regularizadora: _r, ...sinMarca } = CUENTA;
    void _r;
    expect(el.props.plan).toEqual([sinMarca]);
  });

  it("si el Plan no se puede leer, la Tesorería de siempre sigue y el formulario recibe null", async () => {
    cargarCuentasCompras.mockRejectedValue(new Error("Airtable 503"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const el = (await TesoreriaPage()) as { props: { plan: unknown; initial: unknown } };
    expect(el.props.plan).toBeNull();
    expect(el.props.initial).toEqual({ filas: [] });
  });

  it("Empleado o Cliente: corta en requireAdmin, sin leer nada", async () => {
    requireAdmin.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(TesoreriaPage()).rejects.toThrow("NEXT_REDIRECT");
    expect(cargarCuentasCompras).not.toHaveBeenCalled();
    expect(loadTesoreriaCtx).not.toHaveBeenCalled();
  });
});
