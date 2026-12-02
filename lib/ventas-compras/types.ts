/** Tipos de la importación ARCA que viajan entre servidor y cliente. Client-safe. */
import type { ContextoContableCompras } from "@/lib/contabilidad/compras-importacion";
import type { ContextoContableVentas } from "@/lib/contabilidad/ventas-importacion";
import type { Kind } from "./columns";

export interface Ref {
  id: string;
  nombre: string;
}

/**
 * «falta_asiento» (Ventas CC-F6-04b-FIX, Compras CC-F6-05b): el comprobante ya existe, lo creó la
 * importación con asiento («Categoría cuenta» cargada) y no tiene asiento Vigente. Se puede confirmar: no
 * se crea otro comprobante, solo su asiento.
 */
export type Estado = "nueva" | "ya_importada" | "falta_asiento" | "duplicada" | "error";

export const ESTADO_LABEL: Record<Estado, string> = {
  nueva: "Nueva",
  ya_importada: "Ya importada",
  falta_asiento: "Falta asiento",
  duplicada: "Duplicada en el archivo",
  error: "Con error",
};

/** Valor de una columna ARCA ya leído: fecha ISO, texto, entero o número. */
export type Dato = string | number | null;

/** Importes en pesos, en centavos enteros y con el signo del comprobante. */
export interface Importes {
  total: number;
  iva: number;
  otros: number;
  neto: number;
}

export interface ProveedorFila {
  /** null = no existe: se crea al confirmar. */
  id: string | null;
  nombre: string;
  /** 11 dígitos */
  cuit: string;
  categoriaPorDefecto: string | null;
}

/** Una fila del archivo con todo lo que no depende de las ediciones. */
export interface FilaBase {
  /** Número de fila en el Excel (1 = primera fila de la hoja). */
  fila: number;
  clave: string | null;
  estado: Estado;
  /** Motivo si estado = "error". */
  error: string | null;
  /** Columnas ARCA por clave (las de columns.ts). Fecha en ISO. */
  datos: Record<string, Dato>;
  codigo: number | null;
  /** 1, −1, o 0 si el tipo no se reconoce. */
  signo: number;
  tipoComprobanteId: string | null;
  importes: Importes;
  /** "YYYY-MM-01" del mes de la Fecha (Mes devengado por defecto). */
  mesFecha: string | null;
  /** Ventas: cliente con el mismo CUIT que el receptor (si no hay proyecto). */
  clientePorCuit: Ref | null;
  /** Compras: proveedor por CUIT del emisor (existente o a crear). */
  proveedor: ProveedorFila | null;
  /** Solo estado «falta_asiento»: la Venta existente, con lo que tiene guardado (el asiento sale de esto). */
  ventaExistente?: VentaReparable;
  /** Solo estado «falta_asiento» en Compras (CC-F6-05b): la Compra existente, con lo que tiene guardado. */
  compraExistente?: CompraReparable;
}

/** Una Venta ya creada sin asiento Vigente (IDs de lo guardado en la Venta). */
export interface VentaReparable {
  id: string;
  cuenta: string | null;
  cuentaOt: string | null;
  proyecto: string | null;
  unidadNegocio: string | null;
  cliente: string | null;
}

/** Una Compra ya creada sin asiento Vigente (IDs de lo guardado en la Compra, CC-F6-05b). */
export interface CompraReparable {
  id: string;
  cuenta: string | null;
  cuentaOt: string | null;
  formaDePago: string | null;
  proyecto: string | null;
  unidadNegocio: string | null;
  proveedor: string | null;
  /** «Asignación» guardada (solo para mostrar; nunca cambia el asiento). */
  asignacion: string | null;
}

/** Lo que el usuario puede cambiar antes de confirmar. Vacío / ausente = valor por defecto. */
export interface Ediciones {
  /** "YYYY-MM" */
  mesDevengado?: string;
  proyecto?: string;
  unidadNegocio?: string;
  categoria?: string;
  /** Solo Compras. */
  socio?: string;
  observaciones?: string;
  /** Importación con asiento (Ventas CC-F6-04b, Compras CC-F6-05b): ID de la cuenta del Plan para la Categoría. */
  cuenta?: string;
  /** Importación con asiento: ID de la cuenta de Otros Tributos. */
  cuentaOt?: string;
  /** Solo Compras (CC-F6-05b): ID de la cuenta de la Forma de pago. */
  formaDePago?: string;
  /** Solo Compras (CC-F6-05b): «Corporativo», «SK» o «LR» (nunca cambia el asiento). */
  asignacion?: string;
}

export const EDICION_KEYS = ["mesDevengado", "proyecto", "unidadNegocio", "categoria", "socio", "observaciones", "cuenta", "cuentaOt", "formaDePago", "asignacion"] as const;
export const OBSERVACIONES_MAX = 2000;

export interface ProyectoCtx {
  id: string;
  codigo: string;
  activo: boolean;
  cliente: Ref | null;
  unidadNegocio: string | null;
}

export interface CategoriaCtx {
  id: string;
  nombre: string;
  tipo: string | null;
  requiereProyecto: boolean;
}

export interface Contexto {
  proyectos: ProyectoCtx[];
  unidades: Ref[];
  categorias: CategoriaCtx[];
  socios: Ref[];
  /** Ventas: Parámetro «Categoría por defecto en Ventas» (nombre) y la categoría que le corresponde. */
  categoriaVentasPorDefecto: { nombre: string | null; id: string | null };
  /** Solo la vista previa / confirmación de la importación de Ventas (CC-F6-04b, Admin). */
  contable?: ContextoContableVentas;
  /** Solo la vista previa / confirmación de la importación de Compras (CC-F6-05b, Admin). */
  contableCompras?: ContextoContableCompras;
}

export interface Resumen {
  total: number;
  nuevas: number;
  yaImportadas: number;
  /** Ventas y Compras: ya creadas sin asiento Vigente (se reparan al confirmar). */
  faltaAsiento: number;
  duplicadas: number;
  conError: number;
}

export interface Preview {
  tipo: Kind;
  filas: FilaBase[];
  contexto: Contexto;
  resumen: Resumen;
  /** Proveedores que se crearían (Compras). */
  proveedoresNuevos: { nombre: string; cuit: string }[];
}

export interface ResultadoImportacion {
  importadas: number;
  omitidas: {
    yaImportadas: number;
    duplicadasEnArchivo: number;
    /** Otra importación en paralelo guardó la misma Clave ARCA primero. */
    enParalelo: number;
  };
  conError: { fila: number; motivo: string }[];
  proveedoresCreados: { nombre: string; cuit: string }[];
  /** Ventas: Ventas existentes («Falta asiento») a las que esta tanda les registró el asiento. */
  reparadas?: number;
  /**
   * Ventas (CC-F6-04b-FIX2, reintento idempotente): claves pedidas que ya estaban importadas (Venta con
   * asiento, o una vieja «Ya importada»): se saltearon sin escribir.
   */
  yaImportadas?: number;
  /** Ventas «Falta asiento» a las que otro pedido les registró el asiento mientras tanto (409 del motor): no se tocaron. */
  yaTeniaAsiento?: number;
  /**
   * Ventas: comprobantes del archivo que, después de esta tanda, siguen sin importar (no están en la
   * base, o están sin asiento Vigente). Calculado desde la base. Ausente si no se pudo leer.
   */
  pendientes?: number;
  /** Sincronización: el log no se pudo actualizar (la importación sí se hizo). Aviso no bloqueante. */
  avisoRegistro?: string;
}
