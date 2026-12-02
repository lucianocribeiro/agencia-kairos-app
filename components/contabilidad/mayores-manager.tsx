"use client";

import { Download } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { getApi, query } from "@/components/horas/api";
import { PeriodFilter } from "@/components/horas/period-filter";
import { Button, FormField, InlineMessage, Select } from "@/components/ui";
import { buttonClasses } from "@/components/ui/button";
import { CLASE_POR_DEFECTO, CLASES_FILTRO, type ClaseFiltro } from "@/lib/contabilidad/diario";
import { MAYOR_POR_PAGINA, MAYORES_MESSAGES, type FiltrosMayor } from "@/lib/contabilidad/mayores";
import type { ColumnaReporte, FilaReporte } from "@/lib/contabilidad/saldos";
import { formatNumber, isoToDisplayDate } from "@/lib/format";
import type { DateRange } from "@/lib/horas/dates";

import { AsientoPanel } from "./asiento-panel";
import { TablaReporte } from "./tabla-reporte";

interface Opcion {
  value: string;
  label: string;
}

/** Lo que devuelve GET /api/admin/contabilidad/mayores (y la página en el primer render). */
export interface MayorInicial {
  range: DateRange;
  filtros: FiltrosMayor;
  cuenta: { id: string; codigo: string; label: string; titulo: boolean; usd: boolean; naturaleza: string } | null;
  columnas: ColumnaReporte[];
  primera: FilaReporte | null;
  movimientos: FilaReporte[];
  total: FilaReporte | null;
  pagina: number;
  paginas: number;
  cantidad: number;
  avisos: string[];
  opciones: { cuentas: Opcion[]; unidades: Opcion[]; proyectos: Opcion[]; clientes: Opcion[]; proveedores: Opcion[] };
}

interface Filtros {
  cuenta: string;
  clase: ClaseFiltro;
  un: string;
  proyecto: string;
  cliente: string;
  proveedor: string;
}

const aFiltros = (f: FiltrosMayor): Filtros => ({ cuenta: f.cuenta ?? "", clase: f.clase, un: f.un ?? "", proyecto: f.proyecto ?? "", cliente: f.cliente ?? "", proveedor: f.proveedor ?? "" });

/** Query de la API y del Excel (iguales): la clase por defecto no viaja. */
export const queryMayorDe = (range: DateRange, f: Filtros, pagina?: number) =>
  query({
    cuenta: f.cuenta,
    desde: range.desde,
    hasta: range.hasta,
    clase: f.clase === CLASE_POR_DEFECTO ? "" : f.clase,
    un: f.un,
    proyecto: f.proyecto,
    cliente: f.cliente,
    proveedor: f.proveedor,
    pagina: pagina && pagina > 1 ? String(pagina) : "",
  });

/** Contabilidad › Mayores: una cuenta (o título), saldo anterior, movimientos con saldo acumulado, totales, Excel y «Ver asiento». */
export function MayoresManager({ today, initial }: { today: string; initial: MayorInicial }) {
  const [range, setRange] = useState<DateRange>(initial.range);
  const [filtros, setFiltros] = useState<Filtros>(aFiltros(initial.filtros));
  const [pagina, setPagina] = useState(initial.pagina);
  const [data, setData] = useState<MayorInicial>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [abierto, setAbierto] = useState<string | null>(null);
  const first = useRef(true);

  const reload = useCallback(async () => {
    setLoading(true);
    const res = await getApi(`/api/admin/contabilidad/mayores${queryMayorDe(range, filtros, pagina)}`);
    setLoading(false);
    if (!res.ok) return setError(res.error ?? "No pudimos cargar el Mayor.");
    setError(null);
    setData(res.data as unknown as MayorInicial);
  }, [range, filtros, pagina]);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void reload();
  }, [reload]);

  const setFiltro = (key: keyof Filtros) => (value: string) => {
    setFiltros((f) => ({ ...f, [key]: value }));
    setPagina(1);
  };

  // El Excel baja lo que la pantalla muestra: los filtros de la última respuesta.
  const excel = `/api/admin/contabilidad/mayores/excel${queryMayorDe(data.range, aFiltros(data.filtros))}`;
  const desdeN = (data.pagina - 1) * MAYOR_POR_PAGINA + 1;
  const filas = data.primera && data.total ? [data.primera, ...data.movimientos, data.total] : [];

  return (
    <div className="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight text-strong">Mayores</h1>
          <p className="text-sm text-muted">
            {data.cuenta ? `${data.cuenta.label}${data.cuenta.titulo ? " (título: todas sus cuentas)" : ""} · ` : ""}
            Del {isoToDisplayDate(data.range.desde)} al {isoToDisplayDate(data.range.hasta)}
            {data.cuenta ? ` · ${formatNumber(data.cantidad)} ${data.cantidad === 1 ? "movimiento" : "movimientos"}` : ""}
          </p>
        </div>
        {data.cuenta && (
          <a href={excel} className={buttonClasses("primary", "md", "gap-2")} download aria-disabled={loading || undefined}>
            <Download aria-hidden="true" className="size-4" />
            Descargar Excel
          </a>
        )}
      </div>

      <section aria-label="Filtros" className="flex flex-col gap-4 rounded-lg border border-line bg-card p-4">
        <FormField label="Cuenta">
          <Select value={filtros.cuenta} onChange={(e) => setFiltro("cuenta")(e.target.value)} placeholder="Elegí una cuenta" options={data.opciones.cuentas} disabled={loading} />
        </FormField>
        <PeriodFilter value={range} onChange={(r) => (setRange(r), setPagina(1))} today={today} shortcuts={["mesActual", "mesAnterior", "trimestreActual", "anioActual"]} disabled={loading} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <FormField label="Clase">
            <Select value={filtros.clase} onChange={(e) => setFiltro("clase")(e.target.value)} options={CLASES_FILTRO} disabled={loading} />
          </FormField>
          <FormField label="UN">
            <Select value={filtros.un} onChange={(e) => setFiltro("un")(e.target.value)} placeholder="Todas" options={data.opciones.unidades} disabled={loading} />
          </FormField>
          <FormField label="Proyecto">
            <Select value={filtros.proyecto} onChange={(e) => setFiltro("proyecto")(e.target.value)} placeholder="Todos" options={data.opciones.proyectos} disabled={loading} />
          </FormField>
          <FormField label="Cliente">
            <Select value={filtros.cliente} onChange={(e) => setFiltro("cliente")(e.target.value)} placeholder="Todos" options={data.opciones.clientes} disabled={loading} />
          </FormField>
          <FormField label="Proveedor">
            <Select value={filtros.proveedor} onChange={(e) => setFiltro("proveedor")(e.target.value)} placeholder="Todos" options={data.opciones.proveedores} disabled={loading} />
          </FormField>
        </div>
      </section>

      {error && <InlineMessage tone="danger">{error}</InlineMessage>}
      {data.avisos.map((a) => (
        <InlineMessage key={a} tone="info">
          {a}
        </InlineMessage>
      ))}

      <div aria-busy={loading} className="flex flex-col gap-4">
        {!data.cuenta ? (
          <div className="rounded-lg border border-line bg-card px-4 py-10 text-center text-sm text-muted">{MAYORES_MESSAGES.sinCuenta}</div>
        ) : (
          <>
            <TablaReporte columnas={data.columnas} filas={filas} onVerAsiento={setAbierto} caption={`Mayor de ${data.cuenta.label}`} />
            {data.cantidad === 0 && <p className="text-center text-sm text-muted">{MAYORES_MESSAGES.vacio}</p>}
          </>
        )}
      </div>

      {data.cuenta && data.paginas > 1 && (
        <nav aria-label="Páginas" className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted">
          <span>
            Movimientos {formatNumber(desdeN)} a {formatNumber(desdeN + data.movimientos.length - 1)} de {formatNumber(data.cantidad)}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" disabled={loading || data.pagina <= 1} onClick={() => setPagina(data.pagina - 1)}>
              Anterior
            </Button>
            <span>
              Página {data.pagina} de {data.paginas}
            </span>
            <Button variant="secondary" size="sm" disabled={loading || data.pagina >= data.paginas} onClick={() => setPagina(data.pagina + 1)}>
              Siguiente
            </Button>
          </div>
        </nav>
      )}

      <AsientoPanel asientoId={abierto} onClose={() => setAbierto(null)} />
    </div>
  );
}
