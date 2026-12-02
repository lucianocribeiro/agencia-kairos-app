/**
 * Saldos contables (CC-F6-03b · Mayores y Balance). Client-safe y puro: sin I/O, importes en centavos
 * enteros de ARS (y de USD para el saldo en dólares). Solo lectura: nada de esto escribe.
 *
 * - **Naturaleza** (se deriva del código, nunca del Tipo guardado): Activo (rubro 1) y Egreso (rubro 5)
 *   son deudoras: saldo = Debe − Haber. Pasivo (2), PN (3) e Ingreso (4) son acreedoras: saldo = Haber −
 *   Debe. El rubro 6 sigue a su subgrupo: 6.1 activo, 6.2 pasivo, 6.3 ingreso y 6.4 egreso.
 * - **Regularizadoras** (marca Regularizadora del Plan de cuentas): no se invierte nada. Su saldo es el
 *   que resulta de su propio movimiento con la naturaleza de su rubro: un saldo acreedor dentro del
 *   Activo se ve negativo y el total del Activo lo resta.
 * - **Jerarquía** por código (`padreDe`, que tolera saltos de nivel: 3.1.1.01 cuelga de 3.1). Los títulos
 *   suman a sus hijos. Una cuenta de nivel > 1 sin ninguna madre en el plan se informa
 *   (`cuentasSinMadre`) y se muestra en la raíz; nunca se oculta.
 * - **Acumulación**: las patrimoniales (1 a 3, 6.1 y 6.2) desde el primer asiento; las de resultado (4,
 *   5, 6.3 y 6.4) desde el primer día del ejercicio de la fecha de corte. Sin asiento de refundición
 *   (no es de esta fase), los resultados de ejercicios anteriores no están en ninguna cuenta: se muestran
 *   como una fila calculada dentro del PN, así Activo = Pasivo + PN sigue cerrando.
 * - **Secciones**: el rubro 6 (No documentado) nunca se mezcla con los libros formales. Va en su propia
 *   sección, con su propio resultado y sus propios controles.
 * - **Moneda**: todo en ARS (Debe/Haber). Las cuentas con Moneda USD muestran además el saldo acumulado en
 *   USD, con el importe original de sus líneas en USD y la misma regla de signo.
 */
import { formatNumber, isoToDisplayDate } from "@/lib/format";

import { CLASE_POR_DEFECTO, CLASES_FILTRO, type CeldaDiario, type ClaseFiltro, type TipoColumnaDiario } from "./diario";
import { inicioEjercicio, type CierreEjercicio } from "./numeracion";
import { compararCodigos, etiquetaCuenta, nivelDe, padreDe, rubroDe, RUBROS_ER } from "./plan-de-cuentas";

// ── Naturaleza y grupos ─────────────────────────────────────────────────────

export type GrupoCuenta = "activo" | "pasivo" | "pn" | "ingreso" | "egreso";
export type Naturaleza = "deudora" | "acreedora";
export type Seccion = "normal" | "noDocumentado";

const GRUPO_POR_RUBRO: readonly GrupoCuenta[] = ["activo", "pasivo", "pn", "ingreso", "egreso"];
const GRUPO_RUBRO_6: Readonly<Record<string, GrupoCuenta>> = { "1": "activo", "2": "pasivo", "3": "ingreso", "4": "egreso" };

/** Grupo de una cuenta por su código. El título «6» (mezcla de grupos) y un código raro → null. */
export function grupoDe(codigo: string): GrupoCuenta | null {
  const s = codigo.split(".");
  const rubro = Number(s[0]);
  if (rubro >= 1 && rubro <= 5) return GRUPO_POR_RUBRO[rubro - 1];
  if (rubro === 6 && s.length >= 2 && Object.hasOwn(GRUPO_RUBRO_6, s[1])) return GRUPO_RUBRO_6[s[1]];
  return null;
}

/** Deudora: Activo y Egreso (y el título «6», que no tiene grupo). Acreedora: Pasivo, PN e Ingreso. */
export function naturalezaDe(codigo: string): Naturaleza {
  const g = grupoDe(codigo);
  return g === "pasivo" || g === "pn" || g === "ingreso" ? "acreedora" : "deudora";
}

/** ¿Es de resultado (4, 5, 6.3, 6.4)? Las demás son patrimoniales. */
export function esDeResultado(codigo: string): boolean {
  const g = grupoDe(codigo);
  return g === "ingreso" || g === "egreso";
}

export const seccionDe = (codigo: string): Seccion => (rubroDe(codigo) === 6 ? "noDocumentado" : "normal");

/** Saldo con la naturaleza de la cuenta: deudora Debe − Haber, acreedora Haber − Debe. */
export const saldoNatural = (debe: number, haber: number, naturaleza: Naturaleza): number => (naturaleza === "deudora" ? debe - haber : haber - debe);

/**
 * Saldo USD de una cuenta con su naturaleza, a partir de su Debe − Haber en USD: deudora igual,
 * acreedora invertido (un Pasivo con Haber USD 1 muestra +1). La ÚNICA regla de signo USD: la usan
 * Sumas y saldos, Situación patrimonial y Mayores.
 */
export const usdConNaturaleza = (usdDebeMenosHaber: number, codigo: string): number => {
  const v = naturalezaDe(codigo) === "deudora" ? usdDebeMenosHaber : -usdDebeMenosHaber;
  return v === 0 ? 0 : v;
};

/**
 * Un título «mixto»: sus cuentas imputables no comparten naturaleza ni regla de acumulación
 * (patrimonial o de resultado). Un solo saldo acumulado no tiene sentido. Hoy, solo el título «6».
 * Se deriva de los datos (las hijas), nunca de un código fijo.
 */
export function esTituloMixto(raiz: Pick<CuentaSaldos, "imputable">, imputables: readonly Pick<CuentaSaldos, "codigo">[]): boolean {
  if (raiz.imputable) return false;
  return new Set(imputables.map((c) => `${naturalezaDe(c.codigo)}|${esDeResultado(c.codigo)}`)).size > 1;
}

// ── Entradas ────────────────────────────────────────────────────────────────

/** Una cuenta del Plan de cuentas, como la leen Mayores y Balance. */
export interface CuentaSaldos {
  id: string;
  codigo: string;
  nombre: string;
  imputable: boolean;
  moneda: string | null;
  regularizadora: boolean;
  rubroEr: string | null;
}

/** Una línea válida de un asiento Vigente, con la Fecha del asiento. Centavos enteros. */
export interface MovimientoSaldos {
  cuenta: string;
  fecha: string;
  debe: number;
  haber: number;
  moneda: string | null;
  /** Importe en moneda original (centavos de su moneda). */
  original: number | null;
}

export interface Periodo {
  desde: string;
  hasta: string;
}

export const esCuentaUsd = (c: Pick<CuentaSaldos, "moneda">) => c.moneda === "USD";

/**
 * ¿Línea en USD sin un importe original válido? Nulo, ausente, no finito o ≤ 0: suma en ARS (en todos los
 * totales y controles), queda afuera de todo saldo USD y se avisa. EL ÚNICO predicado de esto: lo usan
 * `usdDeLinea` (Sumas y saldos, Situación patrimonial y Mayor) y los conteos del aviso. Las líneas que no
 * son USD (sin moneda o ARS) no cambian: suman en ARS, nada en USD, sin aviso.
 */
export const esUsdSinOriginal = (m: { moneda: string | null; original?: number | null }) =>
  m.moneda === "USD" && !(typeof m.original === "number" && Number.isFinite(m.original) && m.original > 0);

/** Saldo en USD de una línea en USD (Debe → +, Haber → −); 0 si no es USD o no tiene un importe original válido. */
export function usdDeLinea(m: { debe: number; haber: number; moneda: string | null; original?: number | null }): number {
  if (m.moneda !== "USD" || esUsdSinOriginal(m)) return 0;
  return m.debe > 0 ? m.original! : -m.original!;
}

/** Códigos repetidos del plan (comparados como texto: 1.1.1.01 y 1.1.1.010 son distintos), en orden. */
export function codigosDuplicados(cuentas: readonly Pick<CuentaSaldos, "codigo">[]): string[] {
  const vistos = new Set<string>();
  const repetidos = new Set<string>();
  for (const c of cuentas) {
    if (vistos.has(c.codigo)) repetidos.add(c.codigo);
    vistos.add(c.codigo);
  }
  return [...repetidos].sort(compararCodigos);
}

// ── Acumulación ─────────────────────────────────────────────────────────────

/** Sumas de una cuenta. Todo en centavos. `usd*`: Debe − Haber en USD (solo líneas en USD). */
export interface SumasCuenta {
  anteriorDebe: number;
  anteriorHaber: number;
  debe: number;
  haber: number;
  usdAnterior: number;
  usdPeriodo: number;
}

export const SUMAS_CERO: Readonly<SumasCuenta> = Object.freeze({ anteriorDebe: 0, anteriorHaber: 0, debe: 0, haber: 0, usdAnterior: 0, usdPeriodo: 0 });

export interface Acumulado {
  porCuenta: Map<string, SumasCuenta>;
  /**
   * Resultados de ejercicios anteriores al de la fecha de corte que no tienen asiento de cierre
   * (Debe − Haber de las cuentas de resultado con Fecha anterior al inicio del ejercicio), por sección.
   */
  resultadosAnteriores: Record<Seccion, number>;
  /** IDs de cuenta de líneas que no están en el plan. */
  desconocidas: Set<string>;
  /** Primer día del ejercicio de la fecha de corte. */
  inicioEjercicio: string;
  /**
   * Líneas en USD sin importe original (por ID de cuenta): suman en ARS (moneda funcional) y quedan
   * afuera de todo saldo USD. `validarAsiento` no deja grabarlas: solo pasan editando Airtable a mano.
   */
  usdSinOriginal: Map<string, number>;
}

/**
 * Suma los movimientos por cuenta. Patrimoniales: anterior = Fecha < desde; período = [desde, hasta].
 * De resultado: anterior = [inicio del ejercicio de «hasta», desde); período = [máx(desde, inicio),
 * hasta]; lo anterior al inicio del ejercicio va a `resultadosAnteriores`. Fecha > hasta: no cuenta.
 */
export function acumularSaldos(cuentas: readonly CuentaSaldos[], movimientos: readonly MovimientoSaldos[], periodo: Periodo, cierre: CierreEjercicio): Acumulado {
  const porId = new Map(cuentas.map((c) => [c.id, c]));
  const inicio = inicioEjercicio(periodo.hasta, cierre);
  const porCuenta = new Map<string, SumasCuenta>();
  const resultadosAnteriores: Record<Seccion, number> = { normal: 0, noDocumentado: 0 };
  const desconocidas = new Set<string>();
  const usdSinOriginal = new Map<string, number>();
  for (const m of movimientos) {
    if (m.fecha > periodo.hasta) continue;
    const cuenta = porId.get(m.cuenta);
    if (!cuenta) {
      desconocidas.add(m.cuenta);
      continue;
    }
    const resultado = esDeResultado(cuenta.codigo);
    if (resultado && m.fecha < inicio) {
      resultadosAnteriores[seccionDe(cuenta.codigo)] += m.debe - m.haber;
      continue;
    }
    const s = porCuenta.get(m.cuenta) ?? { ...SUMAS_CERO };
    if (esUsdSinOriginal(m)) usdSinOriginal.set(m.cuenta, (usdSinOriginal.get(m.cuenta) ?? 0) + 1);
    const usd = usdDeLinea(m);
    if (m.fecha < periodo.desde) {
      s.anteriorDebe += m.debe;
      s.anteriorHaber += m.haber;
      s.usdAnterior += usd;
    } else {
      s.debe += m.debe;
      s.haber += m.haber;
      s.usdPeriodo += usd;
    }
    porCuenta.set(m.cuenta, s);
  }
  return { porCuenta, resultadosAnteriores, desconocidas, inicioEjercicio: inicio, usdSinOriginal };
}

// ── Árbol ───────────────────────────────────────────────────────────────────

/** Cuentas de nivel > 1 que no tienen ninguna madre en el plan (se muestran en la raíz). */
export function cuentasSinMadre(cuentas: readonly Pick<CuentaSaldos, "codigo">[]): string[] {
  const codigos = new Set(cuentas.map((c) => c.codigo));
  return cuentas
    .filter((c) => nivelDe(c.codigo) > 1 && padreDe(c.codigo, codigos) === null)
    .map((c) => c.codigo)
    .sort(compararCodigos);
}

/** Un nodo del árbol con sus sumas propias más las de todas sus hijas. */
export interface NodoSaldos {
  cuenta: CuentaSaldos;
  padre: string | null;
  profundidad: number;
  hijos: string[];
  sumas: SumasCuenta;
  /** Saldo USD solo si la cuenta es USD (los títulos no). */
  usd: boolean;
}

const sumar = (a: SumasCuenta, b: SumasCuenta): SumasCuenta => ({
  anteriorDebe: a.anteriorDebe + b.anteriorDebe,
  anteriorHaber: a.anteriorHaber + b.anteriorHaber,
  debe: a.debe + b.debe,
  haber: a.haber + b.haber,
  usdAnterior: a.usdAnterior + b.usdAnterior,
  usdPeriodo: a.usdPeriodo + b.usdPeriodo,
});

export const conMovimiento = (s: SumasCuenta) => s.anteriorDebe !== 0 || s.anteriorHaber !== 0 || s.debe !== 0 || s.haber !== 0;
export const saldoFinal = (s: SumasCuenta) => s.anteriorDebe + s.debe - s.anteriorHaber - s.haber;
export const saldoAnterior = (s: SumasCuenta) => s.anteriorDebe - s.anteriorHaber;
export const usdFinal = (s: SumasCuenta) => s.usdAnterior + s.usdPeriodo;

/**
 * El árbol de las cuentas con movimiento (y sus madres hasta la raíz), en orden de código. Cada nodo
 * suma lo propio y lo de sus hijas. `incluir` elige las cuentas (por ejemplo, una sección).
 */
export function arbolSaldos(cuentas: readonly CuentaSaldos[], porCuenta: ReadonlyMap<string, SumasCuenta>, incluir: (c: CuentaSaldos) => boolean): NodoSaldos[] {
  const codigos = new Set(cuentas.map((c) => c.codigo));
  const porCodigo = new Map(cuentas.map((c) => [c.codigo, c]));
  const nodos = new Map<string, NodoSaldos>();
  const nodo = (c: CuentaSaldos): NodoSaldos => {
    let n = nodos.get(c.codigo);
    if (!n) {
      const padre = padreDe(c.codigo, codigos);
      let profundidad = 0;
      for (let p = padre; p !== null; p = padreDe(p, codigos)) profundidad++;
      n = { cuenta: c, padre, profundidad, hijos: [], sumas: { ...SUMAS_CERO }, usd: esCuentaUsd(c) && c.imputable };
      nodos.set(c.codigo, n);
    }
    return n;
  };
  for (const c of cuentas) {
    const s = porCuenta.get(c.id);
    if (!s || !conMovimiento(s) || !incluir(c)) continue;
    for (let codigo: string | null = c.codigo; codigo !== null; codigo = padreDe(codigo, codigos)) {
      const n = nodo(porCodigo.get(codigo)!);
      n.sumas = sumar(n.sumas, s);
    }
  }
  for (const n of nodos.values()) if (n.padre !== null) nodos.get(n.padre)?.hijos.push(n.cuenta.codigo);
  for (const n of nodos.values()) n.hijos.sort(compararCodigos);
  return [...nodos.values()].sort((a, b) => compararCodigos(a.cuenta.codigo, b.cuenta.codigo));
}

// ── Modelo de tablas (pantalla y Excel) ─────────────────────────────────────

export interface ColumnaReporte {
  key: string;
  label: string;
  tipo: TipoColumnaDiario;
}

/**
 * Tipos de fila: «titulo» (cuenta con hijas), «cuenta» (imputable), «calculada» (no es una cuenta:
 * resultados del ejercicio o de ejercicios anteriores), «seccion» (encabezado), «subtotal» y «total».
 */
export type TipoFilaReporte = "seccion" | "titulo" | "cuenta" | "calculada" | "subtotal" | "total";

export interface FilaReporte {
  tipo: TipoFilaReporte;
  profundidad: number;
  /** Código de la cuenta (para expandir y colapsar y para abrir su Mayor). */
  codigo: string | null;
  cuentaId: string | null;
  padre: string | null;
  tieneHijos: boolean;
  /** Mayores: el asiento del movimiento («Ver asiento») y la ruta de detalle de su origen, si existe. */
  asientoId: string | null;
  origenRuta: string | null;
  celdas: CeldaDiario[];
}

export interface TablaReporte {
  /** Nombre de la hoja de Excel. */
  nombre: string;
  columnas: readonly ColumnaReporte[];
  filas: FilaReporte[];
}

export const fila = (tipo: TipoFilaReporte, celdas: CeldaDiario[], extra: Partial<FilaReporte> = {}): FilaReporte => ({
  tipo,
  profundidad: 0,
  codigo: null,
  cuentaId: null,
  padre: null,
  tieneHijos: false,
  asientoId: null,
  origenRuta: null,
  celdas,
  ...extra,
});

const filaDeNodo = (n: NodoSaldos, celdas: CeldaDiario[]): FilaReporte =>
  fila(n.hijos.length > 0 ? "titulo" : "cuenta", celdas, {
    profundidad: n.profundidad,
    codigo: n.cuenta.codigo,
    cuentaId: n.cuenta.id,
    padre: n.padre,
    tieneHijos: n.hijos.length > 0,
  });

export const etiqueta = (c: Pick<CuentaSaldos, "codigo" | "nombre" | "regularizadora">) => `${etiquetaCuenta(c.codigo, c.nombre)}${c.regularizadora ? " (regularizadora)" : ""}`;

export const ETIQUETAS_SECCION: Record<Seccion, string> = { normal: "Libros formales", noDocumentado: "No documentado (rubro 6)" };

export const SALDOS_MESSAGES = {
  resultadosAnteriores: "Resultados de ejercicios anteriores (sin asiento de cierre)",
  resultadoEjercicio: "Resultado del ejercicio en curso",
  resultadoPeriodo: "Resultado del período",
  sinRubroEr: "Sin rubro del Estado de Resultados",
} as const;

// ── Controles de cuadre ─────────────────────────────────────────────────────

export type ClaveControl = "debeHaber" | "saldos" | "patrimonio";

export interface ControlCuadre {
  clave: ClaveControl;
  seccion: Seccion;
  label: string;
  ok: boolean;
  izquierda: number;
  derecha: number;
  /** izquierda − derecha, en centavos. */
  diferencia: number;
}

export const LABEL_CONTROL: Record<ClaveControl, string> = {
  debeHaber: "Total Debe = total Haber",
  saldos: "Saldos deudores = saldos acreedores",
  patrimonio: "Activo = Pasivo + PN",
};

export function control(clave: ClaveControl, seccion: Seccion, izquierda: number, derecha: number): ControlCuadre {
  return { clave, seccion, label: LABEL_CONTROL[clave], ok: izquierda === derecha, izquierda, derecha, diferencia: izquierda - derecha };
}

/** «Diferencia: $ 12,34» (es-AR). */
export const textoDiferencia = (c: ControlCuadre) => `${c.label}: no cierra. Diferencia $ ${formatNumber(c.diferencia / 100, { decimals: 2 })}.`;

/** Un control en una línea (pantalla y Excel): «✓ … · cierra» o «⚠ …: no cierra. Diferencia $ …». Con varias secciones, la sección adelante. */
export const textoControl = (c: ControlCuadre, conSeccion: boolean) =>
  `${c.ok ? "✓" : "⚠"} ${conSeccion ? `${ETIQUETAS_SECCION[c.seccion]} · ` : ""}${c.ok ? `${c.label} · cierra` : textoDiferencia(c)}`;

export const PIE_MESSAGES = { avisos: "Avisos", controles: "Controles de cuadre", sinAvisos: "Sin avisos." } as const;

/**
 * El pie de un Excel (Balance y Mayor): todos los avisos de la pantalla y todos los controles (los que
 * cierran y los que no, con la diferencia en $), DESPUÉS de las filas de la tabla. Sin controles (Mayor),
 * solo los avisos.
 */
export function piePorBloques(avisos: readonly string[], controles: readonly ControlCuadre[]): { titulo: string; lineas: string[] }[] {
  const bloques: { titulo: string; lineas: string[] }[] = [{ titulo: PIE_MESSAGES.avisos, lineas: avisos.length > 0 ? [...avisos] : [PIE_MESSAGES.sinAvisos] }];
  const conSeccion = new Set(controles.map((c) => c.seccion)).size > 1;
  if (controles.length > 0) bloques.push({ titulo: PIE_MESSAGES.controles, lineas: controles.map((c) => textoControl(c, conSeccion)) });
  return bloques;
}

// ── (a) Balance de sumas y saldos ───────────────────────────────────────────

export const COLUMNAS_SUMAS_Y_SALDOS: readonly ColumnaReporte[] = [
  { key: "cuenta", label: "Cuenta", tipo: "text" },
  { key: "saldoAnterior", label: "Saldo anterior", tipo: "money" },
  { key: "debe", label: "Debe", tipo: "money" },
  { key: "haber", label: "Haber", tipo: "money" },
  { key: "saldoDeudor", label: "Saldo deudor", tipo: "money" },
  { key: "saldoAcreedor", label: "Saldo acreedor", tipo: "money" },
  { key: "saldoUsd", label: "Saldo USD", tipo: "money" },
];

export interface SumasYSaldos {
  tabla: TablaReporte;
  controles: ControlCuadre[];
}

/**
 * Balance de sumas y saldos del período: por sección, cada cuenta con movimiento (y sus títulos) con
 * Saldo anterior (Debe − Haber: positivo deudor, negativo acreedor), Debe y Haber del período, y el
 * saldo final en la columna deudora o acreedora. Más la fila calculada de resultados de ejercicios
 * anteriores y un total por sección (sumando solo cuentas imputables y filas calculadas).
 */
export function sumasYSaldos(cuentas: readonly CuentaSaldos[], acumulado: Acumulado, secciones: readonly Seccion[]): SumasYSaldos {
  const filas: FilaReporte[] = [];
  const controles: ControlCuadre[] = [];
  const multiple = secciones.length > 1;
  for (const seccion of secciones) {
    if (multiple) filas.push(fila("seccion", [ETIQUETAS_SECCION[seccion], null, null, null, null, null, null]));
    const nodos = arbolSaldos(cuentas, acumulado.porCuenta, (c) => seccionDe(c.codigo) === seccion);
    const total = { anterior: 0, debe: 0, haber: 0, deudor: 0, acreedor: 0 };
    const celdas = (anterior: number, debe: number, haber: number, final: number, usd: number | null): CeldaDiario[] => [
      null,
      anterior,
      debe,
      haber,
      final > 0 ? final : null,
      final < 0 ? -final : null,
      usd,
    ];
    const anteriores = acumulado.resultadosAnteriores[seccion];
    const calculada = (): FilaReporte => {
      const c = celdas(anteriores, 0, 0, anteriores, null);
      c[0] = SALDOS_MESSAGES.resultadosAnteriores;
      return fila("calculada", c);
    };
    let calculadaPuesta = anteriores === 0;
    for (const n of nodos) {
      // La fila calculada va al final del PN (antes del primer código de resultado).
      if (!calculadaPuesta && n.profundidad === 0 && esDeResultado(n.cuenta.codigo)) {
        filas.push(calculada());
        calculadaPuesta = true;
      }
      const s = n.sumas;
      const c = celdas(saldoAnterior(s), s.debe, s.haber, saldoFinal(s), n.usd ? usdConNaturaleza(usdFinal(s), n.cuenta.codigo) : null);
      c[0] = etiqueta(n.cuenta);
      filas.push(filaDeNodo(n, c));
      if (n.hijos.length === 0) {
        const final = saldoFinal(s);
        total.anterior += saldoAnterior(s);
        total.debe += s.debe;
        total.haber += s.haber;
        if (final > 0) total.deudor += final;
        else total.acreedor -= final;
      }
    }
    if (!calculadaPuesta) filas.push(calculada());
    if (anteriores > 0) total.deudor += anteriores;
    else total.acreedor -= anteriores;
    total.anterior += anteriores;
    filas.push(fila("total", [`Total ${multiple ? ETIQUETAS_SECCION[seccion].toLowerCase() : ""}`.trim(), total.anterior, total.debe, total.haber, total.deudor, total.acreedor, null]));
    controles.push(control("debeHaber", seccion, total.debe, total.haber), control("saldos", seccion, total.deudor, total.acreedor));
  }
  return { tabla: { nombre: "Sumas y saldos", columnas: COLUMNAS_SUMAS_Y_SALDOS, filas }, controles };
}

// ── (b) Estado de situación patrimonial ─────────────────────────────────────

export const COLUMNAS_SITUACION: readonly ColumnaReporte[] = [
  { key: "cuenta", label: "Cuenta", tipo: "text" },
  { key: "importe", label: "Saldo", tipo: "money" },
  { key: "saldoUsd", label: "Saldo USD", tipo: "money" },
];

export interface SituacionPatrimonial {
  tabla: TablaReporte;
  controles: ControlCuadre[];
  /** Por sección: Activo, Pasivo, PN (incluye los resultados) en centavos. */
  totales: Record<Seccion, { activo: number; pasivo: number; pn: number; resultadoEjercicio: number; resultadosAnteriores: number }>;
}

const BLOQUES: readonly { grupo: "activo" | "pasivo" | "pn"; label: string }[] = [
  { grupo: "activo", label: "Activo" },
  { grupo: "pasivo", label: "Pasivo" },
  { grupo: "pn", label: "Patrimonio neto" },
];

/**
 * Estado de situación patrimonial a la fecha de corte («hasta»): Activo, Pasivo y PN con los saldos
 * finales (en la naturaleza del bloque: Activo Debe − Haber; Pasivo y PN Haber − Debe). Dentro del PN,
 * dos filas calculadas: los resultados de ejercicios anteriores sin asiento de cierre y el resultado del
 * ejercicio en curso (ingresos − egresos desde el inicio del ejercicio hasta la fecha de corte). En la
 * sección No documentado, 6.1 es su activo, 6.2 su pasivo y no tiene PN propio: sus resultados van como
 * filas calculadas en su «PN».
 */
export function situacionPatrimonial(cuentas: readonly CuentaSaldos[], acumulado: Acumulado, secciones: readonly Seccion[]): SituacionPatrimonial {
  const filas: FilaReporte[] = [];
  const controles: ControlCuadre[] = [];
  const totales = {} as SituacionPatrimonial["totales"];
  const multiple = secciones.length > 1;
  for (const seccion of secciones) {
    if (multiple) filas.push(fila("seccion", [ETIQUETAS_SECCION[seccion], null, null]));
    const deSeccion = (c: CuentaSaldos) => seccionDe(c.codigo) === seccion;
    // Resultado del ejercicio en curso: Haber − Debe de las cuentas de resultado (todo el ejercicio hasta el corte).
    let resultadoEjercicio = 0;
    for (const c of cuentas) {
      if (!deSeccion(c) || !esDeResultado(c.codigo)) continue;
      const s = acumulado.porCuenta.get(c.id);
      if (s) resultadoEjercicio -= saldoFinal(s);
    }
    const resultadosAnteriores = -acumulado.resultadosAnteriores[seccion];
    const t = { activo: 0, pasivo: 0, pn: 0, resultadoEjercicio, resultadosAnteriores };
    for (const b of BLOQUES) {
      filas.push(fila("subtotal", [b.label, null, null]));
      const naturaleza: Naturaleza = b.grupo === "activo" ? "deudora" : "acreedora";
      const nodos = arbolSaldos(cuentas, acumulado.porCuenta, (c) => deSeccion(c) && grupoDe(c.codigo) === b.grupo).filter((n) => grupoDe(n.cuenta.codigo) === b.grupo);
      const importeDe = (n: NodoSaldos) => (naturaleza === "deudora" ? saldoFinal(n.sumas) : -saldoFinal(n.sumas));
      const usdDe = (n: NodoSaldos) => (n.usd ? usdConNaturaleza(usdFinal(n.sumas), n.cuenta.codigo) : null);
      // Se muestran las cuentas imputables con saldo (en ARS o en USD) y los títulos que tienen alguna debajo.
      const porCodigo = new Map(nodos.map((n) => [n.cuenta.codigo, n]));
      const visibles = new Set<string>();
      for (const n of nodos) {
        if (n.hijos.length > 0 || (importeDe(n) === 0 && (usdDe(n) ?? 0) === 0)) continue;
        for (let p: NodoSaldos | undefined = n; p && !visibles.has(p.cuenta.codigo); p = p.padre ? porCodigo.get(p.padre) : undefined) visibles.add(p.cuenta.codigo);
      }
      let total = 0;
      for (const n of nodos) {
        if (!visibles.has(n.cuenta.codigo)) continue;
        const f = filaDeNodo(n, [etiqueta(n.cuenta), importeDe(n), usdDe(n)]);
        f.tieneHijos = n.hijos.some((h) => visibles.has(h));
        if (!porCodigo.has(n.padre ?? "")) f.padre = null;
        filas.push(f);
        if (n.hijos.length === 0) total += importeDe(n);
      }
      if (b.grupo === "pn") {
        if (resultadosAnteriores !== 0) filas.push(fila("calculada", [SALDOS_MESSAGES.resultadosAnteriores, resultadosAnteriores, null], { profundidad: 1 }));
        filas.push(fila("calculada", [SALDOS_MESSAGES.resultadoEjercicio, resultadoEjercicio, null], { profundidad: 1 }));
        total += resultadosAnteriores + resultadoEjercicio;
      }
      t[b.grupo] = total;
      filas.push(fila("total", [`Total ${b.label.toLowerCase()}`, total, null]));
    }
    filas.push(fila("total", ["Total pasivo + patrimonio neto", t.pasivo + t.pn, null]));
    controles.push(control("patrimonio", seccion, t.activo, t.pasivo + t.pn));
    totales[seccion] = t;
  }
  return { tabla: { nombre: "Situación patrimonial", columnas: COLUMNAS_SITUACION, filas }, controles, totales };
}

// ── (c) Estado de resultados ────────────────────────────────────────────────

export const COLUMNAS_RESULTADOS: readonly ColumnaReporte[] = [
  { key: "cuenta", label: "Concepto", tipo: "text" },
  { key: "importe", label: "Importe", tipo: "money" },
];

export interface EstadoResultados {
  tabla: TablaReporte;
  /** Resultado del período por sección (Haber − Debe de las cuentas de resultado). */
  resultado: Record<Seccion, number>;
  /** Códigos de cuentas de resultado con movimiento y sin Rubro Estado de Resultados. */
  sinRubro: string[];
}

/**
 * Estado de resultados del período: los movimientos del período de las cuentas de resultado,
 * agrupados por «Rubro Estado de Resultados» (orden de RUBROS_ER), cada importe como Haber − Debe
 * (los ingresos suman, los egresos restan y se ven negativos). Cuentas sin rubro: grupo propio y aviso.
 */
export function estadoResultados(cuentas: readonly CuentaSaldos[], acumulado: Acumulado, secciones: readonly Seccion[]): EstadoResultados {
  const filas: FilaReporte[] = [];
  const resultado = { normal: 0, noDocumentado: 0 } as Record<Seccion, number>;
  const sinRubro: string[] = [];
  const multiple = secciones.length > 1;
  const orden = [...RUBROS_ER, SALDOS_MESSAGES.sinRubroEr] as readonly string[];
  for (const seccion of secciones) {
    if (multiple) filas.push(fila("seccion", [ETIQUETAS_SECCION[seccion], null]));
    const porRubro = new Map<string, { c: CuentaSaldos; importe: number }[]>();
    for (const c of [...cuentas].sort((a, b) => compararCodigos(a.codigo, b.codigo))) {
      if (seccionDe(c.codigo) !== seccion || !esDeResultado(c.codigo)) continue;
      const s = acumulado.porCuenta.get(c.id);
      if (!s || (s.debe === 0 && s.haber === 0)) continue;
      const rubro = c.rubroEr && (RUBROS_ER as readonly string[]).includes(c.rubroEr) ? c.rubroEr : SALDOS_MESSAGES.sinRubroEr;
      if (rubro === SALDOS_MESSAGES.sinRubroEr) sinRubro.push(c.codigo);
      if (!porRubro.has(rubro)) porRubro.set(rubro, []);
      porRubro.get(rubro)!.push({ c, importe: s.haber - s.debe });
    }
    let total = 0;
    for (const rubro of orden) {
      const items = porRubro.get(rubro);
      if (!items) continue;
      filas.push(fila("subtotal", [rubro, null]));
      let subtotal = 0;
      for (const { c, importe } of items) {
        filas.push(fila("cuenta", [etiqueta(c), importe], { profundidad: 1, codigo: c.codigo, cuentaId: c.id }));
        subtotal += importe;
      }
      filas.push(fila("subtotal", [`Total ${rubro.toLowerCase()}`, subtotal]));
      total += subtotal;
    }
    resultado[seccion] = total;
    filas.push(fila("total", [multiple && seccion === "noDocumentado" ? `${SALDOS_MESSAGES.resultadoPeriodo} (no documentado)` : SALDOS_MESSAGES.resultadoPeriodo, total]));
  }
  return { tabla: { nombre: "Estado de resultados", columnas: COLUMNAS_RESULTADOS, filas }, resultado, sinRubro };
}

/** «Balance_SumasYSaldos_20260701_20261201.xlsx». */
export const nombreArchivoBalance = (vista: string, p: Periodo) => `Balance_${vista}_${p.desde.replace(/-/g, "")}_${p.hasta.replace(/-/g, "")}.xlsx`;

export const textoPeriodo = (p: Periodo) => `Del ${isoToDisplayDate(p.desde)} al ${isoToDisplayDate(p.hasta)}`;

// ── Filtros del Balance ─────────────────────────────────────────────────────

export const VISTAS_BALANCE = [
  { value: "sumas-y-saldos", label: "Sumas y saldos", titulo: "Balance de sumas y saldos", archivo: "SumasYSaldos" },
  { value: "situacion", label: "Situación patrimonial", titulo: "Estado de situación patrimonial", archivo: "SituacionPatrimonial" },
  { value: "resultados", label: "Estado de resultados", titulo: "Estado de resultados", archivo: "EstadoDeResultados" },
] as const;
export type VistaBalance = (typeof VISTAS_BALANCE)[number]["value"];
export const VISTA_POR_DEFECTO: VistaBalance = "sumas-y-saldos";

export const BALANCE_MESSAGES = {
  filtro: "Revisá los filtros: hay un valor que no es válido.",
  unEjercicio: (inicio: string, hasta: string) =>
    `El período tiene que estar dentro de un mismo ejercicio: las cuentas de resultado vuelven a 0 al empezar cada uno. Para la fecha «hasta» elegida, «desde» puede ser el ${inicio} o después (hasta el ${hasta}).`,
  sinMadre: (codigos: readonly string[]) => `Estas cuentas no tienen cuenta madre en el Plan de cuentas y se muestran en la raíz: ${codigos.join(", ")}.`,
  desconocidas: (n: number) => `${n === 1 ? "Hay 1 cuenta" : `Hay ${n} cuentas`} con líneas que no ${n === 1 ? "está" : "están"} en el Plan de cuentas: sus importes no se suman.`,
  lineasInvalidas: (n: number) => `${n === 1 ? "1 línea" : `${n} líneas`} de asientos Vigentes con importes inválidos no se sumaron. Revisalas con npm run setup:asientos -- --verify.`,
  sinRubroEr: (codigos: readonly string[]) => `Cuentas de resultado sin «Rubro Estado de Resultados»: ${codigos.join(", ")}. Completalo en Maestros › Plan de cuentas.`,
  situacionAFecha: "La situación patrimonial es a la fecha «hasta»: «desde» no se usa en esta vista.",
  usdSinOriginal: (items: readonly { etiqueta: string; lineas: number }[]) =>
    `Líneas en USD sin importe original: ${items.map((i) => `${i.etiqueta} (${i.lineas === 1 ? "1 línea" : `${i.lineas} líneas`})`).join("; ")}. Suman en pesos, pero no en el saldo USD. Revisalas en Airtable.`,
  codigosDuplicados: (codigos: readonly string[]) =>
    `El Plan de cuentas tiene códigos repetidos: ${codigos.join(", ")}. Corregilos en Maestros › Plan de cuentas: hasta entonces Mayores y Balance no muestran importes.`,
} as const;

/** El aviso de líneas en USD sin importe original (cuenta con código y nombre, y cantidad), o null. */
export function avisoUsdSinOriginal(cuentas: readonly CuentaSaldos[], conteo: ReadonlyMap<string, number>): string | null {
  const items = cuentas.filter((c) => (conteo.get(c.id) ?? 0) > 0).map((c) => ({ etiqueta: etiquetaCuenta(c.codigo, c.nombre), lineas: conteo.get(c.id)! }));
  return items.length > 0 ? BALANCE_MESSAGES.usdSinOriginal(items) : null;
}

export interface QueryBalance {
  desde: string | null;
  hasta: string | null;
  clase: string | null;
  vista: string | null;
}

export function queryBalance(get: (key: string) => string | null | undefined): QueryBalance {
  const v = (k: string) => {
    const x = get(k);
    return typeof x === "string" && x.trim() ? x.trim() : null;
  };
  return { desde: v("desde"), hasta: v("hasta"), clase: v("clase"), vista: v("vista") };
}

/** Clase y vista (la Fecha la valida el servidor). Vacías: Normal y Sumas y saldos. */
export function parseFiltrosBalance(q: QueryBalance): { ok: true; clase: ClaseFiltro; vista: VistaBalance } | { ok: false; error: string } {
  const clase = (q.clase ?? CLASE_POR_DEFECTO) as ClaseFiltro;
  const vista = (q.vista ?? VISTA_POR_DEFECTO) as VistaBalance;
  if (!CLASES_FILTRO.some((c) => c.value === clase) || !VISTAS_BALANCE.some((v) => v.value === vista)) return { ok: false, error: BALANCE_MESSAGES.filtro };
  return { ok: true, clase, vista };
}

/** Las secciones que muestra cada Clase: Normal (default) solo los libros formales; Todas, las dos por separado. */
export function seccionesDeClase(clase: ClaseFiltro): Seccion[] {
  if (clase === "normal") return ["normal"];
  if (clase === "no-documentado") return ["noDocumentado"];
  return ["normal", "noDocumentado"];
}
