/**
 * Cuentas del sistema (CC-F6-01): las cuentas del Plan de cuentas que las reglas contables
 * buscan por código exacto. Única fuente de estos códigos: ningún otro archivo de lib/, app/
 * ni components/ puede tener uno como literal (test/cuentas-sistema.test.ts). Client-safe.
 *
 * En Maestros › Plan de cuentas, cada código exacto de acá no se puede borrar, renombrar,
 * cambiar de código, desactivar ni cambiar Imputable (409). Cambiar un código exige un
 * prompt que cambie esta constante y el registro de Airtable juntos.
 *
 * El motor contable (CC-F6-02b) usa por nombre: deudoresPorVentas, proveedores, ivaDebitoFiscal,
 * ivaCreditoFiscal, diferenciaDeCambioGanancia y diferenciaDeCambioPerdida. Las Regularizadoras
 * (1.1.2.02, 1.2.1.99) NO van acá: el motor lee la marca Regularizadora, no su código.
 */
export const CUENTAS_SISTEMA = {
  deudoresPorVentas: "1.1.2.01",
  ivaDebitoFiscal: "2.1.3.01",
  ivaCreditoFiscal: "1.1.3.01",
  proveedores: "2.1.1.01",
  tarjetasDeCreditoAPagar: "2.1.1.03",
  anticiposDeClientes: "2.1.4.01",
  gastosPagadosPorAdelantado: "1.1.4.02",
  cajaB: "6.1.1.01",
  /** Caja y Bancos: todo el grupo, por prefijo (no protege cada cuenta del grupo). */
  cajaYBancosPrefijo: "1.1.1.",
  /** Activo No Corriente (bienes de uso e intangibles): todo el grupo, por prefijo. Categoría posible de una Compra (CC-F6-05a). */
  activoNoCorrientePrefijo: "1.2.",
  /** Diferencia de cambio (CC-F6-02b, lib/contabilidad/moneda.ts): ganancia y pérdida. */
  diferenciaDeCambioGanancia: "4.2.1.02",
  diferenciaDeCambioPerdida: "5.4.1.03",
  /** Opciones de «Otros tributos» en Ventas. */
  otrosTributosVentas: ["2.1.3.03", "2.1.3.04", "2.1.3.12", "2.1.3.13", "2.1.3.31", "2.1.3.51", "2.1.3.81"],
  /** Opciones de «Otros tributos» en Compras. */
  otrosTributosCompras: ["1.1.3.04", "1.1.3.05", "1.1.3.12", "1.1.3.13", "1.1.3.22", "1.1.3.23", "1.1.3.51", "1.1.3.81"],
  retencionesSufridasCobranzas: ["1.1.3.04", "1.1.3.12", "1.1.3.22", "1.1.3.51"],
  retencionesPracticadasPagos: ["2.1.3.03", "2.1.3.12", "2.1.3.51"],
  cuentasParticularesSocios: {
    SK: ["1.1.4.04", "2.1.4.03", "6.2.1.02"],
    LR: ["1.1.4.05", "2.1.4.04", "6.2.1.03"],
  },
} as const;

/** Todo string que aparece en un valor (anidado). */
function codigosDe(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(codigosDe);
  if (value && typeof value === "object") return Object.values(value).flatMap(codigosDe);
  return [];
}

/** Prefijos de grupo (terminan en punto): se buscan por «empieza con», no por código exacto. */
export const PREFIJOS_SISTEMA: readonly string[] = [CUENTAS_SISTEMA.cajaYBancosPrefijo, CUENTAS_SISTEMA.activoNoCorrientePrefijo];

/** Los códigos exactos del sistema, sin repetir y en orden de aparición. Son los protegidos en Maestros. */
export const CODIGOS_SISTEMA: readonly string[] = [...new Set(codigosDe(CUENTAS_SISTEMA).filter((c) => !PREFIJOS_SISTEMA.includes(c)))];

/** ¿Es una cuenta del sistema (código exacto)? */
export function esCuentaSistema(codigo: unknown): boolean {
  return typeof codigo === "string" && CODIGOS_SISTEMA.includes(codigo);
}

/**
 * Dadas las cuentas leídas de Airtable, qué códigos del sistema faltan: cada código exacto
 * que no está y cada prefijo sin ninguna cuenta imputable que empiece con él.
 */
export function cuentasSistemaFaltantes(cuentas: readonly { codigo: unknown; imputable?: unknown }[]): string[] {
  const codigos = new Set(cuentas.map((c) => (typeof c.codigo === "string" ? c.codigo.trim() : "")));
  const faltan = CODIGOS_SISTEMA.filter((c) => !codigos.has(c));
  for (const prefijo of PREFIJOS_SISTEMA) {
    const hay = cuentas.some((c) => typeof c.codigo === "string" && c.codigo.trim().startsWith(prefijo) && c.imputable !== false);
    if (!hay) faltan.push(prefijo);
  }
  return faltan;
}
