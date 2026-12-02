import {
  ArrowLeftRight,
  BookCopy,
  BookOpen,
  BookText,
  Calculator,
  Briefcase,
  ChartColumn,
  Building2,
  Clock,
  Database,
  FileDown,
  FileText,
  FolderKanban,
  Handshake,
  Landmark,
  List,
  ListTree,
  Scale,
  TrendingUp,
  Receipt,
  LayoutDashboard,
  ShoppingCart,
  SlidersHorizontal,
  Tags,
  Truck,
  UserPlus,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";

import { CLIENTE_HOME, type Role } from "@/lib/roles";

export interface NavLink {
  label: string;
  href: string;
  icon: LucideIcon;
  /** Activo solo en esa ruta exacta (p. ej. /ventas, que tiene /ventas/importar abajo). */
  exact?: boolean;
}

export interface NavGroup extends NavLink {
  children: readonly NavLink[];
}

export type NavItem = NavLink | NavGroup;

export function isNavGroup(item: NavItem): item is NavGroup {
  return "children" in item;
}

export const MAESTROS: readonly NavLink[] = [
  { label: "Clientes", href: "/maestros/clientes", icon: Building2 },
  { label: "Proveedores", href: "/maestros/proveedores", icon: Truck },
  { label: "Proyectos", href: "/maestros/proyectos", icon: FolderKanban },
  { label: "Socios", href: "/maestros/socios", icon: Handshake },
  { label: "Cuentas", href: "/maestros/cuentas", icon: Landmark },
  { label: "Categorías", href: "/maestros/categorias", icon: Tags },
  // CC-F6-01: junto a Categorías (Categorías se retira en F6-10).
  { label: "Plan de cuentas", href: "/maestros/plan-de-cuentas", icon: ListTree },
  { label: "Unidades de negocio", href: "/maestros/unidades-de-negocio", icon: Briefcase },
  { label: "Tipos de operación", href: "/maestros/tipos-de-operacion", icon: ArrowLeftRight },
  { label: "Tipos de comprobante", href: "/maestros/tipos-de-comprobante", icon: FileText },
  { label: "Parámetros", href: "/maestros/parametros", icon: SlidersHorizontal },
];

export const REPORTES_NAV: readonly NavLink[] = [
  { label: "Resultados", href: "/reportes/resultados", icon: TrendingUp },
  { label: "Por UN y proyecto", href: "/reportes/resultados-por-proyecto", icon: FolderKanban },
  { label: "Socios", href: "/reportes/socios", icon: Handshake },
  { label: "Saldos", href: "/reportes/saldos", icon: Scale },
  { label: "Proforma", href: "/reportes/proforma", icon: FileText },
];

/** Contabilidad (Fase 6): Diario (CC-F6-03a), Mayores y Balance (CC-F6-03b). */
export const CONTABILIDAD_NAV: readonly NavLink[] = [
  { label: "Diario", href: "/contabilidad/diario", icon: BookText },
  { label: "Mayores", href: "/contabilidad/mayores", icon: BookCopy },
  { label: "Balance", href: "/contabilidad/balance", icon: Calculator },
];

export const NAV_BY_ROLE: Record<Role, readonly NavItem[]> = {
  Admin: [
    { label: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
    { label: "Horas", href: "/horas", icon: Clock },
    {
      label: "Ventas",
      href: "/ventas",
      icon: Receipt,
      children: [
        { label: "Comprobantes", href: "/ventas", icon: List, exact: true },
        { label: "Importar", href: "/ventas/importar", icon: FileDown },
      ],
    },
    {
      label: "Compras",
      href: "/compras",
      icon: ShoppingCart,
      children: [
        { label: "Comprobantes", href: "/compras", icon: List, exact: true },
        { label: "Importar", href: "/compras/importar", icon: FileDown },
      ],
    },
    { label: "Tesorería", href: "/tesoreria", icon: Wallet },
    { label: "Reportes", href: "/reportes", icon: ChartColumn, children: REPORTES_NAV },
    { label: "Contabilidad", href: "/contabilidad", icon: BookOpen, children: CONTABILIDAD_NAV },
    { label: "Usuarios", href: "/usuarios", icon: Users },
    { label: "Maestros", href: "/maestros", icon: Database, children: MAESTROS },
    // Después de Maestros (donde está Clientes): un lead convertido pasa a Maestros › Clientes.
    { label: "Leads", href: "/leads", icon: UserPlus },
  ],
  Empleado: [{ label: "Mis horas", href: "/mis-horas", icon: Clock }],
  Cliente: [{ label: "Horas", href: CLIENTE_HOME, icon: Clock }],
};

export { HOME_BY_ROLE } from "@/lib/roles";

export function isActivePath(pathname: string, href: string, exact = false): boolean {
  return pathname === href || (!exact && pathname.startsWith(`${href}/`));
}
