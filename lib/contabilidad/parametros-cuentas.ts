/**
 * Parámetros de cuentas por defecto (CC-F6-04a): «Cuenta de ingresos por defecto» (rubro 4) y
 * «Cuenta de egresos por defecto» (rubro 5). Puro, client-safe y SIN imports: también lo usa
 * `npm run setup:ventas-contabilidad -- --verify` (node con --experimental-strip-types).
 *
 * El Valor es el código de una cuenta del Plan de cuentas (texto, como todo Parámetro). Se crean
 * VACÍOS: las cuentas por defecto todavía no están decididas. Leer nunca lanza:
 * - vacío (o no texto) → sin cuenta por defecto, sin aviso;
 * - un código que no existe, repetido en el plan, de otro rubro, no imputable o inactivo → sin
 *   cuenta por defecto y un aviso (fail-closed: nunca se usa una cuenta dudosa).
 */

export const PARAMETROS_CUENTAS = {
  ingresos: { concepto: "Cuenta de ingresos por defecto", rubro: 4 },
  egresos: { concepto: "Cuenta de egresos por defecto", rubro: 5 },
} as const;

export type TipoCuentaPorDefecto = keyof typeof PARAMETROS_CUENTAS;

/** Lo mínimo de una cuenta del Plan de cuentas que hace falta para validar el Parámetro. */
export interface CuentaParametro {
  id: string;
  codigo: string;
  imputable: boolean;
  estado: string;
}

export const PARAMETROS_CUENTAS_MESSAGES = {
  noExiste: (concepto: string, codigo: string) => `Parámetros › «${concepto}»: la cuenta ${codigo} no existe en el Plan de cuentas. Se toma como sin cuenta por defecto.`,
  repetida: (concepto: string, codigo: string) => `Parámetros › «${concepto}»: el código ${codigo} está repetido en el Plan de cuentas. Se toma como sin cuenta por defecto.`,
  rubro: (concepto: string, codigo: string, rubro: number) => `Parámetros › «${concepto}»: la cuenta ${codigo} no es del rubro ${rubro}. Se toma como sin cuenta por defecto.`,
  noImputable: (concepto: string, codigo: string) => `Parámetros › «${concepto}»: la cuenta ${codigo} no es imputable. Se toma como sin cuenta por defecto.`,
  inactiva: (concepto: string, codigo: string) => `Parámetros › «${concepto}»: la cuenta ${codigo} está inactiva. Se toma como sin cuenta por defecto.`,
} as const;

export type CuentaPorDefecto<C extends CuentaParametro = CuentaParametro> = { cuenta: C | null; aviso: string | null };

/**
 * La cuenta por defecto que indica el Valor del Parámetro, o null (con un aviso si el Valor no
 * está vacío pero no sirve). Nunca lanza.
 */
export function cuentaPorDefecto<C extends CuentaParametro>(valor: unknown, tipo: TipoCuentaPorDefecto, cuentas: readonly C[]): CuentaPorDefecto<C> {
  const { concepto, rubro } = PARAMETROS_CUENTAS[tipo];
  const codigo = typeof valor === "string" ? valor.trim() : "";
  if (!codigo) return { cuenta: null, aviso: null };
  const iguales = cuentas.filter((c) => typeof c.codigo === "string" && c.codigo.trim() === codigo);
  const M = PARAMETROS_CUENTAS_MESSAGES;
  if (iguales.length === 0) return { cuenta: null, aviso: M.noExiste(concepto, codigo) };
  if (iguales.length > 1) return { cuenta: null, aviso: M.repetida(concepto, codigo) };
  const c = iguales[0];
  if (codigo.split(".")[0] !== String(rubro)) return { cuenta: null, aviso: M.rubro(concepto, codigo, rubro) };
  if (c.imputable !== true) return { cuenta: null, aviso: M.noImputable(concepto, codigo) };
  if (c.estado !== "Activa") return { cuenta: null, aviso: M.inactiva(concepto, codigo) };
  return { cuenta: c, aviso: null };
}

/**
 * Desde los registros de Parámetros (Concepto, Valor): el Concepto ausente = sin cuenta por defecto,
 * sin aviso; repetido = sin cuenta por defecto y un aviso (no se elige uno al azar). Nunca lanza.
 */
export function cuentaPorDefectoDeParametros<C extends CuentaParametro>(
  parametros: readonly { concepto: unknown; valor: unknown }[],
  tipo: TipoCuentaPorDefecto,
  cuentas: readonly C[],
): CuentaPorDefecto<C> {
  const { concepto } = PARAMETROS_CUENTAS[tipo];
  const iguales = parametros.filter((p) => typeof p.concepto === "string" && p.concepto.trim() === concepto);
  if (iguales.length === 0) return { cuenta: null, aviso: null };
  if (iguales.length > 1) return { cuenta: null, aviso: `Parámetros › «${concepto}» está ${iguales.length} veces. Se toma como sin cuenta por defecto.` };
  return cuentaPorDefecto(iguales[0].valor, tipo, cuentas);
}
