"use client";

import { CircleAlert, CircleCheck, Plus, RotateCcw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { callApi } from "@/components/abm/api";
import { rutaAsiento } from "@/components/contabilidad/asiento-panel";
import { getApi, query } from "@/components/horas/api";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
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
} from "@/components/ui";
import { controlClasses } from "@/components/ui/control-classes";
import { cn } from "@/lib/cn";
import {
  centavosATexto,
  clasificarRespuesta,
  COBRANZA_FORM_MESSAGES,
  conMoneda,
  conservarMarcadas,
  cuentasCaja,
  cuentasRetencion,
  etiquetaCuenta,
  evaluarCobranza,
  formVacio,
  nuevoRequestId,
  RESPUESTA_MESSAGES,
  tcATexto,
  type CuentaPlan,
  type FormCobranza,
  type Inciertas,
  type LineaVista,
  type OperacionIncierta,
  type RespuestaCobranza,
} from "@/lib/contabilidad/cobranza-formulario";
import { MAX_DESCRIPCION, MAX_RETENCIONES_POR_COBRANZA, MAX_VENTAS_POR_COBRANZA, type CobranzaRegistrada, type PendientesDeCobranza } from "@/lib/contabilidad/cobranzas";
import { SALDO_NOTAS } from "@/lib/contabilidad/saldo-comprobante";
import { formatDateTime } from "@/lib/format";
import { displayDate } from "@/lib/horas/dates";

/**
 * «Nueva operación» de Tesorería (CC-F6-06c2): el Tipo primero; hoy solo Cobranza (Pago a proveedores y
 * Otros llegan con 06d y 06e). La cobranza se registra con POST /api/admin/tesoreria/cobranzas (06c1).
 */
export interface PropsInciertas {
  /** Cobranzas con resultado incierto, por Cliente (viven en el manager y en sessionStorage). */
  inciertas: Inciertas;
  /** ¿«Movimientos con asiento contable» se recargó (empezando) después del registro de este Cliente? */
  movimientosAlDia: (clienteId: string) => boolean;
  onIncierta: (op: OperacionIncierta) => void;
  onRevisada: (clienteId: string) => void;
}

export function OperacionContable({
  today,
  clientes,
  plan,
  onCerrar,
  onCambio,
  ...inc
}: {
  today: string;
  clientes: readonly { id: string; nombre: string }[];
  /** null: no se pudo leer el Plan de cuentas. */
  plan: readonly CuentaPlan[] | null;
  onCerrar: () => void;
  /** Algo pudo cambiar en Tesorería (alta o resultado incierto): recargar «Movimientos con asiento contable». */
  onCambio: () => void;
} & PropsInciertas) {
  const [tipo, setTipo] = useState("");
  return (
    <Card>
      <CardHeader>
        <CardTitle>Nueva operación con asiento contable</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="grid gap-4 md:grid-cols-3">
          <FormField label="Tipo" required hint="Según el tipo cambia el formulario y el asiento que se genera.">
            <Select value={tipo} onChange={(e) => setTipo(e.target.value)} placeholder="Elegí el tipo">
              <option value="cobranza">Cobranza</option>
              <option value="pago" disabled>
                Pago a proveedores · Próximamente
              </option>
              <option value="otros" disabled>
                Otros · Próximamente
              </option>
            </Select>
          </FormField>
        </div>
        {tipo === "" && (
          <div className="flex gap-2">
            <Button variant="secondary" onClick={onCerrar}>
              Cancelar
            </Button>
          </div>
        )}
        {tipo === "cobranza" &&
          (plan === null ? (
            <>
              <InlineMessage tone="danger">No pudimos leer el Plan de cuentas. Recargá la página para cargar una cobranza.</InlineMessage>
              <div>
                <Button variant="secondary" onClick={onCerrar}>
                  Cerrar
                </Button>
              </div>
            </>
          ) : (
            <CobranzaForm today={today} clientes={clientes} plan={plan} onCerrar={onCerrar} onCambio={onCambio} {...inc} />
          ))}
      </CardContent>
    </Card>
  );
}

type Pendientes = { estado: "nada" } | { estado: "cargando" } | { estado: "error"; mensaje: string } | { estado: "ok"; data: PendientesDeCobranza };
type Envio = { estado: "libre" } | { estado: "enviando" } | { estado: "resultado"; r: Exclude<RespuestaCobranza, { tipo: "exito" }> };
type Exito = CobranzaRegistrada & { cliente: string; comprobantes: Record<string, string> };

/** Mensaje de error de una lectura de pendientes: el del servidor tal cual; 401/403 con texto propio. */
function mensajePendientes(status: number, error: string | undefined): string {
  if (status === 401) return RESPUESTA_MESSAGES.sesion;
  if (status === 403) return "No tenés permiso para ver las ventas pendientes.";
  return error ?? "No pudimos cargar las ventas pendientes.";
}

function CobranzaForm({
  today,
  clientes,
  plan,
  onCerrar,
  onCambio,
  inciertas,
  movimientosAlDia,
  onIncierta,
  onRevisada,
}: {
  today: string;
  clientes: readonly { id: string; nombre: string }[];
  plan: readonly CuentaPlan[];
  onCerrar: () => void;
  onCambio: () => void;
} & PropsInciertas) {
  const uid = useId();
  const [form, setForm] = useState<FormCobranza>(() => formVacio(today));
  // requestId: uno por formulario; se conserva en los reintentos y cambia solo tras un 201 o «Empezar de nuevo».
  const requestId = useRef<string | null>(null);
  if (requestId.current == null) requestId.current = nuevoRequestId();
  const enviandoRef = useRef(false);
  const [pend, setPend] = useState<Pendientes>({ estado: "nada" });
  const [envio, setEnvio] = useState<Envio>({ estado: "libre" });
  const [exito, setExito] = useState<Exito | null>(null);
  /** Después de un 500 o de un error de red sin respuesta: el formulario no se envía más. */
  const [incierta, setIncierta] = useState(false);
  const [aviso, setAviso] = useState<string | null>(null);
  const [busqueda, setBusqueda] = useState("");
  const [tocados, setTocados] = useState<Set<string>>(() => new Set());
  /**
   * Por Cliente, generaciones de sus registros inciertos en ESTE formulario (0 si el registro ya existía al
   * abrirlo) y la generación que cubre su última lectura de pendientes que terminó bien (la vigente al EMPEZAR).
   */
  const genPend = useRef<Record<string, number>>({});
  const [genRegistro, setGenRegistro] = useState<Record<string, number>>({});
  const [pendHasta, setPendHasta] = useState<Record<string, number>>({});
  const seq = useRef(0);
  const panelResultado = useRef<HTMLDivElement>(null);
  const panelExito = useRef<HTMLDivElement>(null);
  /** A qué panel va el foco después de enviar (n: para que cada envío lo vuelva a mover). */
  const [foco, setFoco] = useState<{ a: "resultado" | "exito"; n: number } | null>(null);
  const enfocar = (a: "resultado" | "exito") => setFoco((f) => ({ a, n: (f?.n ?? 0) + 1 }));

  const cajas = useMemo(() => cuentasCaja(plan), [plan]);
  const opcionesRet = useMemo(() => cuentasRetencion(plan), [plan]);
  const datos = pend.estado === "ok" ? pend.data : null;
  const cliente = datos && datos.cliente.id === form.clienteId ? datos.cliente : null;
  const bloqueada = Boolean(datos && datos.cobranzasIncompletas.length > 0);
  const ventas = useMemo(() => (cliente ? datos!.ventas : []), [cliente, datos]);
  const ev = useMemo(() => evaluarCobranza(form, { cliente, ventas, plan, bloqueada }), [form, cliente, ventas, plan, bloqueada]);
  const enviando = envio.estado === "enviando";
  const congelado = enviando || incierta;
  /** Una cobranza anterior de este Cliente quedó incierta: no se registra otra hasta revisarla. */
  const registro: OperacionIncierta | undefined = form.clienteId ? inciertas[form.clienteId] : undefined;
  const revisable = Boolean(registro) && !incierta && (pendHasta[form.clienteId] ?? -1) >= (genRegistro[form.clienteId] ?? 0) && movimientosAlDia(form.clienteId);

  useEffect(() => {
    if (foco?.a === "resultado") panelResultado.current?.focus();
    if (foco?.a === "exito") panelExito.current?.focus();
  }, [foco]);

  const cargarPendientes = useCallback(async (clienteId: string, despues?: (d: PendientesDeCobranza) => void) => {
    const mio = ++seq.current;
    const gen = genPend.current[clienteId] ?? 0;
    setPend({ estado: "cargando" });
    const res = await getApi(`/api/admin/tesoreria/pendientes${query({ tipo: "cobranza", cliente: clienteId })}`);
    if (mio !== seq.current) return;
    if (!res.ok) return setPend({ estado: "error", mensaje: mensajePendientes(res.status, res.error) });
    const d = res.data as unknown as PendientesDeCobranza;
    const data: PendientesDeCobranza = {
      tipo: "cobranza",
      cliente: d.cliente,
      ventas: Array.isArray(d.ventas) ? d.ventas : [],
      noDisponibles: Array.isArray(d.noDisponibles) ? d.noDisponibles : [],
      cobranzasIncompletas: Array.isArray(d.cobranzasIncompletas) ? d.cobranzasIncompletas : [],
    };
    setPend({ estado: "ok", data });
    setPendHasta((m) => ({ ...m, [clienteId]: Math.max(m[clienteId] ?? -1, gen) }));
    despues?.(data);
  }, []);

  const tocar = (campo: string) => setTocados((t) => (t.has(campo) ? t : new Set(t).add(campo)));
  const ver = (campo: string, error: string | undefined, valor: string) => (error && (tocados.has(campo) || valor.trim() !== "") ? error : undefined);
  const cambiar = (parcial: Partial<FormCobranza>) => setForm((f) => ({ ...f, ...parcial }));

  function elegirCliente(id: string) {
    // Con un envío en curso el Cliente no cambia: el resultado se maneja para el que se envió.
    if (enviandoRef.current) return;
    setAviso(null);
    if (envio.estado === "resultado" && envio.r.tipo !== "incierta") setEnvio({ estado: "libre" });
    setForm((f) => ({ ...f, clienteId: id, marcadas: {}, ...(f.importeTocado ? {} : { importe: "" }) }));
    if (id) void cargarPendientes(id);
    else {
      seq.current++;
      setPend({ estado: "nada" });
    }
  }

  function marcar(id: string, saldo: number, si: boolean) {
    setForm((f) => {
      const marcadas = { ...f.marcadas };
      if (si) marcadas[id] = centavosATexto(saldo);
      else delete marcadas[id];
      return { ...f, marcadas };
    });
  }

  function actualizarSaldos() {
    if (!form.clienteId) return;
    void cargarPendientes(form.clienteId, (d) => {
      const r = conservarMarcadas(form.marcadas, d.ventas);
      setForm((f) => ({ ...f, marcadas: r.marcadas }));
      const partes = [
        r.ajustadas.length > 0 ? `Se ajustó al saldo actual: ${r.ajustadas.join(", ")}.` : "",
        r.quitadas.length > 0 ? `Se quitaron ${r.quitadas.length === 1 ? "una venta que ya no se puede" : `${r.quitadas.length} ventas que ya no se pueden`} cobrar.` : "",
      ].filter(Boolean);
      setAviso(partes.length > 0 ? `Saldos actualizados. ${partes.join(" ")}` : "Saldos actualizados.");
      setEnvio({ estado: "libre" });
    });
  }

  function empezarDeNuevo() {
    requestId.current = nuevoRequestId();
    setForm(formVacio(today));
    setTocados(new Set());
    setBusqueda("");
    setAviso(null);
    setEnvio({ estado: "libre" });
    seq.current++;
    setPend({ estado: "nada" });
  }

  /** «Ya revisé, continuar»: se borra el registro y el formulario arranca limpio con un requestId nuevo. */
  function revisada() {
    if (!registro || !revisable) return;
    onRevisada(registro.clienteId);
    requestId.current = nuevoRequestId();
    setForm((f) => formVacio(f.fecha, f.clienteId));
    setTocados(new Set());
    setAviso(null);
    setExito(null);
    setEnvio({ estado: "libre" });
  }

  async function enviar() {
    if (enviandoRef.current || incierta || bloqueada || registro || !ev.cuerpo || !cliente) return;
    enviandoRef.current = true;
    const comprobantes = Object.fromEntries(ventas.map((v) => [v.id, v.comprobante]));
    const clienteNombre = cliente.nombre;
    const clienteId = form.clienteId;
    setEnvio({ estado: "enviando" });
    setAviso(null);
    const res = await callApi("POST", "/api/admin/tesoreria/cobranzas", { requestId: requestId.current, ...ev.cuerpo });
    const r = clasificarRespuesta(res.status, res.data);
    enviandoRef.current = false;
    if (r.tipo === "exito") {
      requestId.current = nuevoRequestId();
      setExito({ ...r.data, cliente: clienteNombre, comprobantes });
      setEnvio({ estado: "libre" });
      setForm((f) => formVacio(f.fecha, clienteId));
      setTocados(new Set());
      enfocar("exito");
      void cargarPendientes(clienteId);
      onCambio();
      return;
    }
    // Antes que nada: el registro del Cliente que ENVIÓ (sobrevive a cerrar el formulario y a recargar la página).
    // También con un 409 «en curso» o «repetido»: ese requestId ya escribió o está escribiendo, y un requestId
    // nuevo (otro formulario, «Empezar de nuevo») podría duplicar la cobranza.
    const yaEscribio = r.tipo === "conflicto" && (r.variante === "enCurso" || r.variante === "repetido");
    if (r.tipo === "incierta" || yaEscribio) {
      onIncierta({ clienteId, clienteNombre, creadaEn: new Date().toISOString(), mensaje: r.mensaje });
      const gen = (genPend.current[clienteId] ?? 0) + 1;
      genPend.current[clienteId] = gen;
      setGenRegistro((m) => ({ ...m, [clienteId]: gen }));
      onCambio();
    }
    if (r.tipo === "incierta") setIncierta(true);
    setExito(null);
    setEnvio({ estado: "resultado", r });
    enfocar("resultado");
    // Después de un resultado incierto o de cualquier 409, se releen los pendientes: así el banner de cobranza
    // incompleta del servidor nunca queda oculto.
    if (r.tipo === "incierta" || r.tipo === "conflicto") void cargarPendientes(clienteId);
  }

  const filtrados = useMemo(() => {
    const q = busqueda.trim().toLocaleLowerCase("es");
    const lista = q ? clientes.filter((c) => c.nombre.toLocaleLowerCase("es").includes(q)) : clientes;
    // El elegido sigue en la lista aunque no coincida con la búsqueda.
    const elegido = clientes.find((c) => c.id === form.clienteId);
    return elegido && !lista.includes(elegido) ? [elegido, ...lista] : lista;
  }, [clientes, busqueda, form.clienteId]);

  const marcadasN = Object.keys(form.marcadas).length;
  const enTope = marcadasN >= MAX_VENTAS_POR_COBRANZA;
  const notaMoneda = `${uid}-moneda`;
  const notaTope = `${uid}-tope`;
  const saldoPorMoneda = (["ARS", "USD"] as const).flatMap((m) => {
    const s = ventas.filter((v) => v.moneda === m).reduce((a, v) => a + v.saldo, 0);
    return s > 0 ? [conMoneda(s, m)] : [];
  });
  const caja = cajas.find((c) => c.id === form.cuentaId);
  const sugerido = !form.importeTocado && ev.caso === "ARS/ARS" && ev.importeMostrado !== "";

  return (
    <div className="flex flex-col gap-5">
      {bloqueada && datos && (
        <InlineMessage tone="danger" title={datos.cobranzasIncompletas.length === 1 ? "Este cliente tiene una cobranza incompleta" : "Este cliente tiene cobranzas incompletas"}>
          <ul className="list-disc pl-5">
            {datos.cobranzasIncompletas.map((c) => (
              <li key={c.movimientoId}>
                Movimiento <span className="font-mono">{c.movimientoId}</span>: {c.motivo}
              </li>
            ))}
          </ul>
          <p className="mt-1">
            No se le pueden registrar cobranzas nuevas hasta repararla. Avisá al administrador del sistema para que corra <span className="font-mono">setup:tesoreria-contabilidad --verify</span>; la reparación desde la app llega más adelante.
          </p>
        </InlineMessage>
      )}

      {exito && <PanelExito exito={exito} refPanel={panelExito} onCerrar={() => setExito(null)} />}

      {envio.estado === "resultado" && (
        <PanelResultado
          r={envio.r}
          refPanel={panelResultado}
          onReintentar={() => void enviar()}
          puedeReintentar={Boolean(ev.cuerpo) && !bloqueada}
          onActualizar={actualizarSaldos}
          onEmpezar={empezarDeNuevo}
          onCerrar={onCerrar}
        />
      )}

      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void enviar();
        }}
        className="flex flex-col gap-5"
        aria-busy={enviando}
      >
        <fieldset disabled={congelado} className="flex min-w-0 flex-col gap-5">
          <legend className="sr-only">Cobranza</legend>
          <div className="grid gap-4 md:grid-cols-3">
            <FormField label="Fecha" required error={ver("fecha", ev.errores.fecha, form.fecha)}>
              <Input type="date" value={form.fecha} onChange={(e) => cambiar({ fecha: e.target.value })} onBlur={() => tocar("fecha")} />
            </FormField>
            <div className="flex flex-col gap-1.5 md:col-span-2">
              <label htmlFor={`${uid}-buscar`} className="text-sm font-medium text-text">
                Buscar cliente
              </label>
              <Input id={`${uid}-buscar`} value={busqueda} onChange={(e) => setBusqueda(e.target.value)} placeholder="Escribí parte del nombre…" autoComplete="off" />
              <FormField label="Cliente" required>
                <Select value={form.clienteId} onChange={(e) => elegirCliente(e.target.value)} placeholder={filtrados.length === 0 ? "Ningún cliente coincide" : "Elegí el cliente"} options={filtrados.map((c) => ({ value: c.id, label: inciertas[c.id] ? `${c.nombre} — resultado incierto` : c.nombre }))} />
              </FormField>
            </div>
          </div>

          {registro && (
            <div role="alert" data-incierta={registro.clienteId} className="flex gap-3 rounded-md border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <div className="flex flex-col gap-2 text-text">
                <p className="font-medium text-danger">
                  La última cobranza de este cliente quedó con resultado incierto ({formatDateTime(registro.creadaEn)}). Antes de registrar otra, revisá en «Movimientos con asiento contable» si se registró.
                </p>
                <p className="whitespace-pre-wrap break-words">{registro.mensaje}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={revisada} disabled={!revisable}>
                    Ya revisé, continuar
                  </Button>
                  {!revisable && <span className="text-xs text-muted">{incierta ? "Cerrá este formulario y abrí uno nuevo para continuar." : "Se habilita cuando se recargan las ventas pendientes y los movimientos."}</span>}
                </div>
              </div>
            </div>
          )}

          {pend.estado === "cargando" && (
            <p role="status" className="text-sm text-muted">
              Cargando las ventas pendientes…
            </p>
          )}
          {pend.estado === "error" && <InlineMessage tone="danger">{pend.mensaje}</InlineMessage>}
          {aviso && <InlineMessage tone="info">{aviso}</InlineMessage>}

          {cliente && datos && (
            <section aria-labelledby={`${uid}-ventas`} className="flex flex-col gap-2">
              <h3 id={`${uid}-ventas`} className="text-base font-semibold text-strong">
                Ventas con saldo pendiente
              </h3>
              {ventas.length > 0 && (
                <p className="text-sm text-muted">
                  Saldo pendiente de {cliente.nombre}: {saldoPorMoneda.join(" · ")} ({ventas.length} {ventas.length === 1 ? "venta" : "ventas"}).
                </p>
              )}
              <p id={notaMoneda} className="text-xs text-muted">
                {COBRANZA_FORM_MESSAGES.monedas}
                {ev.monedaVentas ? `: esta cobra ventas en ${ev.monedaVentas === "USD" ? "dólares" : "pesos"}.` : "."}
              </p>
              {enTope && (
                <p id={notaTope} role="status" className="text-xs text-text">
                  {COBRANZA_FORM_MESSAGES.topeVentas}
                </p>
              )}
              <Table>
                <TableHead>
                  <tr>
                    <TableHeaderCell>
                      <span className="sr-only">Cobrar</span>
                    </TableHeaderCell>
                    <TableHeaderCell>Comprobante</TableHeaderCell>
                    <TableHeaderCell>Fecha</TableHeaderCell>
                    <TableHeaderCell>Moneda</TableHeaderCell>
                    <TableHeaderCell className="text-right">Total</TableHeaderCell>
                    <TableHeaderCell className="text-right">Aplicado</TableHeaderCell>
                    <TableHeaderCell className="text-right">Saldo</TableHeaderCell>
                    <TableHeaderCell>Importe aplicado</TableHeaderCell>
                  </tr>
                </TableHead>
                <TableBody>
                  {ventas.length === 0 ? (
                    <TableEmpty colSpan={8}>Este cliente no tiene ventas con saldo pendiente para cobrar.</TableEmpty>
                  ) : (
                    ventas.map((v) => {
                      const marcada = v.id in form.marcadas;
                      const otraMoneda = ev.monedaVentas !== null && v.moneda !== ev.monedaVentas;
                      const deshabilitada = !marcada && (otraMoneda || enTope || bloqueada);
                      const errorId = `${uid}-err-${v.id}`;
                      const inputId = `${uid}-imp-${v.id}`;
                      const error = marcada ? ev.errores.ventas[v.id] : undefined;
                      return (
                        <TableRow key={v.id} data-venta={v.id} className={cn(deshabilitada && "text-muted")}>
                          <TableCell>
                            <input
                              type="checkbox"
                              className="size-4 cursor-pointer rounded border-line bg-surface disabled:cursor-not-allowed disabled:opacity-50"
                              checked={marcada}
                              disabled={deshabilitada}
                              title={otraMoneda && !marcada ? COBRANZA_FORM_MESSAGES.monedas : undefined}
                              aria-label={`Cobrar ${v.comprobante}`}
                              aria-describedby={otraMoneda && !marcada ? notaMoneda : enTope && !marcada ? notaTope : undefined}
                              onChange={(e) => marcar(v.id, v.saldo, e.target.checked)}
                            />
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {v.comprobante}
                            {otraMoneda && !marcada && <span className="block text-xs">Otra moneda</span>}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">{displayDate(v.fecha)}</TableCell>
                          <TableCell>{v.moneda}</TableCell>
                          <TableCell numeric className="whitespace-nowrap">{conMoneda(v.total, v.moneda)}</TableCell>
                          <TableCell numeric className="whitespace-nowrap">{conMoneda(v.aplicado, v.moneda)}</TableCell>
                          <TableCell numeric className="whitespace-nowrap font-medium">{conMoneda(v.saldo, v.moneda)}</TableCell>
                          <TableCell className="min-w-56">
                            {marcada && (
                              <div className="flex flex-col gap-1">
                                <label htmlFor={inputId} className="sr-only">
                                  Importe aplicado a {v.comprobante} ({v.moneda})
                                </label>
                                <div className="flex items-center gap-2">
                                  <span className="text-xs text-muted" aria-hidden="true">
                                    {v.moneda === "USD" ? "US$" : "$"}
                                  </span>
                                  <Input
                                    id={inputId}
                                    inputMode="decimal"
                                    className="h-8 w-32 text-right"
                                    value={form.marcadas[v.id]}
                                    aria-invalid={error ? true : undefined}
                                    aria-describedby={error ? errorId : undefined}
                                    onChange={(e) => setForm((f) => ({ ...f, marcadas: { ...f.marcadas, [v.id]: e.target.value } }))}
                                  />
                                  <Button variant="ghost" size="sm" onClick={() => setForm((f) => ({ ...f, marcadas: { ...f.marcadas, [v.id]: centavosATexto(v.saldo) } }))} aria-label={`Saldo total de ${v.comprobante}`}>
                                    Saldo total
                                  </Button>
                                </div>
                                {error && (
                                  <p id={errorId} className="text-xs text-danger">
                                    {error}
                                  </p>
                                )}
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
              {datos.noDisponibles.length > 0 && (
                <details className="rounded-lg border border-line bg-card px-4 py-3 text-sm">
                  <summary className="cursor-pointer font-medium text-text">No se pueden cobrar ({datos.noDisponibles.length})</summary>
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {datos.noDisponibles.map((n) => (
                      <li key={n.id}>
                        <span className="text-text">{n.comprobante}</span>
                        {n.fecha && <span className="text-muted"> · {displayDate(n.fecha)}</span>}
                        <span className="text-muted"> · {n.motivo}</span>
                        {n.motivo === SALDO_NOTAS.sinAsiento && <span className="block text-xs text-muted">Asignale una categoría en Ventas › editar para generar su asiento.</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </section>
          )}

          <div className="grid gap-4 md:grid-cols-3">
            <FormField label="Cuenta de Caja y Bancos" required error={ver("cuenta", ev.errores.cuenta, form.cuentaId)} hint="Donde entra el dinero. Su moneda es la del importe cobrado.">
              <Select
                value={form.cuentaId}
                onChange={(e) => cambiar({ cuentaId: e.target.value })}
                onBlur={() => tocar("cuenta")}
                placeholder={cajas.length === 0 ? "No hay cuentas 1.1.1 activas" : "Elegí la cuenta"}
                options={cajas.map((c) => ({ value: c.id, label: `${etiquetaCuenta(c)} · ${c.moneda}` }))}
              />
            </FormField>
            <FormField
              label={`Importe cobrado (${caja ? caja.moneda : "moneda de la cuenta"})`}
              required
              error={ver("importe", ev.errores.importe, form.importeTocado ? form.importe : "")}
              hint={sugerido ? "Sugerido: total aplicado menos retenciones. Podés cambiarlo." : caja ? `En ${caja.moneda === "USD" ? "dólares" : "pesos"}, la moneda de la cuenta.` : undefined}
            >
              <div className="flex items-center gap-2">
                <span className="text-sm text-muted" aria-hidden="true">
                  {caja ? (caja.moneda === "USD" ? "US$" : "$") : "¤"}
                </span>
                <Input
                  inputMode="decimal"
                  placeholder="0,00"
                  value={ev.importeMostrado}
                  onChange={(e) => cambiar({ importe: e.target.value, importeTocado: true })}
                  onBlur={() => tocar("importe")}
                />
              </div>
            </FormField>
            {ev.conTc && (
              <FormField label="TC asignado" required error={ver("tc", ev.errores.tc, form.tc)} hint={ev.explicacionTc ?? "Con dólares, cargá el TC del día (hasta 4 decimales)."}>
                <Input inputMode="decimal" placeholder="0,0000" value={form.tc} onChange={(e) => cambiar({ tc: e.target.value })} onBlur={() => tocar("tc")} />
              </FormField>
            )}
          </div>

          <fieldset className="flex min-w-0 flex-col gap-3">
            <legend className="text-sm font-medium text-text">Retenciones sufridas (en pesos)</legend>
            {form.retenciones.length === 0 && <p className="text-xs text-muted">Sin retenciones.</p>}
            {form.retenciones.map((r, i) => {
              const e = ev.errores.retenciones[r.key] ?? {};
              return (
                <div key={r.key} className="grid items-start gap-3 md:grid-cols-[2fr_1fr_auto]" data-retencion={i + 1}>
                  <FormField label={`Cuenta de la retención ${i + 1}`} error={ver(`ret-c-${r.key}`, e.cuenta, r.cuentaId)}>
                    <Select
                      value={r.cuentaId}
                      onChange={(ev2) => cambiar({ retenciones: form.retenciones.map((x) => (x.key === r.key ? { ...x, cuentaId: ev2.target.value } : x)) })}
                      onBlur={() => tocar(`ret-c-${r.key}`)}
                      placeholder="Elegí la cuenta"
                      options={opcionesRet.map((c) => ({ value: c.id, label: etiquetaCuenta(c) }))}
                    />
                  </FormField>
                  <FormField label={`Importe de la retención ${i + 1} ($)`} error={ver(`ret-i-${r.key}`, e.importe, r.importe)}>
                    <Input
                      inputMode="decimal"
                      placeholder="0,00"
                      value={r.importe}
                      onChange={(ev2) => cambiar({ retenciones: form.retenciones.map((x) => (x.key === r.key ? { ...x, importe: ev2.target.value } : x)) })}
                      onBlur={() => tocar(`ret-i-${r.key}`)}
                    />
                  </FormField>
                  <Button variant="ghost" size="sm" className="md:mt-7" aria-label={`Quitar la retención ${i + 1}`} onClick={() => cambiar({ retenciones: form.retenciones.filter((x) => x.key !== r.key) })}>
                    <Trash2 aria-hidden="true" className="size-4" />
                  </Button>
                </div>
              );
            })}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="secondary"
                size="sm"
                disabled={form.retenciones.length >= MAX_RETENCIONES_POR_COBRANZA}
                onClick={() => cambiar({ retenciones: [...form.retenciones, { key: nuevoRequestId(), cuentaId: "", importe: "" }] })}
              >
                <Plus aria-hidden="true" className="size-4" />
                Agregar retención
              </Button>
              {form.retenciones.length >= MAX_RETENCIONES_POR_COBRANZA && <span className="text-xs text-muted">{COBRANZA_FORM_MESSAGES.topeRetenciones}</span>}
            </div>
          </fieldset>

          <FormField label="Descripción" id={`${uid}-desc`} error={ev.errores.descripcion}>
            <textarea
              id={`${uid}-desc`}
              value={form.descripcion}
              maxLength={MAX_DESCRIPCION}
              rows={2}
              onChange={(e) => cambiar({ descripcion: e.target.value })}
              className={cn(controlClasses, "h-auto min-h-16 py-2")}
            />
          </FormField>
        </fieldset>

        <VistaPreviaAsiento vista={ev.vista} />

        <div className="flex flex-col gap-2">
          {ev.faltan.length > 0 && !incierta && (
            <p id={`${uid}-faltan`} className="text-xs text-muted" aria-live="polite">
              Para registrar falta: {ev.faltan.join("; ")}.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={!ev.cuerpo || enviando || incierta || bloqueada || Boolean(registro)} aria-describedby={ev.faltan.length > 0 ? `${uid}-faltan` : undefined}>
              {enviando ? "Registrando…" : "Registrar cobranza"}
            </Button>
            <Button variant="secondary" onClick={empezarDeNuevo} disabled={congelado}>
              <RotateCcw aria-hidden="true" className="size-4" />
              Empezar de nuevo
            </Button>
            <Button variant="secondary" onClick={onCerrar} disabled={enviando}>
              {incierta ? "Cerrar formulario" : "Cancelar"}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

function PanelExito({ exito, refPanel, onCerrar }: { exito: Exito; refPanel: React.RefObject<HTMLDivElement | null>; onCerrar: () => void }) {
  return (
    <div ref={refPanel} tabIndex={-1} role="status" aria-label="Cobranza registrada" className="flex flex-col gap-2 rounded-md border border-success/40 bg-success/10 px-4 py-3 text-sm text-text outline-none focus-visible:ring-2 focus-visible:ring-accent">
      <div className="flex items-start justify-between gap-3">
        <p className="flex items-center gap-2 font-medium text-success">
          <CircleCheck aria-hidden="true" className="size-4" />
          Cobranza registrada · {exito.cliente}
        </p>
        <Button variant="ghost" size="sm" onClick={onCerrar} aria-label="Cerrar el aviso de la cobranza registrada">
          <X aria-hidden="true" className="size-4" />
        </Button>
      </div>
      <p>
        Movimiento <span className="font-mono">{exito.movimientoId}</span> ·{" "}
        <Link href={rutaAsiento(exito.asientoId)} className="text-accent-text hover:underline">
          Ver asiento
        </Link>
      </p>
      <ul className="flex flex-col gap-0.5">
        {exito.ventas.map((v) => (
          <li key={v.ventaId}>
            {exito.comprobantes[v.ventaId] ?? v.ventaId}: aplicado {conMoneda(v.aplicado, exito.moneda)} · saldo {conMoneda(v.saldo, exito.moneda)} · {v.estado}
          </li>
        ))}
      </ul>
      {exito.diferencia && (
        <p>
          Diferencia de cambio: {exito.diferencia.lado === "ganancia" ? "ganancia" : "pérdida"} de {conMoneda(exito.diferencia.importe, "ARS")}.
        </p>
      )}
    </div>
  );
}

function PanelResultado({
  r,
  refPanel,
  onReintentar,
  puedeReintentar,
  onActualizar,
  onEmpezar,
  onCerrar,
}: {
  r: Exclude<RespuestaCobranza, { tipo: "exito" }>;
  refPanel: React.RefObject<HTMLDivElement | null>;
  onReintentar: () => void;
  puedeReintentar: boolean;
  onActualizar: () => void;
  onEmpezar: () => void;
  onCerrar: () => void;
}) {
  const titulo =
    r.tipo === "incierta"
      ? "No sabemos si la cobranza quedó registrada"
      : r.tipo === "reintentable"
        ? RESPUESTA_MESSAGES.reintentable
        : r.tipo === "conflicto"
          ? "No se registró la cobranza"
          : r.tipo === "sesion" || r.tipo === "permiso"
            ? "No se registró la cobranza"
            : "Revisá los datos: no se registró la cobranza";
  return (
    <div ref={refPanel} tabIndex={-1} role="alert" data-resultado={r.tipo} className="flex gap-3 rounded-md border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger outline-none focus-visible:ring-2 focus-visible:ring-accent">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="flex flex-col gap-2 text-text">
        <p className="font-medium text-danger">{titulo}</p>
        <p className="whitespace-pre-wrap break-words">{r.mensaje}</p>
        {r.tipo === "incierta" && <p className="font-medium">{RESPUESTA_MESSAGES.noVuelvas}</p>}
        <div className="flex flex-wrap gap-2">
          {r.tipo === "reintentable" && (
            <Button size="sm" onClick={onReintentar} disabled={!puedeReintentar}>
              Reintentar
            </Button>
          )}
          {r.tipo === "conflicto" && r.variante === "repetido" && (
            <Button size="sm" variant="secondary" onClick={onEmpezar}>
              Empezar de nuevo
            </Button>
          )}
          {r.tipo === "conflicto" && r.variante === "saldo" && (
            <Button size="sm" variant="secondary" onClick={onActualizar}>
              Actualizar saldos
            </Button>
          )}
          {r.tipo === "incierta" && (
            <Button size="sm" variant="secondary" onClick={onCerrar}>
              Cerrar formulario
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function VistaPreviaAsiento({ vista }: { vista: ReturnType<typeof evaluarCobranza>["vista"] }) {
  const id = useId();
  const cuadra = vista.estado === "ok" && vista.debe === vista.haber;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2" data-vista={vista.estado}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={id} className="text-base font-semibold text-strong">
          Vista previa del asiento
        </h3>
        {vista.estado !== "incompleta" && (
          <p aria-live="polite" className={cn("flex items-center gap-1.5 text-sm font-medium", cuadra ? "text-success" : "text-danger")} data-cuadra={cuadra ? "si" : "no"}>
            {cuadra ? <CircleCheck aria-hidden="true" className="size-4" /> : <CircleAlert aria-hidden="true" className="size-4" />}
            {cuadra ? "Cuadra" : "No cuadra"}
          </p>
        )}
      </div>
      <p className="text-xs text-muted">Informativa: al registrar, el servidor vuelve a validar todo con los saldos de ese momento.</p>
      {vista.estado === "incompleta" && <p className="text-sm text-muted">{vista.mensaje}</p>}
      {vista.estado === "rechazada" && <InlineMessage tone="danger">{vista.mensaje}</InlineMessage>}
      {vista.estado === "ok" && (
        <Table>
          <TableHead>
            <tr>
              <TableHeaderCell>Cuenta</TableHeaderCell>
              <TableHeaderCell>Cliente / comprobante</TableHeaderCell>
              <TableHeaderCell>Moneda original y TC</TableHeaderCell>
              <TableHeaderCell className="text-right">Debe ($)</TableHeaderCell>
              <TableHeaderCell className="text-right">Haber ($)</TableHeaderCell>
            </tr>
          </TableHead>
          <TableBody>
            {vista.lineas.map((l) => (
              <TableRow key={l.orden} data-rol={l.rol}>
                <TableCell>
                  {l.cuenta}
                  {l.rol === "diferencia" && <span className="block text-xs text-muted">Diferencia de cambio: {l.haber > 0 ? "ganancia" : "pérdida"}</span>}
                  {l.rol === "retencion" && <span className="block text-xs text-muted">Retención sufrida</span>}
                </TableCell>
                <TableCell>
                  {l.cliente ?? "—"}
                  {l.comprobante && <span className="block text-xs text-muted">{l.comprobante}</span>}
                </TableCell>
                <TableCell className="whitespace-nowrap">{monedaYTc(l)}</TableCell>
                <TableCell numeric className="whitespace-nowrap">{l.debe ? centavosATexto(l.debe) : ""}</TableCell>
                <TableCell numeric className="whitespace-nowrap">{l.haber ? centavosATexto(l.haber) : ""}</TableCell>
              </TableRow>
            ))}
            <TableRow className="font-medium">
              <TableCell colSpan={3}>Totales</TableCell>
              <TableCell numeric className="whitespace-nowrap">{centavosATexto(vista.debe)}</TableCell>
              <TableCell numeric className="whitespace-nowrap">{centavosATexto(vista.haber)}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      )}
      {vista.estado === "ok" && vista.diferencia && (
        <p className="text-sm text-text">
          Diferencia de cambio: {vista.diferencia.lado === "ganancia" ? "ganancia" : "pérdida"} de {conMoneda(vista.diferencia.importe, "ARS")}.
        </p>
      )}
    </section>
  );
}

const monedaYTc = (l: LineaVista) => (l.monedaOriginal === "USD" ? `${conMoneda(l.importeOriginal, "USD")} × ${tcATexto(l.tc)}` : "ARS");
