/**
 * Integridad de los asientos por origen (CC-F6-02b-FIX, CC-F6-02b-FIX2). Client-safe, puro y SIN
 * imports: también lo importa `npm run setup:asientos -- --verify` con `node --experimental-strip-types`
 * (solo sintaxis TypeScript borrable).
 *
 * Invariante: un origen (Venta, Compra o movimiento de Tesorería) tiene a lo sumo UN asiento Vigente.
 * Airtable no tiene locks: si alguna vez hay varios, se converge con la regla «gana el más nuevo SANO»
 * (createdTime del registro y, como desempate, el ID); los demás pasan a Anulado y se desvinculan.
 *
 * `detectarInconsistencias` es el detector operativo de `--verify`: solo informa, nunca decide
 * reparar (la reparación la hace un prompt posterior, nunca algo automático).
 */

export interface AsientoEstado {
  id: string;
  /** createdTime del registro (ISO). */
  createdTime: string;
  estado: string | null;
  /** Origen del asiento (Venta, Compra, Tesorería, Migración, Apertura, Cierre). Opcional para elegirVigente. */
  origen?: string | null;
  venta: readonly string[];
  compra: readonly string[];
  tesoreria: readonly string[];
}

export interface LineaEstado {
  id: string;
  asiento: readonly string[];
  /** Pesos tal como los guarda Airtable (2 decimales). Opcional: sin importes no se chequea el balance. */
  debe?: number | null;
  haber?: number | null;
}

/** Más viejo primero: createdTime (como instante) y, si coincide, el ID. */
export function compararAntiguedad(a: { id: string; createdTime: string }, b: { id: string; createdTime: string }): number {
  const ta = Date.parse(a.createdTime);
  const tb = Date.parse(b.createdTime);
  if (ta !== tb && !Number.isNaN(ta) && !Number.isNaN(tb)) return ta - tb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Entre los asientos de UN origen, el Vigente que queda (el más nuevo) y los Vigentes que pierden.
 * Sin Vigentes: ganador null.
 */
export function elegirVigente(asientos: readonly AsientoEstado[]): { ganador: string | null; perdedores: string[] } {
  const vigentes = asientos.filter((a) => a.estado === "Vigente").sort(compararAntiguedad);
  if (vigentes.length === 0) return { ganador: null, perdedores: [] };
  return { ganador: vigentes[vigentes.length - 1].id, perdedores: vigentes.slice(0, -1).map((a) => a.id) };
}

/** Un candidato a quedar Vigente: el asiento y sus líneas (null = no se pudieron leer). */
export interface Candidato {
  asiento: AsientoEstado;
  lineas: readonly LineaEstado[] | null;
}

/**
 * ¿Es un Vigente sano? (CC-F6-02b-FIX3) Exactamente:
 * - si su Origen es Venta, Compra o Tesorería, tiene el link a su registro de origen (y, si se pasa
 *   `origenId`, ese link incluye ese registro);
 * - tiene al menos 2 líneas vinculadas solo a él (cada línea con un único link, a este asiento; sin repetir);
 * - todas sus líneas cumplen `lineaActivaValida` (finitos, no negativos, centavos seguros, exactamente
 *   uno de Debe/Haber mayor a 0);
 * - Σ Debe = Σ Haber en centavos de ARS.
 * Líneas que no se pudieron leer (null) → no sano (no se adivina).
 */
export function esVigenteSano(c: Candidato, origenId?: string): boolean {
  const a = c.asiento;
  if (a.estado !== "Vigente" || c.lineas === null) return false;
  const campo = a.origen ? ORIGEN_CON_REGISTRO[a.origen] : undefined;
  if (campo !== undefined && (a[campo].length === 0 || (origenId !== undefined && !a[campo].includes(origenId)))) return false;
  const propias = c.lineas.filter((l) => l.asiento.length === 1 && l.asiento[0] === a.id);
  if (propias.length !== c.lineas.length || new Set(propias.map((l) => l.id)).size !== propias.length || propias.length < 2) return false;
  if (propias.some((l) => !lineaActivaValida(l))) return false;
  const debe = propias.reduce((s, l) => s + Math.round((l.debe as number) * 100), 0);
  const haber = propias.reduce((s, l) => s + Math.round((l.haber as number) * 100), 0);
  return debe === haber;
}

/**
 * «Gana el más nuevo SANO» entre los Vigentes de UN origen: el sano más nuevo (createdTime y después
 * ID) queda; TODOS los demás Vigentes (sanos más viejos y no sanos, aunque sean más nuevos) pierden.
 * Si ninguno es sano, no pierde nadie (`ganador: null`, `sinSanos: true`): no se anula nada y queda
 * para --verify y la reparación manual.
 */
export function elegirVigenteSano(candidatos: readonly Candidato[], origenId?: string): { ganador: string | null; perdedores: string[]; noSanos: string[]; sinSanos: boolean } {
  const vigentes = candidatos.filter((c) => c.asiento.estado === "Vigente");
  const noSanos = vigentes.filter((c) => !esVigenteSano(c, origenId)).map((c) => c.asiento.id);
  const sanos = vigentes
    .filter((c) => esVigenteSano(c, origenId))
    .map((c) => c.asiento)
    .sort(compararAntiguedad);
  if (sanos.length === 0) return { ganador: null, perdedores: [], noSanos, sinSanos: vigentes.length > 0 };
  const ganador = sanos[sanos.length - 1].id;
  return { ganador, perdedores: vigentes.map((c) => c.asiento.id).filter((id) => id !== ganador), noSanos, sinSanos: false };
}

export const BORRADOR_HUERFANO_MS = 10 * 60 * 1000;

export interface Duplicado {
  tabla: "ventas" | "compras" | "tesoreria";
  origen: string;
  /** Los Vigentes de ese origen, del más viejo al más nuevo (el último es el que queda). */
  asientos: string[];
}

export interface Inconsistencias {
  // ── Errores (--verify → 1) ──
  /** Orígenes con más de un asiento Vigente. */
  duplicados: Duplicado[];
  /** Vigentes de origen Venta, Compra o Tesorería sin el link a su registro de origen. */
  vigentesSinOrigen: string[];
  /** Vigentes con menos de 2 líneas. */
  vigentesConPocasLineas: string[];
  /** Vigentes cuyas líneas no cumplen Debe = Haber en centavos de ARS (solo con importes válidos). */
  vigentesDesbalanceados: string[];
  /** Vigentes con alguna línea cuyo Debe o Haber falta, es nulo o no es un número finito (nunca cuenta como 0). */
  vigentesConImportesInvalidos: string[];
  /**
   * Vigentes con alguna línea de importes numéricos que no cumple `lineaActivaValida` (Debe y Haber en 0,
   * los dos positivos, negativos o fuera de los centavos seguros).
   */
  vigentesConLineasInvalidas: string[];
  /** Vigentes con Origen vacío o desconocido (fail-closed para todo registro activo). */
  vigentesOrigenDesconocido: string[];
  // ── Avisos (--verify → 0) ──
  /** Borradores huérfanos: no Vigentes (Anulado, o Estado vacío/inválido), sin vincular y con más de 10 minutos. */
  borradores: string[];
  /** Líneas sin asiento. */
  lineasSueltas: string[];
  /** Líneas cuyo link apunta a un asiento que no existe. */
  lineasColgadas: string[];
}

const ORIGEN_CON_REGISTRO: Record<string, "venta" | "compra" | "tesoreria"> = { Venta: "venta", Compra: "compra", Tesorería: "tesoreria" };
/** Pesos con 2 decimales → centavos enteros (los valores guardados ya tienen 2 decimales). */
const centavos = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) : 0);
/** ¿Importe válido? Un número finito. Vacío, nulo o no numérico NO es 0. */
export const importeValido = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/**
 * Predicado ÚNICO de línea activa válida (CC-F6-02b-FIX4), compartido por la salud de un Vigente y por
 * --verify: Debe y Haber finitos, no negativos, representables como centavos enteros seguros, y
 * EXACTAMENTE uno de los dos mayor a 0. (Una nota de crédito, con Debe y Haber invertidos, sigue
 * cumpliéndolo; una línea en USD también, porque Debe/Haber están en pesos.)
 */
export function lineaActivaValida(l: { debe?: unknown; haber?: unknown }): boolean {
  const ok = (v: unknown): v is number => importeValido(v) && v >= 0 && Number.isSafeInteger(Math.round(v * 100));
  if (!ok(l.debe) || !ok(l.haber)) return false;
  return (l.debe > 0) !== (l.haber > 0);
}

/** Los Origen que existen (los mismos que la opción de Airtable). */
export const ORIGENES_CONOCIDOS: readonly string[] = ["Venta", "Compra", "Tesorería", "Migración", "Apertura", "Cierre"];

/** ¿Hay algún error (lo que hace fallar --verify)? */
export function hayErrores(i: Inconsistencias): boolean {
  return (
    i.duplicados.length +
      i.vigentesSinOrigen.length +
      i.vigentesConPocasLineas.length +
      i.vigentesDesbalanceados.length +
      i.vigentesConImportesInvalidos.length +
      i.vigentesConLineasInvalidas.length +
      i.vigentesOrigenDesconocido.length >
    0
  );
}

/**
 * Lo que hay que mirar en la base. Errores: duplicados, Vigentes sin origen, con menos de 2 líneas,
 * desbalanceados, con algún importe faltante o no numérico (nunca se toma como 0), o con Origen vacío o
 * desconocido (fail-closed para todo registro activo). Avisos: restos de escrituras que no se pudieron deshacer del todo (borradores
 * huérfanos, líneas sin asiento o que apuntan a un asiento inexistente). Los links se cruzan contra
 * el conjunto de IDs de asientos existentes. Solo informa; nunca decide borrar ni reparar.
 */
export function detectarInconsistencias(asientos: readonly AsientoEstado[], lineas: readonly LineaEstado[], ahora: number): Inconsistencias {
  const existentes = new Set(asientos.map((a) => a.id));
  const porOrigen = new Map<string, { tabla: Duplicado["tabla"]; origen: string; asientos: AsientoEstado[] }>();
  for (const a of asientos) {
    if (a.estado !== "Vigente") continue;
    for (const tabla of ["venta", "compra", "tesoreria"] as const) {
      for (const origen of a[tabla]) {
        const nombre = tabla === "venta" ? "ventas" : tabla === "compra" ? "compras" : "tesoreria";
        const clave = `${nombre}:${origen}`;
        if (!porOrigen.has(clave)) porOrigen.set(clave, { tabla: nombre, origen, asientos: [] });
        porOrigen.get(clave)!.asientos.push(a);
      }
    }
  }
  const duplicados: Duplicado[] = [...porOrigen.values()]
    .filter((g) => g.asientos.length > 1)
    .map((g) => ({ tabla: g.tabla, origen: g.origen, asientos: [...g.asientos].sort(compararAntiguedad).map((a) => a.id) }))
    .sort((x, y) => (x.tabla + x.origen < y.tabla + y.origen ? -1 : 1));

  // Líneas por asiento existente (y las que no apuntan a ninguno que exista).
  const lineasDe = new Map<string, LineaEstado[]>();
  const lineasSueltas: string[] = [];
  const lineasColgadas: string[] = [];
  for (const l of lineas) {
    if (l.asiento.length === 0) {
      lineasSueltas.push(l.id);
      continue;
    }
    const vivos = l.asiento.filter((id) => existentes.has(id));
    if (vivos.length < l.asiento.length) lineasColgadas.push(l.id);
    for (const id of vivos) {
      if (!lineasDe.has(id)) lineasDe.set(id, []);
      lineasDe.get(id)!.push(l);
    }
  }

  const vigentes = asientos.filter((a) => a.estado === "Vigente");
  const vigentesSinOrigen = vigentes
    .filter((a) => {
      const campo = a.origen ? ORIGEN_CON_REGISTRO[a.origen] : undefined;
      return campo !== undefined && a[campo].length === 0;
    })
    .map((a) => a.id)
    .sort();
  const vigentesConPocasLineas = vigentes
    .filter((a) => (lineasDe.get(a.id) ?? []).length < 2)
    .map((a) => a.id)
    .sort();
  const conImportesInvalidos = (a: AsientoEstado) => (lineasDe.get(a.id) ?? []).some((l) => !importeValido(l.debe) || !importeValido(l.haber));
  const vigentesConImportesInvalidos = vigentes
    .filter(conImportesInvalidos)
    .map((a) => a.id)
    .sort();
  // El balance solo se calcula con importes válidos: un importe faltante nunca se toma como 0.
  const vigentesDesbalanceados = vigentes
    .filter((a) => !conImportesInvalidos(a))
    .filter((a) => {
      const ls = lineasDe.get(a.id) ?? [];
      return ls.reduce((s, l) => s + centavos(l.debe), 0) !== ls.reduce((s, l) => s + centavos(l.haber), 0);
    })
    .map((a) => a.id)
    .sort();
  const vigentesConLineasInvalidas = vigentes
    .filter((a) => (lineasDe.get(a.id) ?? []).some((l) => importeValido(l.debe) && importeValido(l.haber) && !lineaActivaValida(l)))
    .map((a) => a.id)
    .sort();
  const vigentesOrigenDesconocido = vigentes
    .filter((a) => typeof a.origen !== "string" || !ORIGENES_CONOCIDOS.includes(a.origen))
    .map((a) => a.id)
    .sort();

  const borradores = asientos
    // Todo registro no Vigente y sin vincular (Anulado, o con Estado vacío/inválido) que quedó de una escritura.
    .filter((a) => a.estado !== "Vigente" && a.venta.length + a.compra.length + a.tesoreria.length === 0)
    .filter((a) => {
      const t = Date.parse(a.createdTime);
      return !Number.isNaN(t) && ahora - t > BORRADOR_HUERFANO_MS;
    })
    .map((a) => a.id)
    .sort();
  return {
    duplicados,
    vigentesSinOrigen,
    vigentesConPocasLineas,
    vigentesDesbalanceados,
    vigentesConImportesInvalidos,
    vigentesConLineasInvalidas,
    vigentesOrigenDesconocido,
    borradores,
    lineasSueltas: lineasSueltas.sort(),
    lineasColgadas: lineasColgadas.sort(),
  };
}

/**
 * Ventas de la importación con asiento (CC-F6-04b-FIX) que quedaron SIN asiento Vigente. Discriminador:
 * la Venta tiene «Categoría cuenta» (los flujos viejos nunca la escriben) y ningún asiento Vigente la
 * vincula. Solo pueden venir de una importación (o de una edición de CC-F6-04c) que no terminó: están
 * incompletas y se reparan reimportando el archivo («Falta asiento» en la vista previa). Las Ventas
 * viejas (sin «Categoría cuenta» y sin asiento) no cuentan. `asientos`: los que vinculan a esas Ventas
 * (o todos); solo se mira el Estado y el link a la Venta.
 */
export function ventasSinAsientoVigente<V extends { id: string; conCuenta: boolean }>(
  ventas: readonly V[],
  asientos: readonly { estado: string | null; venta: readonly string[] }[],
): V[] {
  const conVigente = new Set<string>();
  for (const a of asientos) if (a.estado === "Vigente") for (const v of a.venta) conVigente.add(v);
  return ventas.filter((v) => v.conCuenta && !conVigente.has(v.id));
}

/** Ventas con al menos un asiento Vigente que las vincula. */
export function ventasConAsientoVigente(asientos: readonly { estado: string | null; venta: readonly string[] }[]): Set<string> {
  const out = new Set<string>();
  for (const a of asientos) if (a.estado === "Vigente") for (const v of a.venta) out.add(v);
  return out;
}
