"use client";

import { Download, Eye } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { getApi, query } from "@/components/horas/api";
import { PeriodFilter } from "@/components/horas/period-filter";
import { Button, FormField, InlineMessage, Select } from "@/components/ui";
import { buttonClasses } from "@/components/ui/button";
import { CLASE_POR_DEFECTO, CLASES_FILTRO, DIARIO_MESSAGES, DIARIO_POR_PAGINA, type AsientoVista, type ClaseFiltro, type FiltrosDiario } from "@/lib/contabilidad/diario";
import { formatNumber, isoToDisplayDate } from "@/lib/format";
import type { DateRange } from "@/lib/horas/dates";

import { AsientoPanel } from "./asiento-panel";
import { LineasAsiento } from "./asiento-detalle";

interface Opcion {
  value: string;
  label: string;
}

/** Lo que devuelve GET /api/admin/contabilidad/diario (y la página en el primer render). */
export interface DiarioInicial {
  range: DateRange;
  filtros: FiltrosDiario;
  items: AsientoVista[];
  pagina: number;
  paginas: number;
  cantidad: number;
  opciones: { origenes: readonly string[]; cuentas: Opcion[]; unidades: Opcion[]; proyectos: Opcion[] };
}

interface Filtros {
  origen: string;
  clase: ClaseFiltro;
  cuenta: string;
  un: string;
  proyecto: string;
}

const aFiltros = (f: FiltrosDiario): Filtros => ({ origen: f.origen ?? "", clase: f.clase, cuenta: f.cuenta ?? "", un: f.un ?? "", proyecto: f.proyecto ?? "" });

/** Query de la API y del Excel (iguales): la clase por defecto no viaja. */
const queryDe = (range: DateRange, f: Filtros, pagina?: number) =>
  query({ desde: range.desde, hasta: range.hasta, origen: f.origen, clase: f.clase === CLASE_POR_DEFECTO ? "" : f.clase, cuenta: f.cuenta, un: f.un, proyecto: f.proyecto, pagina: pagina && pagina > 1 ? String(pagina) : "" });

/** Contabilidad › Diario: asientos Vigentes con sus líneas, filtros, páginas de 50, Excel y «Ver asiento». */
export function DiarioManager({ today, initial }: { today: string; initial: DiarioInicial }) {
  const [range, setRange] = useState<DateRange>(initial.range);
  const [filtros, setFiltros] = useState<Filtros>(aFiltros(initial.filtros));
  const [pagina, setPagina] = useState(initial.pagina);
  const [data, setData] = useState<DiarioInicial>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [abierto, setAbierto] = useState<string | null>(null);
  const first = useRef(true);

  const reload = useCallback(async () => {
    setLoading(true);
    const res = await getApi(`/api/admin/contabilidad/diario${queryDe(range, filtros, pagina)}`);
    setLoading(false);
    if (!res.ok) return setError(res.error ?? "No pudimos cargar el Diario.");
    setError(null);
    setData(res.data as unknown as DiarioInicial);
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

  // El Excel baja lo que la pantalla muestra: los filtros de la última respuesta (no los que se están eligiendo).
  const excel = `/api/admin/contabilidad/diario/excel${queryDe(data.range, aFiltros(data.filtros))}`;
  const seleccionado = data.items.find((a) => a.id === abierto) ?? null;
  const desdeN = (data.pagina - 1) * DIARIO_POR_PAGINA + 1;

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight text-strong">Diario</h1>
          <p className="text-sm text-muted">
            Del {isoToDisplayDate(data.range.desde)} al {isoToDisplayDate(data.range.hasta)} · {formatNumber(data.cantidad)} {data.cantidad === 1 ? "asiento" : "asientos"}
          </p>
        </div>
        <a href={excel} className={buttonClasses("primary", "md", "gap-2")} download aria-disabled={loading || undefined}>
          <Download aria-hidden="true" className="size-4" />
          Descargar Excel
        </a>
      </div>

      <section aria-label="Filtros" className="flex flex-col gap-4 rounded-lg border border-line bg-card p-4">
        <PeriodFilter value={range} onChange={(r) => (setRange(r), setPagina(1))} today={today} shortcuts={["mesActual", "mesAnterior", "trimestreActual", "anioActual"]} disabled={loading} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <FormField label="Clase">
            <Select value={filtros.clase} onChange={(e) => setFiltro("clase")(e.target.value)} options={CLASES_FILTRO} disabled={loading} />
          </FormField>
          <FormField label="Origen">
            <Select value={filtros.origen} onChange={(e) => setFiltro("origen")(e.target.value)} placeholder="Todos" options={data.opciones.origenes.map((o) => ({ value: o, label: o }))} disabled={loading} />
          </FormField>
          <FormField label="Cuenta">
            <Select value={filtros.cuenta} onChange={(e) => setFiltro("cuenta")(e.target.value)} placeholder="Todas" options={data.opciones.cuentas} disabled={loading} />
          </FormField>
          <FormField label="UN">
            <Select value={filtros.un} onChange={(e) => setFiltro("un")(e.target.value)} placeholder="Todas" options={data.opciones.unidades} disabled={loading} />
          </FormField>
          <FormField label="Proyecto">
            <Select value={filtros.proyecto} onChange={(e) => setFiltro("proyecto")(e.target.value)} placeholder="Todos" options={data.opciones.proyectos} disabled={loading} />
          </FormField>
        </div>
        {data.filtros.clase === "normal" && <p className="text-xs text-muted">Por defecto se muestran los libros formales: los asientos No documentados (rubro 6) quedan afuera. Elegí «Todas» o «No documentado» en Clase para verlos.</p>}
      </section>

      {error && <InlineMessage tone="danger">{error}</InlineMessage>}

      <div aria-busy={loading} className="flex flex-col gap-4">
        {data.items.length === 0 ? (
          <div className="rounded-lg border border-line bg-card px-4 py-10 text-center text-sm text-muted">{DIARIO_MESSAGES.vacio}</div>
        ) : (
          data.items.map((a) => (
            <article key={a.id} aria-labelledby={`asiento-${a.id}`} className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3 sm:p-4">
              <header className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <h2 id={`asiento-${a.id}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
                    <span className="font-semibold text-strong tabular-nums">{a.numero}</span>
                    <span className="text-text tabular-nums">{isoToDisplayDate(a.fecha)}</span>
                    <span className="text-muted">{a.origen}</span>
                    {a.clase === "No documentado" && <span className="rounded border border-line px-1.5 text-xs text-muted">No documentado</span>}
                  </h2>
                  <p className="break-words text-sm text-text">{a.concepto}</p>
                </div>
                <Button variant="secondary" size="sm" onClick={() => setAbierto(a.id)} className="shrink-0 self-start">
                  <Eye aria-hidden="true" className="size-4" />
                  Ver asiento
                </Button>
              </header>
              {a.incompleto && <InlineMessage tone="danger">{DIARIO_MESSAGES.lineasIncompletas}</InlineMessage>}
              <LineasAsiento asiento={a} />
            </article>
          ))
        )}
      </div>

      {data.paginas > 1 && (
        <nav aria-label="Páginas" className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted">
          <span>
            Asientos {formatNumber(desdeN)} a {formatNumber(desdeN + data.items.length - 1)} de {formatNumber(data.cantidad)}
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

      <AsientoPanel asientoId={abierto} asiento={seleccionado} onClose={() => setAbierto(null)} />
    </div>
  );
}
