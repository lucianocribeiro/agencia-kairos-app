"use client";

import { Pencil, Trash2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { callApi } from "@/components/abm/api";
import { getApi, query } from "@/components/horas/api";
import { PeriodFilter } from "@/components/horas/period-filter";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  FormField,
  InlineMessage,
  Input,
  Select,
  Table,
  TableBody,
  TableCell,
  TableEmpty,
  TableHead,
  TableHeaderCell,
  TableRow,
  useToast,
} from "@/components/ui";
import { MES_ANIO_MESSAGES, MesAnioInput } from "@/components/ui/mes-anio-select";
import { cn } from "@/lib/cn";
import { cuentasCategoriaCompras, cuentasFormaDePago, cuentasOtrosTributosCompras } from "@/lib/contabilidad/compras";
import { ASIGNACIONES, controlEdicionCompra } from "@/lib/contabilidad/compras-importacion";
import { ESTADOS_SALDO_FILTRO, type SaldoDeComprobante } from "@/lib/contabilidad/saldo-comprobante";
import { cuentasCategoriaVentas, cuentasOtrosTributosVentas } from "@/lib/contabilidad/ventas";
import { controlEdicionVenta, etiquetaCuenta } from "@/lib/contabilidad/ventas-importacion";
import { formatCuit } from "@/lib/cuit";
import { formatNumber } from "@/lib/format";
import { displayDate, displayMonth, type DateRange } from "@/lib/horas/dates";
import { COLUMNS, KIND_LABEL, type Kind } from "@/lib/ventas-compras/columns";
import { CONTROL_FILTROS, SIN_ASIGNACION, SIN_PROYECTO, type FilaListado, type Totales } from "@/lib/ventas-compras/listado";
import { MENSAJES } from "@/lib/ventas-compras/rules";
import { OBSERVACIONES_MAX, type Contexto, type Ref } from "@/lib/ventas-compras/types";

export interface ListadoInicial {
  range: DateRange;
  filas: FilaListado[];
  cantidad: number;
  pagina: number;
  paginas: number;
  totales: Totales;
  opciones: { contrapartes: Ref[]; contexto: Contexto };
  /** CC-F6-06b: por qué no hay Saldo pendiente, o null. */
  avisoSaldos?: string | null;
}

interface Filtros {
  mesDesde: string;
  mesHasta: string;
  contraparte: string;
  proyecto: string;
  categoria: string;
  control: string;
  /** Solo Compras. */
  asignacion: string;
  estado: string;
}
const SIN_FILTROS: Filtros = { mesDesde: "", mesHasta: "", contraparte: "", proyecto: "", categoria: "", control: "", asignacion: "", estado: "" };

/**
 * `mesDevengado`: "AAAA-MM", "" (vacío = mes de la Fecha) o null (mes o año sin elegir: no se guarda).
 * `cuenta` / `cuentaOt` (Ventas CC-F6-04c, Compras CC-F6-05c) y `formaDePago`: IDs del Plan de cuentas
 * ("" = sin cuenta). `proveedor` y `asignacion`: solo Compras.
 */
type Form = {
  mesDevengado: string | null;
  proyecto: string;
  unidadNegocio: string;
  categoria: string;
  socio: string;
  observaciones: string;
  cuenta: string;
  cuentaOt: string;
  formaDePago: string;
  proveedor: string;
  asignacion: string;
};

/** Compras: estas claves se mandan solo si se cambiaron (lo que no se toca queda como está en la base). */
const SOLO_SI_CAMBIAN = ["cuenta", "cuentaOt", "formaDePago", "proveedor", "asignacion"] as const;

/** El formulario como se abre: lo guardado. La Asignación vacía muestra la que corresponde a «Imputar a socio», si es SK o LR. */
function formInicial(row: FilaListado, ctx: Contexto): Form {
  const c = row.contableCompra;
  const socios = ctx.contableCompras?.sociosAsignacion;
  const delSocio = row.guardado.socio ? (["SK", "LR"] as const).find((k) => socios?.[k] === row.guardado.socio) : undefined;
  return {
    ...row.guardado,
    cuenta: row.contable?.cuenta ?? c?.cuenta ?? "",
    cuentaOt: row.contable?.cuentaOt ?? c?.cuentaOt ?? "",
    formaDePago: c?.formaDePago ?? "",
    proveedor: c ? (row.contraparte?.id ?? "") : "",
    asignacion: c?.asignacion ?? delSocio ?? "",
  };
}

/** Lo que se manda al guardar. Ventas: sin la Categoría vieja (legado). Compras: sin la Categoría vieja ni el socio. */
function cuerpo(kind: Kind, form: Form, inicial: Form): Record<string, unknown> {
  const { formaDePago, proveedor, asignacion, ...resto } = form;
  if (kind === "ventas") return { ...resto, socio: undefined, categoria: undefined };
  const body: Record<string, unknown> = { mesDevengado: form.mesDevengado, proyecto: form.proyecto, unidadNegocio: form.unidadNegocio, observaciones: form.observaciones };
  const nuevos = { cuenta: form.cuenta, cuentaOt: form.cuentaOt, formaDePago, proveedor, asignacion };
  for (const k of SOLO_SI_CAMBIAN) if (form[k] !== inicial[k]) body[k] = nuevos[k];
  return body;
}

const pesos = (cents: number) => formatNumber(cents / 100, { decimals: 2 });

/** «Saldo pendiente» en la moneda del comprobante, con su estado y el motivo si no hay saldo (CC-F6-06b). */
function SaldoCelda({ saldo }: { saldo?: SaldoDeComprobante }) {
  if (!saldo) return "—";
  const detalle = [saldo.estado, saldo.nota].filter(Boolean).join(" · ");
  return (
    <>
      <span className="tabular-nums">{saldo.saldo === null ? "—" : `${saldo.moneda === "USD" ? "USD" : "$"} ${pesos(saldo.saldo)}`}</span>
      {detalle && <span className="block text-xs text-muted">{detalle}</span>}
    </>
  );
}
const num = (v: unknown) => (typeof v === "number" ? formatNumber(v, { maxDecimals: 4 }) : String(v ?? ""));

/** Ventas › Comprobantes / Compras › Comprobantes: lista con filtros y totales, edición y borrado. */
export function ComprobantesManager({ kind, today, initial }: { kind: Kind; today: string; initial: ListadoInicial }) {
  const toast = useToast();
  const label = KIND_LABEL[kind];
  const [range, setRange] = useState<DateRange>(initial.range);
  const [filtros, setFiltros] = useState<Filtros>(SIN_FILTROS);
  const [pagina, setPagina] = useState(1);
  const [data, setData] = useState<ListadoInicial>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<FilaListado | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<FilaListado | null>(null);
  const first = useRef(true);

  const reload = useCallback(async () => {
    setLoading(true);
    const res = await getApi(`/api/admin/comprobantes/${kind}${query({ desde: range.desde, hasta: range.hasta, ...filtros, pagina: String(pagina) })}`);
    setLoading(false);
    if (!res.ok) return setError(res.error ?? "No pudimos cargar la lista.");
    setError(null);
    setData(res.data as unknown as ListadoInicial);
  }, [kind, range, filtros, pagina]);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void reload();
  }, [reload]);

  const ctx = data.opciones.contexto;
  const setFiltro = (key: keyof Filtros) => (value: string) => {
    setFiltros((f) => ({ ...f, [key]: value }));
    setPagina(1);
  };

  function open(row: FilaListado) {
    setEditing(row);
    setForm(formInicial(row, data.opciones.contexto));
    setFormError(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editing || !form) return;
    if (form.mesDevengado === null) return setFormError(MES_ANIO_MESSAGES.incompleto);
    setSaving(true);
    const body = cuerpo(kind, form, formInicial(editing, data.opciones.contexto));
    const res = await callApi("PATCH", `/api/admin/comprobantes/${kind}/${editing.id}`, body);
    setSaving(false);
    if (!res.ok) return setFormError(res.error ?? "No se pudo guardar.");
    toast.success("Cambios guardados.");
    setEditing(null);
    setForm(null);
    void reload();
  }

  async function remove() {
    if (!deleting) return;
    setSaving(true);
    const res = await callApi("DELETE", `/api/admin/comprobantes/${kind}/${deleting.id}`);
    setSaving(false);
    const row = deleting;
    setDeleting(null);
    if (!res.ok) return setError(res.error ?? "No se pudo borrar.");
    toast.success(`Comprobante ${row.clave} borrado.`);
    if (editing?.id === row.id) setEditing(null);
    void reload();
  }

  const tipoCat = kind === "ventas" ? "Ingreso" : "Gasto";
  const categoriaOpts = ctx.categorias.filter((c) => c.tipo === tipoCat).map((c) => ({ value: c.id, label: c.nombre }));
  const proyectoOpts = (keep: string) => ctx.proyectos.filter((p) => p.activo || p.id === keep).map((p) => ({ value: p.id, label: p.activo ? p.codigo : `${p.codigo} (no activo)` }));
  const unidadOpts = ctx.unidades.map((u) => ({ value: u.id, label: u.nombre }));
  const proveedorOpts = data.opciones.contrapartes.map((c) => ({ value: c.id, label: c.nombre }));
  // Cuentas «código nombre» del Plan (solo las permitidas, más la guardada si ya no lo es). Ventas CC-F6-04c;
  // Compras CC-F6-05c, con las cuentas de `cargarCuentasCompras`.
  const planCompras = ctx.contableCompras?.plan ?? [];
  const plan = kind === "ventas" ? (ctx.contable?.plan ?? []) : planCompras;
  const cuentaLabel = (id: string | null) => {
    if (!id) return null;
    const c = plan.find((x) => x.id === id);
    return c ? etiquetaCuenta(c) : "(cuenta inexistente)";
  };
  const conGuardada = (opts: { value: string; label: string }[], guardada: string | null | undefined) =>
    guardada && !opts.some((o) => o.value === guardada) ? [...opts, { value: guardada, label: `${cuentaLabel(guardada)} (no permitida)` }] : opts;
  const opciones = (cuentas: readonly { id: string; codigo: string; nombre: string }[]) => cuentas.map((c) => ({ value: c.id, label: etiquetaCuenta(c) }));
  const cuentaOpts = opciones(kind === "ventas" ? cuentasCategoriaVentas(ctx.contable?.plan ?? []) : cuentasCategoriaCompras(planCompras));
  const cuentaOtOpts = opciones(kind === "ventas" ? cuentasOtrosTributosVentas(ctx.contable?.plan ?? []) : cuentasOtrosTributosCompras(planCompras));
  const formaDePagoOpts = opciones(cuentasFormaDePago(planCompras));
  const controlEdicion = !form
    ? null
    : kind === "ventas" && editing?.contable
      ? controlEdicionVenta(editing.datos, editing.contable, { proyecto: form.proyecto, unidadNegocio: form.unidadNegocio, cuenta: form.cuenta, cuentaOt: form.cuentaOt }, ctx)
      : kind === "compras" && editing?.contableCompra
        ? controlEdicionCompra(editing.datos, editing.contableCompra, form, ctx)
        : null;
  const compra = editing?.contableCompra;
  const t = data.totales;
  const colSpan = kind === "ventas" ? 18 : 20;

  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight text-strong">{label.titulo}</h1>
        <nav aria-label={`Importar ${label.titulo.toLowerCase()}`} className="flex flex-wrap items-center gap-4">
          <Link href={`/${kind}/importar`} className="text-sm text-accent-text hover:underline">
            Subir Excel de ARCA
          </Link>
          <Link href={`/${kind}/importar?origen=arca`} className="text-sm text-accent-text hover:underline">
            Sincronizar con ARCA
          </Link>
        </nav>
      </header>

      {editing && form && (
        <Card>
          <CardHeader>
            <CardTitle>
              {String(editing.datos.tipo ?? "")} {String(editing.datos.puntoVenta ?? "")}-{String(editing.datos.numeroDesde ?? "")}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={save} noValidate className="flex flex-col gap-5">
              {formError && <InlineMessage tone="danger">{formError}</InlineMessage>}
              {(editing.saldo?.cantidadAplicaciones ?? 0) > 0 && (
                <InlineMessage tone="info" title="Tiene aplicaciones">
                  {kind === "ventas"
                    ? "Con cobranzas aplicadas no se puede borrar ni cambiar el Cliente (ni un Proyecto de otro cliente)."
                    : "Con pagos aplicados no se puede borrar ni cambiar el Proveedor o la Forma de pago."}
                </InlineMessage>
              )}
              <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-xs text-muted">Clave ARCA</dt>
                  <dd className="tabular-nums">{editing.clave}</dd>
                </div>
                {COLUMNS[kind].map((c) => (
                  <div key={c.key}>
                    <dt className="text-xs text-muted">{c.header}</dt>
                    <dd className="tabular-nums">{c.type === "fecha" ? displayDate(String(editing.datos[c.key] ?? "")) : num(editing.datos[c.key]) || "—"}</dd>
                  </div>
                ))}
              </dl>
              <div className="grid gap-4 md:grid-cols-3">
                {kind === "compras" && (
                  <FormField label="Proveedor">
                    <Select value={form.proveedor} onChange={(e) => setForm({ ...form, proveedor: e.target.value })} placeholder="Sin proveedor" options={proveedorOpts} disabled={saving} />
                  </FormField>
                )}
                <FormField label="Mes devengado" hint={`Vacío: ${displayMonth(String(editing.datos.fecha ?? ""))} (mes de la Fecha).`}>
                  <MesAnioInput label="Mes devengado" value={form.mesDevengado} onChange={(v) => setForm({ ...form, mesDevengado: v })} disabled={saving} />
                </FormField>
                <FormField label="Proyecto">
                  <Select value={form.proyecto} onChange={(e) => setForm({ ...form, proyecto: e.target.value })} placeholder="Sin proyecto" options={proyectoOpts(editing.guardado.proyecto)} disabled={saving} />
                </FormField>
                <FormField label="Unidad de negocio" hint="Vacío: la del proyecto.">
                  <Select value={form.unidadNegocio} onChange={(e) => setForm({ ...form, unidadNegocio: e.target.value })} placeholder="La del proyecto" options={unidadOpts} disabled={saving} />
                </FormField>
                {kind === "ventas" ? (
                  <>
                    <FormField
                      label="Categoría (cuenta)"
                      hint={
                        editing.contable?.cuenta
                          ? "Si cambiás la cuenta, el Proyecto, la UN o el Cliente, al guardar se regenera el asiento."
                          : editing.contable?.facturaA
                            ? "Factura A sin asiento: elegí la cuenta y al guardar se registra su asiento."
                            : "Venta vieja sin asiento: si elegís una cuenta, al guardar se registra su asiento."
                      }
                    >
                      <Select
                        value={form.cuenta}
                        onChange={(e) => setForm({ ...form, cuenta: e.target.value })}
                        placeholder={editing.contable?.cuenta ? "Elegí una cuenta" : "Sin cuenta (sin asiento)"}
                        options={conGuardada(cuentaOpts, editing.contable?.cuenta)}
                        disabled={saving}
                      />
                    </FormField>
                    {editing.contable && editing.contable.importes.otros !== 0 && (
                      <FormField label="Cuenta Otros Tributos">
                        <Select
                          value={form.cuentaOt}
                          onChange={(e) => setForm({ ...form, cuentaOt: e.target.value })}
                          placeholder="Elegí una cuenta"
                          options={conGuardada(cuentaOtOpts, editing.contable.cuentaOt)}
                          disabled={saving}
                        />
                      </FormField>
                    )}
                    <FormField label="Categoría (legado)" hint="La categoría anterior a las cuentas contables. Solo lectura.">
                      <p className="py-2 text-sm text-muted">{editing.categoria?.nombre ?? "—"}</p>
                    </FormField>
                  </>
                ) : (
                  <>
                    <FormField
                      label="Categoría (cuenta)"
                      hint={
                        compra?.cuenta
                          ? "Si cambiás las cuentas, la Forma de pago, el Proveedor, el Proyecto o la UN, al guardar se regenera el asiento."
                          : "Compra vieja sin asiento: si elegís una cuenta y la Forma de pago, al guardar se registra su asiento."
                      }
                    >
                      <Select
                        value={form.cuenta}
                        onChange={(e) => setForm({ ...form, cuenta: e.target.value })}
                        placeholder={compra?.cuenta ? "Elegí una cuenta" : "Sin cuenta (sin asiento)"}
                        options={conGuardada(cuentaOpts, compra?.cuenta)}
                        disabled={saving}
                      />
                    </FormField>
                    <FormField label="Forma de pago">
                      <Select
                        value={form.formaDePago}
                        onChange={(e) => setForm({ ...form, formaDePago: e.target.value })}
                        placeholder="Elegí una forma de pago"
                        options={conGuardada(formaDePagoOpts, compra?.formaDePago)}
                        disabled={saving}
                      />
                    </FormField>
                    {compra && compra.importes.otros !== 0 && (
                      <FormField label="Cuenta Otros Tributos">
                        <Select
                          value={form.cuentaOt}
                          onChange={(e) => setForm({ ...form, cuentaOt: e.target.value })}
                          placeholder="Elegí una cuenta"
                          options={conGuardada(cuentaOtOpts, compra.cuentaOt)}
                          disabled={saving}
                        />
                      </FormField>
                    )}
                    <FormField label="Asignación" hint="No cambia el asiento.">
                      <Select
                        value={form.asignacion}
                        onChange={(e) => setForm({ ...form, asignacion: e.target.value })}
                        placeholder={compra?.asignacion ? undefined : "Sin asignación"}
                        options={ASIGNACIONES.map((a) => ({ value: a, label: a }))}
                        disabled={saving}
                      />
                    </FormField>
                    <FormField label="Categoría (legado)" hint="La categoría anterior a las cuentas contables. Solo lectura.">
                      <p className="py-2 text-sm text-muted">{editing.categoria?.nombre ?? "—"}</p>
                    </FormField>
                  </>
                )}
                <FormField label="Observaciones" className="md:col-span-3">
                  <Input value={form.observaciones} maxLength={OBSERVACIONES_MAX} onChange={(e) => setForm({ ...form, observaciones: e.target.value })} disabled={saving} />
                </FormField>
              </div>
              {controlEdicion && (
                <InlineMessage tone={controlEdicion.ok ? "success" : "danger"} title="Control del asiento">
                  {controlEdicion.ok ? "OK: el asiento se puede registrar." : controlEdicion.control}
                </InlineMessage>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={saving}>
                  {saving ? "Guardando…" : "Guardar"}
                </Button>
                <Button variant="secondary" onClick={() => setEditing(null)} disabled={saving}>
                  Cancelar
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      <section aria-label="Filtros" className="flex flex-col gap-3">
        <PeriodFilter value={range} onChange={(r) => (setRange(r), setPagina(1))} today={today} shortcuts={["mesActual", "mesAnterior", "trimestreActual", "anioActual"]} disabled={loading} />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 2xl:grid-cols-6">
          <FormField label="Devengado desde">
            <MesAnioInput label="Devengado desde" value={filtros.mesDesde} onChange={(v) => v !== null && setFiltro("mesDesde")(v)} />
          </FormField>
          <FormField label="Devengado hasta">
            <MesAnioInput label="Devengado hasta" value={filtros.mesHasta} onChange={(v) => v !== null && setFiltro("mesHasta")(v)} />
          </FormField>
          <FormField label={kind === "ventas" ? "Cliente" : "Proveedor"}>
            <Select value={filtros.contraparte} onChange={(e) => setFiltro("contraparte")(e.target.value)} placeholder="Todos" options={data.opciones.contrapartes.map((c) => ({ value: c.id, label: c.nombre }))} />
          </FormField>
          <FormField label="Proyecto">
            <Select value={filtros.proyecto} onChange={(e) => setFiltro("proyecto")(e.target.value)} placeholder="Todos">
              <option value={SIN_PROYECTO}>Sin proyecto</option>
              {ctx.proyectos.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.codigo}
                </option>
              ))}
            </Select>
          </FormField>
          <FormField label="Categoría">
            <Select value={filtros.categoria} onChange={(e) => setFiltro("categoria")(e.target.value)} placeholder="Todas" options={categoriaOpts} />
          </FormField>
          {kind === "compras" && (
            <FormField label="Asignación">
              <Select
                value={filtros.asignacion}
                onChange={(e) => setFiltro("asignacion")(e.target.value)}
                placeholder="Todas"
                options={[...ASIGNACIONES.map((a) => ({ value: a as string, label: a as string })), { value: SIN_ASIGNACION, label: "Sin asignación" }]}
              />
            </FormField>
          )}
          <FormField label="Estado">
            <Select value={filtros.estado} onChange={(e) => setFiltro("estado")(e.target.value)} placeholder="Todas" options={ESTADOS_SALDO_FILTRO.map((e) => ({ value: e.value, label: e.label }))} />
          </FormField>
          <FormField label="Control">
            <Select value={filtros.control} onChange={(e) => setFiltro("control")(e.target.value)} placeholder="Todos" options={CONTROL_FILTROS[kind]} />
          </FormField>
        </div>
      </section>

      {error && <InlineMessage tone="danger">{error}</InlineMessage>}
      {data.avisoSaldos && <InlineMessage tone="danger">{data.avisoSaldos}</InlineMessage>}

      <dl className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5" aria-live="polite">
        {[
          ["Total $", t.total],
          ["IVA $", t.iva],
          ["Neto $", t.neto],
          ...(kind === "compras"
            ? ([
                ["Impacto en resultados $", t.impacto],
                ["A cuenta del socio $", t.cuentaSocio],
              ] as const)
            : []),
        ].map(([name, value]) => (
          <div key={name} className="rounded-lg border border-line bg-card px-4 py-3">
            <dt className="text-xs text-muted">{name}</dt>
            <dd className="text-lg font-semibold text-strong tabular-nums">{pesos(value as number)}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted">
        {data.cantidad} comprobantes · totales de todo el conjunto filtrado
      </p>

      <Table aria-busy={loading}>
        <TableHead>
          <tr>
            <TableHeaderCell>Fecha</TableHeaderCell>
            <TableHeaderCell>Tipo</TableHeaderCell>
            <TableHeaderCell>PV-Número</TableHeaderCell>
            <TableHeaderCell>{kind === "ventas" ? "Cliente" : "Proveedor"}</TableHeaderCell>
            <TableHeaderCell>Denominación</TableHeaderCell>
            <TableHeaderCell>Moneda</TableHeaderCell>
            <TableHeaderCell className="text-right">Total $</TableHeaderCell>
            <TableHeaderCell className="text-right">IVA $</TableHeaderCell>
            <TableHeaderCell className="text-right">Neto $</TableHeaderCell>
            <TableHeaderCell className="text-right">Saldo pendiente</TableHeaderCell>
            {kind === "compras" && <TableHeaderCell className="text-right">Impacto $</TableHeaderCell>}
            {kind === "compras" && <TableHeaderCell className="text-right">A cuenta socio $</TableHeaderCell>}
            <TableHeaderCell>Mes devengado</TableHeaderCell>
            <TableHeaderCell>Proyecto</TableHeaderCell>
            <TableHeaderCell>UN</TableHeaderCell>
            <TableHeaderCell>Categoría</TableHeaderCell>
            {kind === "compras" && <TableHeaderCell>Forma de pago</TableHeaderCell>}
            {kind === "compras" && <TableHeaderCell>Asignación</TableHeaderCell>}
            <TableHeaderCell>Control</TableHeaderCell>
            <TableHeaderCell>Asiento</TableHeaderCell>
            <TableHeaderCell>
              <span className="sr-only">Acciones</span>
            </TableHeaderCell>
          </tr>
        </TableHead>
        <TableBody>
          {data.filas.length === 0 ? (
            <TableEmpty colSpan={colSpan + 1}>No hay comprobantes con esos filtros.</TableEmpty>
          ) : (
            data.filas.map((r) => {
              const observado = r.control !== MENSAJES.ok;
              const d = r.datos;
              return (
                <TableRow key={r.id} className={cn(observado && "bg-surface/60 text-muted")} data-control={observado ? "observado" : "ok"}>
                  <TableCell className="whitespace-nowrap">{displayDate(String(d.fecha ?? ""))}</TableCell>
                  <TableCell className="whitespace-nowrap">{String(d.tipo ?? "")}</TableCell>
                  <TableCell className="whitespace-nowrap tabular-nums">
                    {String(d.puntoVenta ?? "")}-{String(d.numeroDesde ?? "")}
                  </TableCell>
                  <TableCell className="min-w-40">{r.contraparte?.nombre ?? <span className="italic">{kind === "ventas" ? MENSAJES.sinCliente : "—"}</span>}</TableCell>
                  <TableCell className="min-w-48">
                    {String(kind === "ventas" ? (d.denominacionReceptor ?? "") : (d.denominacionEmisor ?? ""))}
                    <span className="block text-xs text-muted tabular-nums">{formatCuit(String(kind === "ventas" ? (d.nroDocReceptor ?? "") : (d.nroDocEmisor ?? "")))}</span>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {String(d.moneda ?? "") || "$"}
                    {typeof d.tipoCambio === "number" && d.tipoCambio > 0 && <span className="block text-xs text-muted">TC {num(d.tipoCambio)}</span>}
                  </TableCell>
                  <TableCell numeric>{pesos(r.importes.total)}</TableCell>
                  <TableCell numeric>{pesos(r.importes.iva)}</TableCell>
                  <TableCell numeric>{pesos(r.importes.neto)}</TableCell>
                  <TableCell numeric className="whitespace-nowrap">
                    <SaldoCelda saldo={r.saldo} />
                  </TableCell>
                  {kind === "compras" && <TableCell numeric>{pesos(r.importes.impacto)}</TableCell>}
                  {kind === "compras" && <TableCell numeric>{pesos(r.importes.cuentaSocio)}</TableCell>}
                  <TableCell className="whitespace-nowrap tabular-nums">{displayMonth(r.mesDevengado)}</TableCell>
                  <TableCell className="whitespace-nowrap">{r.proyecto?.codigo ?? "—"}</TableCell>
                  <TableCell>{r.unidadNegocio?.nombre ?? "—"}</TableCell>
                  <TableCell className="min-w-40">
                    {r.contable?.cuenta || r.contableCompra?.cuenta ? (
                      cuentaLabel(r.contable?.cuenta ?? r.contableCompra!.cuenta)
                    ) : kind === "ventas" && r.contable?.facturaA ? (
                      <>
                        <span className="italic">Sin cuenta</span>
                        <span className="block text-xs text-muted">Factura A</span>
                      </>
                    ) : (
                      <>
                        {r.categoria?.nombre ?? "—"}
                        <span className="block text-xs text-muted">legado</span>
                      </>
                    )}
                  </TableCell>
                  {kind === "compras" && <TableCell className="min-w-40">{cuentaLabel(r.contableCompra?.formaDePago ?? null) ?? "—"}</TableCell>}
                  {kind === "compras" && <TableCell className="whitespace-nowrap">{r.contableCompra?.asignacion ?? "—"}</TableCell>}
                  <TableCell className={cn("min-w-40", observado && "italic")}>{r.control}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {r.contable?.asiento || r.contableCompra?.asiento ? (
                      <Link href={`/contabilidad/diario/${r.contable?.asiento ?? r.contableCompra?.asiento}`} className="text-accent-text hover:underline" aria-label={`Ver asiento de ${r.clave}`}>
                        Ver asiento
                      </Link>
                    ) : r.contable?.cuenta || r.contable?.facturaA || r.contableCompra?.cuenta ? (
                      <span className="italic">Falta asiento</span>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right">
                    <Button variant="ghost" size="sm" aria-label={`Editar ${r.clave}`} onClick={() => open(r)}>
                      <Pencil aria-hidden="true" className="size-4" />
                    </Button>
                    <Button variant="ghost" size="sm" aria-label={`Borrar ${r.clave}`} onClick={() => setDeleting(r)}>
                      <Trash2 aria-hidden="true" className="size-4" />
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })
          )}
        </TableBody>
      </Table>

      {data.paginas > 1 && (
        <nav aria-label="Páginas" className="flex items-center gap-3 text-sm">
          <Button variant="secondary" size="sm" disabled={loading || data.pagina <= 1} onClick={() => setPagina(data.pagina - 1)}>
            Anterior
          </Button>
          <span className="text-muted">
            Página {data.pagina} de {data.paginas}
          </span>
          <Button variant="secondary" size="sm" disabled={loading || data.pagina >= data.paginas} onClick={() => setPagina(data.pagina + 1)}>
            Siguiente
          </Button>
        </nav>
      )}

      <ConfirmDialog open={!!deleting} title="¿Borrar este comprobante?" confirmLabel="Sí, borrar" busy={saving} busyLabel="Borrando…" onConfirm={remove} onCancel={() => setDeleting(null)}>
        {deleting && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt>Clave ARCA</dt>
            <dd className="text-text tabular-nums">{deleting.clave}</dd>
            <dt>Fecha</dt>
            <dd className="text-text">{displayDate(String(deleting.datos.fecha ?? ""))}</dd>
            <dt>Denominación</dt>
            <dd className="text-text">{String(kind === "ventas" ? (deleting.datos.denominacionReceptor ?? "") : (deleting.datos.denominacionEmisor ?? ""))}</dd>
            <dt>Total $</dt>
            <dd className="text-text tabular-nums">{pesos(deleting.importes.total)}</dd>
          </dl>
        )}
        <p className="mt-3">No se puede deshacer. Si volvés a importar el archivo, vuelve como Nueva.</p>
      </ConfirmDialog>
    </div>
  );
}
