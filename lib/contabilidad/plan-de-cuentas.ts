/**
 * Plan de cuentas (CC-F6-01): reglas puras y client-safe sobre el código de una cuenta.
 *
 * El rubro (1 a 6), el nivel y la cuenta madre NO se guardan en Airtable: se derivan del
 * código. Nunca escribir acá códigos de cuentas del sistema (viven solo en
 * lib/contabilidad/cuentas-sistema.ts; lo verifica test/cuentas-sistema.test.ts).
 */

/** Números separados por puntos; el primero es un solo dígito del 1 al 6. */
export const CODIGO_CUENTA_RE = /^[1-6](?:\.\d+)*$/;

export const PLAN_DE_CUENTAS_MESSAGES = {
  codigoFormato: "El código son números separados por puntos y empieza con un dígito del 1 al 6 (por ejemplo 1.1.1.01).",
  sistema: "Esta cuenta la usa la contabilidad automática: no se puede renombrar, cambiar su código, desactivar ni cambiar su Tipo, Imputable ni Regularizadora.",
  rubroErRequerido: "Elegí el rubro del Estado de Resultados: es obligatorio en las cuentas imputables de ingresos y egresos (4, 5, 6.3 y 6.4).",
  sistemaBorrar: "Esta cuenta la usa la contabilidad automática: no se puede borrar.",
  conLineas: (n: number) => `No se puede borrar: la cuenta tiene ${lineasDeAsiento(n)}. Pasala a Inactiva.`,
  monedaConLineas: (n: number) => `No se puede cambiar la moneda: la cuenta tiene ${lineasDeAsiento(n)}.`,
} as const;

/** "1 línea de asiento", "3 líneas de asiento". */
export function lineasDeAsiento(n: number): string {
  return `${n} ${n === 1 ? "línea" : "líneas"} de asiento`;
}

export const TIPOS_CUENTA = ["Activo", "Pasivo", "PN", "Ingreso", "Egreso"] as const;
export const RUBROS_ER = [
  "Ingresos por servicios",
  "Otros ingresos",
  "Costo de servicios",
  "Gastos de administración",
  "Gastos de comercialización",
  "Resultados financieros",
  "Impuesto a las ganancias",
  "Otros ingresos y egresos",
] as const;
export const MONEDAS_CUENTA = ["ARS", "USD", "Ambas"] as const;
export const ESTADOS_CUENTA = ["Activa", "Inactiva"] as const;

/** ¿Es un código con formato válido? (no chequea unicidad). */
export function esCodigoValido(codigo: unknown): codigo is string {
  return typeof codigo === "string" && CODIGO_CUENTA_RE.test(codigo);
}

/** Rubro = el primer dígito (1 a 6). Todo 6.x es rubro 6, aunque el título «6» tenga Tipo Activo. */
export function rubroDe(codigo: string): number {
  return Number(codigo.split(".")[0]);
}

/** Nivel = cantidad de segmentos del código ("1" → 1, "1.1.1.01" → 4). */
export function nivelDe(codigo: string): number {
  return codigo.split(".").length;
}

/**
 * Cuenta madre: el prefijo propio más largo (por puntos) que existe. Tolera saltos de
 * nivel: 3.1.1.01 cuelga de 3.1 porque no existe 3.1.1. Sin madre (un título de rubro) → null.
 */
export function padreDe(codigo: string, codigosExistentes: Iterable<string>): string | null {
  const existentes = codigosExistentes instanceof Set ? (codigosExistentes as Set<string>) : new Set(codigosExistentes);
  const segmentos = codigo.split(".");
  for (let n = segmentos.length - 1; n >= 1; n--) {
    const prefijo = segmentos.slice(0, n).join(".");
    if (existentes.has(prefijo)) return prefijo;
  }
  return null;
}

/** Profundidad en el árbol (0 = sin madre), siguiendo padreDe: lo que se usa para la sangría. */
export function profundidadDe(codigo: string, codigosExistentes: Iterable<string>): number {
  const existentes = new Set(codigosExistentes);
  let depth = 0;
  for (let p = padreDe(codigo, existentes); p !== null; p = padreDe(p, existentes)) depth++;
  return depth;
}

/** Orden por código comparando cada segmento como número (1.1.1.10 va después de 1.1.1.9). */
export function compararCodigos(a: string, b: string): number {
  const x = a.split(".");
  const y = b.split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0 && !Number.isNaN(d)) return d;
    if (Number.isNaN(d) && x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

/**
 * Clave de orden como texto (cada segmento con ceros a la izquierda), para listas que
 * ordenan por string: el mismo orden que compararCodigos para códigos válidos.
 */
export function claveDeOrden(codigo: string): string {
  return codigo
    .split(".")
    .map((s) => (/^\d+$/.test(s) ? s.padStart(10, "0") : s))
    .join(".");
}

/** Cómo se muestra una cuenta en toda lista: «código nombre». */
export function etiquetaCuenta(codigo: string, nombre: string | null | undefined): string {
  const n = (nombre ?? "").trim();
  return n ? `${codigo} ${n}` : codigo;
}

/**
 * ¿Exige Rubro Estado de Resultados? Sí en las cuentas imputables cuyo código empieza con 4., 5.,
 * 6.3. o 6.4. (las que agrupan los reportes de resultados); opcional en el resto.
 */
export function requiereRubroEr(codigo: string, imputable: boolean): boolean {
  return imputable && /^(4|5|6\.3|6\.4)\./.test(codigo);
}
