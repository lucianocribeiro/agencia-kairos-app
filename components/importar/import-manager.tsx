"use client";

import { RefreshCw, Upload } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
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
} from "@/components/ui";
import { MES_ANIO_MESSAGES, MesAnioInput } from "@/components/ui/mes-anio-select";
import { cn } from "@/lib/cn";
import { cuentasCategoriaCompras, cuentasFormaDePago, cuentasOtrosTributosCompras } from "@/lib/contabilidad/compras";
import { ASIGNACIONES, controlCompra, cuentasDeFilaCompra, edicionesEfectivasCompra } from "@/lib/contabilidad/compras-importacion";
import { cuentasCategoriaVentas, cuentasOtrosTributosVentas } from "@/lib/contabilidad/ventas";
import { controlVenta, cuentasDeFila, edicionesEfectivas, etiquetaCuenta } from "@/lib/contabilidad/ventas-importacion";
import { formatCuit } from "@/lib/cuit";
import { formatNumber } from "@/lib/format";
import { displayDate, todayInBuenosAires } from "@/lib/horas/dates";
import { KIND_LABEL, type Kind } from "@/lib/ventas-compras/columns";
import { evaluar, MENSAJES } from "@/lib/ventas-compras/rules";
import { confirmarEnTandas, progresoTexto, TANDA_MAX, tandaRevertida, type ProgresoTanda, type ResultadoTanda } from "@/lib/ventas-compras/tandas";
import { ESTADO_LABEL, OBSERVACIONES_MAX, type Ediciones, type FilaBase, type Preview, type ResultadoImportacion } from "@/lib/ventas-compras/types";
import { ArcaSyncDialog } from "./arca-sync-dialog";

/** Igual que el límite del servidor (lib/ventas-compras/server/upload.ts). */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MUY_GRANDE = "El archivo supera los 4 MB. Exportá un período más corto desde ARCA.";

type ApiOk<T> = { ok: true; data: T };
/** `revertida`: ver `tandaRevertida` (solo importa al confirmar una tanda). */
type ApiErr = { ok: false; error: string; status?: number; revertida?: boolean };

export const ARCA_UI_MESSAGES = {
  titulo: "Sincronizar con ARCA",
  noConfigurada: "La sincronización con ARCA no está configurada.",
  consultando: "Consultando ARCA… esto puede tardar unos minutos.",
  dejarDeConsultar: "Dejar de consultar",
  cancelado: "Dejaste de consultar. Si ARCA termina después, esa sincronización vence sola; podés sincronizar de nuevo.",
} as const;

/** Cada cuánto consulta el navegador el estado de la sincronización. */
export const POLL_MS = 5000;
/** Ventas (CC-F6-04b) y Compras (CC-F6-05b): textos de la confirmación en tandas. */
export const TANDAS_UI_MESSAGES = {
  sinCuentaPorDefecto: "No hay una «Cuenta de ingresos por defecto» válida en Parámetros: elegí la cuenta de cada fila.",
  sinCuentaPorDefectoCompras: "No hay una «Cuenta de egresos por defecto» válida en Parámetros: elegí la Categoría de cada fila.",
  bloqueadas: (n: number) =>
    n === 1
      ? "1 comprobante nuevo está bloqueado por el Control: no se importa hasta que lo resuelvas."
      : `${n} comprobantes nuevos están bloqueados por el Control: no se importan hasta que los resuelvas.`,
  todasBloqueadas: "Todos los comprobantes nuevos están bloqueados por el Control.",
  incompletaTitulo: "La importación quedó a medias",
  importadas: (n: number) => (n === 1 ? "Se importó 1 comprobante con su asiento." : `Se importaron ${n} comprobantes con su asiento.`),
  tandaFallida: (desde: number, hasta: number, total: number, error: string) =>
    `La tanda de los comprobantes ${desde} a ${hasta} de ${total} falló y se revirtió entera (ninguno de esos quedó importado): ${error}`,
  /** CC-F6-05c: cualquier otra falla (500 «quedó incompleto», corte de red…): sin afirmar que se revirtió; el mensaje va tal cual. */
  tandaConError: (desde: number, hasta: number, total: number) => `Falló la tanda de los comprobantes ${desde} a ${hasta} de ${total}`,
  reintentoSeguro: "Reintentar es seguro: los comprobantes ya importados no se duplican (vuelven como «Ya importada»).",
  reintentar: (n: number) => (n === 1 ? "Reintentar 1 comprobante" : `Reintentar ${n} comprobantes`),
  terminar: "Terminar",
  bloqueadasResultado: "Bloqueadas por el Control (no se importaron)",
  reparadas: "Ventas existentes a las que se les registró el asiento («Falta asiento»)",
  reparadasCompras: "Compras existentes a las que se les registró el asiento («Falta asiento»)",
  yaEstaban: "Ya estaban importadas (pedidas de nuevo, p. ej. al reintentar)",
  totalConfirmado: "Total confirmado en la base",
  cuentaGuardada: "Cuenta guardada en la venta (no se cambia desde acá)",
  cuentaGuardadaCompra: "Guardado en la compra (no se cambia desde acá)",
  pendientes: (n: number, sync: boolean) =>
    `${n === 1 ? "Queda 1 comprobante" : `Quedan ${n} comprobantes`} de este ${sync ? "período" : "archivo"} sin importar (bloqueados por el Control o sin asiento).${sync ? " La sincronización sigue abierta: podés volver a importarlos." : " Podés volver a cargar el archivo para importarlos."}`,
  faltaAsientoInfo:
    "«Falta asiento»: la venta ya existe pero no tiene su asiento contable (una importación anterior no terminó). Al importar no se crea otra venta: solo se registra su asiento, con el Proyecto y la UN que ya tiene.",
  guardadoEnVenta: "Lo guardado en la venta",
  guardadoEnCompra: "Lo guardado en la compra",
  faltaAsientoInfoCompras:
    "«Falta asiento»: la compra ya existe pero no tiene su asiento contable (una importación anterior no terminó). Al importar no se crea otra compra: solo se registra su asiento, con las cuentas, la Forma de pago, el Proyecto, la UN y el Proveedor que ya tiene.",
  tituloConPendientes: "Se importó lo confirmado; quedan comprobantes",
  progreso: "Progreso de la importación",
} as const;

/** Lo acumulado por las tandas que ya salieron bien (para reintentar lo que falta). */
type Acumulado = { importadas: number; reparadas: number; yaEstaban: number; yaImportadas: number; enParalelo: number; proveedoresCreados: { nombre: string; cuit: string }[] };

/** Fallas transitorias (503) seguidas antes de dejar de consultar. */
const MAX_POLL_FAILURES = 5;

/** GET / POST JSON a una API propia. Nunca lanza. */
async function requestJson<T>(url: string, body?: unknown): Promise<ApiOk<T> | ApiErr> {
  try {
    const res = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok)
      return { ok: false, status: res.status, revertida: tandaRevertida(res.status, data.error as string | undefined), error: typeof data.error === "string" ? data.error : "Ocurrió un error. Probá de nuevo." };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, error: "No pudimos conectarnos. Revisá tu conexión y probá de nuevo." };
  }
}

type PollData = { estado: "en_proceso" } | { estado: "sin_comprobantes"; mensaje: string } | { estado: "lista"; preview: Preview; payload: string };

/** POST multipart a una API propia. Nunca lanza. */
async function postForm<T>(url: string, form: FormData): Promise<ApiOk<T> | ApiErr> {
  try {
    const res = await fetch(url, { method: "POST", body: form, credentials: "same-origin" });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 413) return { ok: false, error: MUY_GRANDE };
    if (!res.ok) return { ok: false, revertida: tandaRevertida(res.status, data.error as string | undefined), error: typeof data.error === "string" ? data.error : "Ocurrió un error. Probá de nuevo." };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, error: "No pudimos conectarnos. Revisá tu conexión y probá de nuevo." };
  }
}

const pesos = (cents: number) => formatNumber(cents / 100, { decimals: 2 });
const importe = (v: unknown) => (typeof v === "number" ? formatNumber(v, { decimals: 2 }) : "");

const ESTADO_CLASS: Record<FilaBase["estado"], string> = {
  nueva: "text-accent-text",
  ya_importada: "text-muted",
  falta_asiento: "text-accent-text",
  duplicada: "text-muted",
  error: "text-danger",
};

export interface ArcaProps {
  /** El servidor dice si AFIP_SDK_TOKEN está configurado (nunca manda el token). */
  configurado: boolean;
  /** Abrir el diálogo al entrar (link «Sincronizar con ARCA» de la lista). */
  abrir?: boolean;
}

/**
 * Ventas › Importar / Compras › Importar: dos orígenes con la misma vista previa editable,
 * confirmación e informe. El .xlsx de ARCA (sin cambios) o «Sincronizar con ARCA» (CC-F5-03):
 * diálogo → consulta cada 5 s → vista previa → confirmar con el payload firmado.
 */
export function ImportManager({
  kind,
  today,
  arca = { configurado: false },
  tandaTamano = TANDA_MAX,
}: {
  kind: Kind;
  today?: string;
  arca?: ArcaProps;
  /** Ventas: filas por pedido de confirmación (el servidor acepta hasta TANDA_MAX). Inyectable para tests. */
  tandaTamano?: number;
}) {
  const label = KIND_LABEL[kind];
  const hoy = today ?? todayInBuenosAires();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [edits, setEdits] = useState<Record<string, Ediciones>>({});
  /** Filas con Mes devengado a medias (mes o año sin elegir): no se puede confirmar. */
  const [mesIncompleto, setMesIncompleto] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "confirm" | null>(null);
  const [result, setResult] = useState<ResultadoImportacion | null>(null);
  /** De dónde viene la vista previa actual. */
  const [source, setSource] = useState<"excel" | "arca">("excel");
  /** Sincronización lista para confirmar (ID del log + payload firmado). */
  const [sync, setSync] = useState<{ id: string; payload: string } | null>(null);
  const [dialogOpen, setDialogOpen] = useState(arca.configurado && arca.abrir === true);
  /** ID de la sincronización que se está consultando. */
  const [polling, setPolling] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  /** Ventas: progreso de la confirmación en tandas. */
  const [progreso, setProgreso] = useState<ProgresoTanda | null>(null);
  /** Ventas: una tanda falló (las anteriores quedaron importadas). */
  const [parcial, setParcial] = useState<(Acumulado & { error: string; revertida: boolean; desde: number; hasta: number; total: number; restantes: string[] }) | null>(null);
  /** Ventas: filas bloqueadas por el Control al confirmar (para el informe). */
  const [bloqueadasAlConfirmar, setBloqueadasAlConfirmar] = useState<{ fila: number; motivo: string }[]>([]);

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const res = await requestJson<PollData>(`/api/admin/arca/sincronizaciones/${encodeURIComponent(polling)}`);
      if (cancelled) return;
      if (res.ok && res.data.estado === "en_proceso") {
        failures = 0;
        timer = setTimeout(tick, POLL_MS);
        return;
      }
      if (!res.ok && (res.status === 503 || res.status === undefined) && ++failures < MAX_POLL_FAILURES) {
        timer = setTimeout(tick, POLL_MS);
        return;
      }
      setPolling(null);
      if (!res.ok) return setError(res.error);
      if (res.data.estado === "sin_comprobantes") return setInfo(res.data.mensaje);
      if (res.data.estado === "lista") {
        setSource("arca");
        setSync({ id: polling, payload: res.data.payload });
        setPreview(res.data.preview);
        setEdits({});
        setMesIncompleto(new Set());
      }
    };
    timer = setTimeout(tick, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [polling]);

  function reset() {
    setFile(null);
    setPreview(null);
    setEdits({});
    setMesIncompleto(new Set());
    setError(null);
    setResult(null);
    setSync(null);
    setSource("excel");
    setInfo(null);
    setProgreso(null);
    setParcial(null);
    setBloqueadasAlConfirmar([]);
    if (inputRef.current) inputRef.current.value = "";
  }

  function form(ediciones: Record<string, Ediciones> | null, claves?: string[]): FormData {
    const fd = new FormData();
    fd.append("archivo", file!);
    if (ediciones) fd.append("ediciones", JSON.stringify(ediciones));
    if (claves) fd.append("claves", JSON.stringify(claves));
    return fd;
  }

  async function loadPreview(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setResult(null);
    setInfo(null);
    if (!file) return setError("Elegí el archivo .xlsx de ARCA.");
    if (file.size > MAX_FILE_BYTES) return setError(MUY_GRANDE);
    setBusy("preview");
    const res = await postForm<Preview & { ok: true }>(`/api/admin/importar/${kind}/preview`, form(null));
    setBusy(null);
    if (!res.ok) {
      setPreview(null);
      return setError(res.error);
    }
    setSource("excel");
    setSync(null);
    setPreview(res.data);
    setEdits({});
    setMesIncompleto(new Set());
  }

  async function confirm() {
    if (!preview) return;
    if (source === "excel" && !file) return;
    if (source === "arca" && !sync) return;
    if (mesIncompleto.size > 0) return setError(MES_ANIO_MESSAGES.incompletoFilas);
    return confirmarTandas(confirmables.map((r) => r.f.clave!), { importadas: 0, reparadas: 0, yaEstaban: 0, yaImportadas: 0, enParalelo: 0, proveedoresCreados: [] });
  }

  /**
   * Ventas (CC-F6-04b) y Compras (CC-F6-05b): manda las filas confirmables en tandas de `tandaTamano`, en
   * secuencia. Cada tanda es todo o nada en el servidor. Corta en la primera que falla y ofrece reintentar
   * lo que falta (un reintento de algo ya importado vuelve como «ya estaban»: éxito).
   */
  async function confirmarTandas(claves: string[], previo: Acumulado) {
    if (!preview || !ctx) return;
    setError(null);
    setParcial(null);
    setBusy("confirm");
    // Se mandan las cuentas efectivas (también la por defecto) para que el servidor use exactamente lo que se ve.
    // «Falta asiento» (CC-F6-04b-FIX2): no se manda nada; el servidor usa solo lo guardado en el comprobante.
    const ediciones: Record<string, Ediciones> = { ...edits };
    for (const r of rows) {
      if (r.f.clave && r.f.estado === "falta_asiento") {
        delete ediciones[r.f.clave];
        continue;
      }
      if (!r.f.clave || !claves.includes(r.f.clave)) continue;
      if (kind === "ventas" && ctx.contable) {
        const c = cuentasDeFila(r.f, r.ed, ctx.contable);
        ediciones[r.f.clave] = { ...r.ed, ...(c.categoria ? { cuenta: c.categoria } : {}), ...(c.otrosTributos ? { cuentaOt: c.otrosTributos } : {}) };
      } else if (kind === "compras" && ctx.contableCompras) {
        // Compras: la Categoría vieja y el socio no se mandan (el socio sale de la Asignación en el servidor).
        const { socio: _socio, categoria: _categoria, ...resto } = r.ed;
        void _socio;
        void _categoria;
        const c = cuentasDeFilaCompra(r.f, r.ed, ctx.contableCompras);
        ediciones[r.f.clave] = {
          ...resto,
          ...(c.categoria ? { cuenta: c.categoria } : {}),
          ...(c.otrosTributos ? { cuentaOt: c.otrosTributos } : {}),
          ...(c.formaDePago ? { formaDePago: c.formaDePago } : {}),
          asignacion: edits[r.f.clave]?.asignacion || "Corporativo",
        };
      }
    }
    const enviar = async (tanda: string[], p: ProgresoTanda) => {
      const res =
        source === "arca"
          ? await requestJson<ResultadoTanda>(`/api/admin/arca/${kind}/confirmar`, { syncId: sync!.id, payload: sync!.payload, ediciones, claves: tanda, final: p.ultima })
          : await postForm<ResultadoTanda>(`/api/admin/importar/${kind}/confirmar`, form(ediciones, tanda));
      return res.ok ? { ok: true as const, data: res.data } : { ok: false as const, error: res.error, revertida: res.revertida };
    };
    const r = await confirmarEnTandas(claves, enviar, { tamano: tandaTamano, onProgreso: setProgreso });
    setBusy(null);
    setProgreso(null);
    const acumulado = {
      importadas: previo.importadas + r.importadas,
      reparadas: previo.reparadas + r.reparadas,
      yaEstaban: previo.yaEstaban + r.yaEstaban,
      yaImportadas: previo.yaImportadas + r.yaImportadas,
      enParalelo: previo.enParalelo + r.enParalelo,
      proveedoresCreados: [...previo.proveedoresCreados, ...r.proveedoresCreados],
    };
    if (r.fallo) {
      setParcial({ ...acumulado, error: r.fallo.error, revertida: r.fallo.revertida, desde: r.fallo.desde, hasta: r.fallo.hasta, total: r.fallo.total, restantes: r.restantes });
      return;
    }
    setBloqueadasAlConfirmar(bloqueadas.map((b) => ({ fila: b.f.fila, motivo: b.control })));
    setResult({
      importadas: acumulado.importadas,
      reparadas: acumulado.reparadas,
      yaImportadas: acumulado.yaEstaban,
      omitidas: { yaImportadas: preview.resumen.yaImportadas + acumulado.yaImportadas, duplicadasEnArchivo: preview.resumen.duplicadas, enParalelo: acumulado.enParalelo },
      conError: preview.filas.filter((f) => f.estado === "error").map((f) => ({ fila: f.fila, motivo: f.error ?? "" })),
      proveedoresCreados: acumulado.proveedoresCreados,
      ...(r.pendientesArchivo !== null ? { pendientes: r.pendientesArchivo } : {}),
      ...(r.avisos.length ? { avisoRegistro: r.avisos.join(" ") } : {}),
    });
    setPreview(null);
    setSync(null);
  }

  /** «fila N» en el .xlsx; «comprobante N» en lo que vino de ARCA (no hay hoja). */
  const filaLabel = (n: number) => (source === "arca" ? `comprobante ${n}` : `fila ${n}`);

  const setEdit = (clave: string, key: keyof Ediciones, value: string) =>
    setEdits((prev) => ({ ...prev, [clave]: { ...prev[clave], [key]: value } }));
  /** "AAAA-MM" o "" se guardan como edición (igual que el input nativo); null (a medias) no cambia la edición. */
  const setMesDevengado = (clave: string, value: string | null) => {
    setMesIncompleto((prev) => {
      const next = new Set(prev);
      if (value === null) next.add(clave);
      else next.delete(clave);
      return next;
    });
    if (value !== null) setEdit(clave, "mesDevengado", value);
  };

  const ctx = preview?.contexto;
  const rows =
    preview && ctx
      ? preview.filas.map((f) => {
          const propias = (f.clave && edits[f.clave]) || {};
          // «Falta asiento» (CC-F6-04b-FIX): el comprobante existente manda (Proyecto y UN guardados).
          const ed = kind === "ventas" ? edicionesEfectivas(f, propias) : edicionesEfectivasCompra(f, propias, ctx.contableCompras);
          const ev = evaluar(kind, f, ed, ctx);
          // Ventas (CC-F6-04b) y Compras (CC-F6-05b): el Control de una fila importable es el contable (el mismo
          // que corre el servidor) y bloquea.
          const importable = f.estado === "nueva" || f.estado === "falta_asiento";
          const cv = !importable
            ? null
            : kind === "ventas"
              ? ctx.contable
                ? controlVenta(f, ed, ev, ctx.contable)
                : null
              : ctx.contableCompras
                ? controlCompra(f, ed, ev, ctx.contableCompras)
                : null;
          const control = cv ? (cv.ok ? MENSAJES.ok : cv.control) : ev.control;
          return { f, ed, ev, control };
        })
      : [];
  const nuevas = preview?.resumen.nuevas ?? 0;
  const nuevasFilas = rows.filter((r) => (r.f.estado === "nueva" || r.f.estado === "falta_asiento") && !!r.f.clave);
  const confirmables = nuevasFilas.filter((r) => r.control === MENSAJES.ok);
  const bloqueadas = nuevasFilas.filter((r) => r.control !== MENSAJES.ok);
  const aImportar = confirmables.length;
  const faltaAsiento = preview?.resumen.faltaAsiento ?? 0;
  /** «código nombre» de una cuenta del Plan (incluidas las inactivas), para mostrar la guardada en una Venta o Compra. */
  const cuentaGuardadaLabel = (id: string | null) => {
    if (!id) return "Sin cuenta guardada";
    const c = (kind === "ventas" ? ctx?.contable?.plan : ctx?.contableCompras?.plan)?.find((x) => x.id === id);
    return c ? etiquetaCuenta(c) : "Cuenta inexistente";
  };
  const opciones = (cuentas: readonly { id: string; codigo: string; nombre: string }[]) => cuentas.map((c) => ({ value: c.id, label: etiquetaCuenta(c) }));
  // Compras (CC-F6-05b): las cuentas salen SOLO de `cargarCuentasCompras` (contexto del servidor); una
  // regularizadora (p. ej. 1.2.1.99) nunca se ofrece como Categoría.
  const planCompras = ctx?.contableCompras?.plan;
  const cuentaOpts =
    kind === "ventas" ? (ctx?.contable ? opciones(cuentasCategoriaVentas(ctx.contable.plan)) : []) : planCompras ? opciones(cuentasCategoriaCompras(planCompras)) : [];
  const cuentaOtOpts =
    kind === "ventas" ? (ctx?.contable ? opciones(cuentasOtrosTributosVentas(ctx.contable.plan)) : []) : planCompras ? opciones(cuentasOtrosTributosCompras(planCompras)) : [];
  const formaDePagoOpts = planCompras ? opciones(cuentasFormaDePago(planCompras)) : [];
  const asignacionOpts = ASIGNACIONES.map((a) => ({ value: a, label: a }));
  const cuentaPorDefecto = kind === "ventas" ? ctx?.contable?.cuentaPorDefecto : ctx?.contableCompras?.cuentaPorDefecto;

  const proyectoOpts = (ctx?.proyectos ?? []).filter((p) => p.activo).map((p) => ({ value: p.id, label: p.codigo }));
  const unidadOpts = (ctx?.unidades ?? []).map((u) => ({ value: u.id, label: u.nombre }));
  const nombreDe = (list: { id: string; nombre: string }[] | undefined, id: string | null) => (id ? (list?.find((x) => x.id === id)?.nombre ?? "") : "");

  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight text-strong">Importar {label.titulo.toLowerCase()}</h1>
        <p className="text-sm text-muted">
          Subí el .xlsx de «{label.archivo}» descargado de ARCA (hasta 4 MB y 1.000 comprobantes) o sincronizá directamente con ARCA.
        </p>
      </header>

      {error && <InlineMessage tone="danger">{error}</InlineMessage>}
      {info && <InlineMessage tone="info">{info}</InlineMessage>}

      {result ? (
        <Card>
          <CardHeader>
            <CardTitle>{(result.pendientes ?? 0) > 0 ? TANDAS_UI_MESSAGES.tituloConPendientes : "Importación terminada"}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {result.avisoRegistro && <InlineMessage tone="info">{result.avisoRegistro}</InlineMessage>}
            {(result.pendientes ?? 0) > 0 && <InlineMessage tone="info">{TANDAS_UI_MESSAGES.pendientes(result.pendientes!, source === "arca")}</InlineMessage>}
            <ul className="grid gap-2 text-sm sm:grid-cols-2">
              <li>
                Importadas: <strong className="text-strong tabular-nums">{result.importadas}</strong>
              </li>
              {(result.reparadas ?? 0) > 0 && (
                <li>
                  {kind === "ventas" ? TANDAS_UI_MESSAGES.reparadas : TANDAS_UI_MESSAGES.reparadasCompras}: <strong className="text-strong tabular-nums">{result.reparadas}</strong>
                </li>
              )}
              {(result.yaImportadas ?? 0) > 0 && (
                <>
                  <li>
                    {TANDAS_UI_MESSAGES.yaEstaban}: <strong className="text-strong tabular-nums">{result.yaImportadas}</strong>
                  </li>
                  <li>
                    {TANDAS_UI_MESSAGES.totalConfirmado}:{" "}
                    <strong className="text-strong tabular-nums">{result.importadas + (result.reparadas ?? 0) + (result.yaImportadas ?? 0)}</strong>
                  </li>
                </>
              )}
              <li>
                Omitidas por duplicado:{" "}
                <strong className="text-strong tabular-nums">
                  {result.omitidas.yaImportadas + result.omitidas.duplicadasEnArchivo + result.omitidas.enParalelo}
                </strong>{" "}
                <span className="text-muted">
                  (ya importadas: {result.omitidas.yaImportadas}; duplicadas en el archivo: {result.omitidas.duplicadasEnArchivo}
                  {result.omitidas.enParalelo > 0 ? `; importadas en paralelo: ${result.omitidas.enParalelo}` : ""})
                </span>
              </li>
              <li>
                Con error: <strong className="text-strong tabular-nums">{result.conError.length}</strong>
              </li>
              {kind === "compras" && (
                <li>
                  Proveedores creados: <strong className="text-strong tabular-nums">{result.proveedoresCreados.length}</strong>
                </li>
              )}
            </ul>
            {result.conError.length > 0 && (
              <ul className="list-disc pl-5 text-sm text-muted">
                {result.conError.map((e) => (
                  <li key={e.fila}>
                    {source === "arca" ? "Comprobante" : "Fila"} {e.fila}: {e.motivo}
                  </li>
                ))}
              </ul>
            )}
            {bloqueadasAlConfirmar.length > 0 && (
              <div className="flex flex-col gap-1">
                <p className="text-sm text-strong">
                  {TANDAS_UI_MESSAGES.bloqueadasResultado}: <strong className="tabular-nums">{bloqueadasAlConfirmar.length}</strong>
                </p>
                <ul className="list-disc pl-5 text-sm text-muted">
                  {bloqueadasAlConfirmar.map((b) => (
                    <li key={b.fila}>
                      {source === "arca" ? "Comprobante" : "Fila"} {b.fila}: {b.motivo}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {result.proveedoresCreados.length > 0 && (
              <ul className="list-disc pl-5 text-sm text-muted">
                {result.proveedoresCreados.map((p) => (
                  <li key={p.cuit}>
                    {p.nombre} ({formatCuit(p.cuit)})
                  </li>
                ))}
              </ul>
            )}
            <div>
              <Button onClick={reset}>{source === "arca" ? "Volver a importar" : "Importar otro archivo"}</Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <form onSubmit={loadPreview} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex flex-1 flex-col gap-1">
            <span className="text-sm text-muted">Archivo de ARCA (.xlsx)</span>
            <Input
              ref={inputRef}
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setPreview(null);
                setError(null);
              }}
              disabled={busy !== null}
              className="py-1.5"
            />
          </label>
          <Button type="submit" disabled={!file || busy !== null}>
            <Upload aria-hidden="true" className="size-4" />
            {busy === "preview" ? "Leyendo…" : "Ver vista previa"}
          </Button>
        </form>
      )}

      {!result && (
        <section aria-labelledby="sincronizar-arca" className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <h2 id="sincronizar-arca" className="text-sm font-semibold text-strong">
              {ARCA_UI_MESSAGES.titulo}
            </h2>
            <p className="text-sm text-muted">
              Trae los comprobantes {kind === "ventas" ? "emitidos" : "recibidos"} de «Mis Comprobantes» sin descargar el Excel. Te pide tu usuario y clave fiscal cada vez.
            </p>
            {!arca.configurado && <p className="text-sm text-muted">{ARCA_UI_MESSAGES.noConfigurada}</p>}
          </div>
          <Button
            variant="secondary"
            onClick={() => {
              setError(null);
              setInfo(null);
              setDialogOpen(true);
            }}
            disabled={!arca.configurado || busy !== null || polling !== null}
            className="shrink-0"
          >
            <RefreshCw aria-hidden="true" className="size-4" />
            {ARCA_UI_MESSAGES.titulo}
          </Button>
        </section>
      )}

      {polling && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center" aria-live="polite">
          <InlineMessage tone="info">{ARCA_UI_MESSAGES.consultando}</InlineMessage>
          <Button
            variant="secondary"
            onClick={() => {
              setPolling(null);
              setInfo(ARCA_UI_MESSAGES.cancelado);
            }}
          >
            {ARCA_UI_MESSAGES.dejarDeConsultar}
          </Button>
        </div>
      )}

      {arca.configurado && (
        <ArcaSyncDialog
          open={dialogOpen}
          kind={kind}
          today={hoy}
          onCancel={() => setDialogOpen(false)}
          onStarted={(syncId) => {
            setDialogOpen(false);
            setPreview(null);
            setSync(null);
            setResult(null);
            setPolling(syncId);
          }}
        />
      )}

      {preview && ctx && (
        <section aria-labelledby="vista-previa" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="vista-previa" className="text-lg font-semibold text-strong">
              Vista previa
            </h2>
            <p className="text-sm text-muted" aria-live="polite">
              {preview.resumen.total} filas · {preview.resumen.nuevas} nuevas · {preview.resumen.yaImportadas} ya importadas ·{" "}
              {faltaAsiento > 0 ? `${faltaAsiento} falta asiento · ` : ""}
              {preview.resumen.duplicadas} duplicadas en el archivo · {preview.resumen.conError} con error
              {kind === "compras" ? ` · ${preview.proveedoresNuevos.length} proveedores nuevos` : ""}
            </p>
          </div>
          {kind === "ventas" && ctx.contable && !ctx.contable.cuentaPorDefecto && (
            <InlineMessage tone="info">
              {TANDAS_UI_MESSAGES.sinCuentaPorDefecto}
              {ctx.contable.avisoPorDefecto && <span className="block">{ctx.contable.avisoPorDefecto}</span>}
            </InlineMessage>
          )}
          {kind === "compras" && ctx.contableCompras && !ctx.contableCompras.cuentaPorDefecto && (
            <InlineMessage tone="info">
              {TANDAS_UI_MESSAGES.sinCuentaPorDefectoCompras}
              {ctx.contableCompras.avisoPorDefecto && <span className="block">{ctx.contableCompras.avisoPorDefecto}</span>}
            </InlineMessage>
          )}
          {faltaAsiento > 0 && <InlineMessage tone="info">{kind === "ventas" ? TANDAS_UI_MESSAGES.faltaAsientoInfo : TANDAS_UI_MESSAGES.faltaAsientoInfoCompras}</InlineMessage>}
          {bloqueadas.length > 0 && <InlineMessage tone="danger">{TANDAS_UI_MESSAGES.bloqueadas(bloqueadas.length)}</InlineMessage>}
          {progreso && (
            <div className="flex flex-col gap-2" aria-live="polite">
              <p className="text-sm text-strong">{progresoTexto(progreso)}</p>
              <div
                role="progressbar"
                aria-label={TANDAS_UI_MESSAGES.progreso}
                aria-valuemin={0}
                aria-valuemax={progreso.total}
                aria-valuenow={progreso.desde - 1}
                aria-valuetext={progresoTexto(progreso)}
                className="h-2 w-full overflow-hidden rounded-full bg-line"
              >
                <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${Math.round(((progreso.desde - 1) / progreso.total) * 100)}%` }} />
              </div>
            </div>
          )}
          {parcial && (
            <Card>
              <CardHeader>
                <CardTitle>{TANDAS_UI_MESSAGES.incompletaTitulo}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                <p className="text-strong">{TANDAS_UI_MESSAGES.importadas(parcial.importadas + parcial.reparadas + parcial.yaEstaban)}</p>
                {parcial.revertida ? (
                  <InlineMessage tone="danger">{TANDAS_UI_MESSAGES.tandaFallida(parcial.desde, parcial.hasta, parcial.total, parcial.error)}</InlineMessage>
                ) : (
                  <InlineMessage tone="danger" title={TANDAS_UI_MESSAGES.tandaConError(parcial.desde, parcial.hasta, parcial.total)}>
                    {parcial.error}
                  </InlineMessage>
                )}
                <p className="text-muted">{TANDAS_UI_MESSAGES.reintentoSeguro}</p>
                <div className="flex flex-wrap gap-3">
                  <Button onClick={() => confirmarTandas(parcial.restantes, parcial)} disabled={busy !== null}>
                    {TANDAS_UI_MESSAGES.reintentar(parcial.restantes.length)}
                  </Button>
                  <Button variant="secondary" onClick={reset} disabled={busy !== null}>
                    {TANDAS_UI_MESSAGES.terminar}
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
          <Table>
            <TableHead>
              <tr>
                <TableHeaderCell>{source === "arca" ? "N.º" : "Fila"}</TableHeaderCell>
                <TableHeaderCell>Estado</TableHeaderCell>
                <TableHeaderCell>Fecha</TableHeaderCell>
                <TableHeaderCell>Comprobante</TableHeaderCell>
                <TableHeaderCell>{kind === "ventas" ? "Receptor" : "Emisor"}</TableHeaderCell>
                <TableHeaderCell>Moneda</TableHeaderCell>
                <TableHeaderCell className="text-right">Imp. Total</TableHeaderCell>
                <TableHeaderCell className="text-right">Total $</TableHeaderCell>
                <TableHeaderCell className="text-right">IVA $</TableHeaderCell>
                <TableHeaderCell className="text-right">Neto $</TableHeaderCell>
                {kind === "compras" && <TableHeaderCell className="text-right">Impacto $</TableHeaderCell>}
                <TableHeaderCell>{kind === "ventas" ? "Cliente" : "Proveedor"}</TableHeaderCell>
                <TableHeaderCell>Control</TableHeaderCell>
                <TableHeaderCell>Mes devengado</TableHeaderCell>
                <TableHeaderCell>Proyecto</TableHeaderCell>
                <TableHeaderCell>Unidad de negocio</TableHeaderCell>
                <TableHeaderCell>Categoría</TableHeaderCell>
                {kind === "compras" && <TableHeaderCell>Forma de pago</TableHeaderCell>}
                {kind === "compras" && <TableHeaderCell>Asignación</TableHeaderCell>}
                <TableHeaderCell>Observaciones</TableHeaderCell>
              </tr>
            </TableHead>
            <TableBody>
              {rows.length === 0 ? (
                <TableEmpty colSpan={kind === "ventas" ? 18 : 21}>{source === "arca" ? "ARCA no devolvió comprobantes." : "El archivo no tiene comprobantes."}</TableEmpty>
              ) : (
                rows.map(({ f, ed, ev, control }) => {
                  const editable = (f.estado === "nueva" || f.estado === "falta_asiento") && !!f.clave && busy === null && parcial === null;
                  // «Falta asiento»: el comprobante ya existe y no se toca; su asiento usa lo guardado (solo lectura).
                  const soloCuentas = f.estado === "falta_asiento";
                  const d = f.datos;
                  const doc = String(kind === "ventas" ? (d.nroDocReceptor ?? "") : (d.nroDocEmisor ?? ""));
                  const contraparte = String(kind === "ventas" ? (d.denominacionReceptor ?? "") : (d.denominacionEmisor ?? ""));
                  const sel = (key: keyof Ediciones) => (v: string) => setEdit(f.clave!, key, v);
                  const fixed = "min-w-40";
                  const existente = f.ventaExistente ?? f.compraExistente;
                  const guardadoEn = kind === "ventas" ? TANDAS_UI_MESSAGES.guardadoEnVenta : TANDAS_UI_MESSAGES.guardadoEnCompra;
                  const cuentaGuardadaTexto = kind === "ventas" ? TANDAS_UI_MESSAGES.cuentaGuardada : TANDAS_UI_MESSAGES.cuentaGuardadaCompra;
                  return (
                    <TableRow key={`${f.fila}`}>
                      <TableCell className="tabular-nums text-muted">{f.fila}</TableCell>
                      <TableCell className={cn("whitespace-nowrap", ESTADO_CLASS[f.estado])}>
                        {ESTADO_LABEL[f.estado]}
                        {f.error && <span className="block text-xs">{f.error}</span>}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{typeof d.fecha === "string" ? displayDate(d.fecha) : ""}</TableCell>
                      <TableCell className="whitespace-nowrap">
                        {String(d.tipo ?? "")}
                        <span className="block text-xs text-muted tabular-nums">
                          {String(d.puntoVenta ?? "")}-{String(d.numeroDesde ?? "")}
                        </span>
                      </TableCell>
                      <TableCell className="min-w-48">
                        {contraparte}
                        <span className="block text-xs text-muted tabular-nums">{formatCuit(doc)}</span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {String(d.moneda ?? "") || "$"}
                        {typeof d.tipoCambio === "number" && d.tipoCambio > 0 && (
                          <span className="block text-xs text-muted tabular-nums">TC {formatNumber(d.tipoCambio, { maxDecimals: 4 })}</span>
                        )}
                      </TableCell>
                      <TableCell numeric>{importe(d.impTotal)}</TableCell>
                      <TableCell numeric>{f.estado === "error" ? "" : pesos(f.importes.total)}</TableCell>
                      <TableCell numeric>{f.estado === "error" ? "" : pesos(f.importes.iva)}</TableCell>
                      <TableCell numeric>{f.estado === "error" ? "" : pesos(f.importes.neto)}</TableCell>
                      {kind === "compras" && <TableCell numeric>{f.estado === "error" ? "" : pesos(ev.impactoResultados)}</TableCell>}
                      <TableCell className="min-w-40">
                        {kind === "ventas"
                          ? ev.cliente?.nombre ?? <span className="text-muted">—</span>
                          : f.proveedor && (
                              <>
                                {f.proveedor.nombre}
                                {!f.proveedor.id && <span className="block text-xs text-accent-text">Proveedor nuevo</span>}
                              </>
                            )}
                      </TableCell>
                      <TableCell className={cn("min-w-40", f.estado !== "error" && control !== MENSAJES.ok && "text-danger")}>
                        {f.estado === "error" ? "" : control}
                      </TableCell>
                      {editable && soloCuentas ? (
                        <>
                          <TableCell colSpan={3} className="min-w-60 text-sm text-muted">
                            {guardadoEn}: {ev.proyecto ? `Proyecto ${ev.proyecto.codigo}` : "sin proyecto"}
                            {ev.unidadNegocio ? ` · UN ${nombreDe(ctx.unidades, ev.unidadNegocio)}` : ""}
                          </TableCell>
                          <TableCell className="min-w-40">
                            {/* CC-F6-04b-FIX2 / CC-F6-05b: solo lectura. El comprobante ya existe y su asiento usa lo guardado. */}
                            <div className="flex min-w-64 flex-col gap-1 text-sm" title={cuentaGuardadaTexto}>
                              <span data-cuenta-guardada={`Categoría, ${filaLabel(f.fila)}`} className="text-strong">
                                {cuentaGuardadaLabel(existente?.cuenta ?? null)}
                              </span>
                              {f.importes.otros !== 0 && (
                                <span data-cuenta-guardada={`Cuenta Otros Tributos, ${filaLabel(f.fila)}`} className="text-strong">
                                  {cuentaGuardadaLabel(existente?.cuentaOt ?? null)}
                                </span>
                              )}
                              <span className="text-xs text-muted">{cuentaGuardadaTexto}</span>
                            </div>
                          </TableCell>
                          {kind === "compras" && (
                            <>
                              <TableCell className="min-w-40 text-sm">
                                <span data-cuenta-guardada={`Forma de pago, ${filaLabel(f.fila)}`} className="text-strong">
                                  {cuentaGuardadaLabel(f.compraExistente?.formaDePago ?? null)}
                                </span>
                              </TableCell>
                              <TableCell className="min-w-32 text-sm">
                                <span data-cuenta-guardada={`Asignación, ${filaLabel(f.fila)}`} className="text-strong">
                                  {f.compraExistente?.asignacion || "Corporativo"}
                                </span>
                              </TableCell>
                            </>
                          )}
                          <TableCell className="min-w-48 text-sm text-muted">{guardadoEn}</TableCell>
                        </>
                      ) : editable ? (
                        <>
                          <TableCell className="min-w-36">
                            <MesAnioInput
                              label={`Mes devengado, ${filaLabel(f.fila)}`}
                              value={ed.mesDevengado ?? (f.mesFecha ?? "").slice(0, 7)}
                              onChange={(v) => setMesDevengado(f.clave!, v)}
                              className="min-w-60"
                            />
                          </TableCell>
                          <TableCell className={fixed}>
                            <Select aria-label={`Proyecto, ${filaLabel(f.fila)}`} value={ed.proyecto ?? ""} onChange={(e) => sel("proyecto")(e.target.value)} placeholder="Sin proyecto" options={proyectoOpts} />
                          </TableCell>
                          <TableCell className={fixed}>
                            <Select
                              aria-label={`Unidad de negocio, ${filaLabel(f.fila)}`}
                              value={ed.unidadNegocio ?? ""}
                              onChange={(e) => sel("unidadNegocio")(e.target.value)}
                              placeholder={ev.proyecto?.unidadNegocio ? `Del proyecto: ${nombreDe(ctx.unidades, ev.proyecto.unidadNegocio)}` : "—"}
                              options={unidadOpts}
                            />
                          </TableCell>
                          <TableCell className={fixed}>
                            <div className="flex min-w-64 flex-col gap-2">
                              <Select
                                aria-label={`Categoría, ${filaLabel(f.fila)}`}
                                value={ed.cuenta ?? cuentaPorDefecto ?? ""}
                                onChange={(e) => sel("cuenta")(e.target.value)}
                                placeholder="Elegí una cuenta"
                                options={cuentaOpts}
                              />
                              {f.importes.otros !== 0 && (
                                <Select
                                  aria-label={`Cuenta Otros Tributos, ${filaLabel(f.fila)}`}
                                  value={ed.cuentaOt ?? ""}
                                  onChange={(e) => sel("cuentaOt")(e.target.value)}
                                  placeholder="Elegí la cuenta de Otros Tributos"
                                  options={cuentaOtOpts}
                                />
                              )}
                            </div>
                          </TableCell>
                          {kind === "compras" && (
                            <>
                              <TableCell className={fixed}>
                                <Select
                                  aria-label={`Forma de pago, ${filaLabel(f.fila)}`}
                                  value={ed.formaDePago ?? ctx.contableCompras?.formaDePagoPorDefecto ?? ""}
                                  onChange={(e) => sel("formaDePago")(e.target.value)}
                                  placeholder="Elegí la forma de pago"
                                  options={formaDePagoOpts}
                                />
                              </TableCell>
                              <TableCell className="min-w-32">
                                <Select
                                  aria-label={`Asignación, ${filaLabel(f.fila)}`}
                                  value={ed.asignacion ?? "Corporativo"}
                                  onChange={(e) => sel("asignacion")(e.target.value)}
                                  options={asignacionOpts}
                                />
                              </TableCell>
                            </>
                          )}
                          <TableCell className="min-w-48">
                            <Input
                              aria-label={`Observaciones, ${filaLabel(f.fila)}`}
                              value={ed.observaciones ?? ""}
                              maxLength={OBSERVACIONES_MAX}
                              onChange={(e) => sel("observaciones")(e.target.value)}
                            />
                          </TableCell>
                        </>
                      ) : (
                        <TableCell colSpan={kind === "ventas" ? 5 : 7} className="text-muted">
                          {f.estado === "nueva" ? "" : "No se importa"}
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
          <div className="flex flex-wrap items-center gap-3">
            {parcial === null && (
              <Button onClick={confirm} disabled={busy !== null || aImportar === 0}>
                {busy === "confirm" ? "Importando…" : aImportar === 1 ? "Importar 1 comprobante" : `Importar ${aImportar} comprobantes`}
              </Button>
            )}
            {parcial === null && (
              <Button variant="secondary" onClick={reset} disabled={busy !== null}>
                Cancelar
              </Button>
            )}
            {nuevas === 0 && <p className="text-sm text-muted">No hay comprobantes nuevos para importar.</p>}
            {nuevas + faltaAsiento > 0 && aImportar === 0 && <p className="text-sm text-muted">{TANDAS_UI_MESSAGES.todasBloqueadas}</p>}
          </div>
        </section>
      )}
    </div>
  );
}
