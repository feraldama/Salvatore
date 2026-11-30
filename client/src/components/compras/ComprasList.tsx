import { useEffect, useMemo, useState } from "react";
import DataTable from "../common/Table/DataTable";
import Combobox from "../../pages/traslados/Combobox";
import type {
  Compra,
  CompraProducto,
  CompraFilters,
} from "../../services/compras.service";
import { formatCurrency, formatMiles, formatFechaHora } from "../../utils/utils";
import { getAlmacenById } from "../../services/almacenes.service";
import SearchButton from "../common/Input/SearchButton";
import { Button } from "../common/ui";
import { PlusIcon, FunnelIcon, XMarkIcon, BuildingStorefrontIcon } from "@heroicons/react/24/outline";

const TODOS_ID = 0;

interface Pagination {
  totalItems: number;
  totalPages: number;
  [key: string]: unknown;
}

interface ComprasListProps {
  compras: Compra[];
  onSort?: (key: string, order: "asc" | "desc") => void;
  sortKey?: string;
  sortOrder?: "asc" | "desc";
  onViewDetails?: (compra: Compra) => void;
  onCreate?: () => void;
  onDelete?: (compra: Compra) => void;
  /** Change the proveedor (also for finished compras). */
  onCambiarProveedor?: (compra: Compra) => void;
  onSearch: (value: string) => void;
  searchTerm: string;
  onKeyPress?: React.KeyboardEventHandler<HTMLInputElement>;
  onSearchSubmit: () => void;
  pagination?: Pagination;
  filters?: CompraFilters;
  onFiltersChange?: (filters: CompraFilters) => void;
  almacenes?: { AlmacenId: number; AlmacenNombre: string }[];
  proveedores?: { ProveedorId: number; ProveedorNombre: string }[];
  showFilters?: boolean;
  onToggleFilters?: () => void;
}

interface CompraWithId extends Compra {
  id: number;
  AlmacenNombre?: string;
  [key: string]:
    | string
    | number
    | boolean
    | undefined
    | CompraProducto[]
    | { ProveedorId: number; ProveedorNombre: string; ProveedorRUC: string };
}

const ComprasList = ({
  compras,
  onSort,
  sortKey,
  sortOrder,
  onViewDetails,
  onCreate,
  onDelete,
  onCambiarProveedor,
  onSearch,
  searchTerm,
  onKeyPress,
  onSearchSubmit,
  pagination,
  filters,
  onFiltersChange,
  almacenes = [],
  proveedores = [],
  showFilters = false,
  onToggleFilters,
}: ComprasListProps) => {
  const [comprasWithAlmacen, setComprasWithAlmacen] = useState<CompraWithId[]>(
    []
  );

  const activeFilters = filters || {};
  const activeFilterCount = Object.values(activeFilters).filter(
    (v) => v !== undefined && v !== "" && v !== null
  ).length;

  const updateFilter = <K extends keyof CompraFilters>(
    key: K,
    value: CompraFilters[K] | ""
  ) => {
    if (!onFiltersChange) return;
    const next: CompraFilters = { ...activeFilters };
    if (value === "" || value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
    onFiltersChange(next);
  };

  // "Todos" va primero en el combobox; el id 0 no choca con ningún proveedor.
  const opcionesProveedor = useMemo(
    () => [
      { id: TODOS_ID, label: "Todos" },
      ...proveedores.map((p) => ({ id: p.ProveedorId, label: p.ProveedorNombre })),
    ],
    [proveedores]
  );

  const clearFilters = () => {
    if (!onFiltersChange) return;
    onFiltersChange({});
  };

  const [fechaDesdeLocal, setFechaDesdeLocal] = useState(
    activeFilters.fechaDesde || ""
  );
  const [fechaHastaLocal, setFechaHastaLocal] = useState(
    activeFilters.fechaHasta || ""
  );
  useEffect(() => {
    setFechaDesdeLocal(activeFilters.fechaDesde || "");
  }, [activeFilters.fechaDesde]);
  useEffect(() => {
    setFechaHastaLocal(activeFilters.fechaHasta || "");
  }, [activeFilters.fechaHasta]);

  useEffect(() => {
    const loadAlmacenesData = async () => {
      const comprasData = compras.map((compra) => ({
        ...compra,
        id: compra.CompraId,
      }));

      try {
        const comprasWithAlmacenData = await Promise.all(
          comprasData.map(async (compra) => {
            try {
              const almacen = await getAlmacenById(compra.AlmacenId);
              return {
                ...compra,
                AlmacenNombre: almacen.AlmacenNombre,
              };
            } catch (error) {
              console.error(
                `Error al cargar almacén ${compra.AlmacenId}:`,
                error
              );
              return compra;
            }
          })
        );
        setComprasWithAlmacen(comprasWithAlmacenData);
      } catch (error) {
        console.error("Error al cargar datos de almacenes:", error);
        setComprasWithAlmacen(comprasData);
      }
    };

    loadAlmacenesData();
  }, [compras]);

  const getTipoCompraText = (tipo: string) => {
    switch (tipo) {
      case "CO":
        return "Contado";
      case "CR":
        return "Crédito";
      default:
        return tipo;
    }
  };

  const columns = [
    {
      key: "CompraId",
      label: "ID",
    },
    {
      key: "CompraFecha",
      label: "Fecha",
      // dd/mm/aaaa (con hora si el dato la trae). formatFechaHora parsea los
      // componentes del string ISO, evitando el desfase de zona horaria.
      render: (compra: CompraWithId) => formatFechaHora(compra.CompraFecha),
    },
    {
      key: "Proveedor",
      label: "Proveedor",
      render: (compra: CompraWithId) =>
        compra.ProveedorNombre
          ? compra.ProveedorNombre
          : `Proveedor #${compra.ProveedorId}`,
    },
    {
      key: "AlmacenNombre",
      label: "Almacén",
      render: (compra: CompraWithId) =>
        compra.AlmacenNombre || `Almacén #${compra.AlmacenId}`,
    },
    {
      key: "CompraTipo",
      label: "Tipo",
      render: (compra: CompraWithId) => getTipoCompraText(compra.CompraTipo),
    },
    {
      key: "CompraFactura",
      label: "Factura",
    },
    {
      key: "Total",
      label: "Total",
      numeric: true,
      render: (compra: CompraWithId) => formatCurrency(Number(compra.Total)),
    },
    {
      key: "CompraEntrega",
      label: "Entrega",
      numeric: true,
      render: (compra: CompraWithId) =>
        compra.CompraEntrega
          ? formatCurrency(Number(compra.CompraEntrega))
          : "-",
    },
    {
      key: "UsuarioId",
      label: "Usuario",
    },
  ];

  const getStatusColor = (status: unknown) => {
    switch (status) {
      case "P":
        return "bg-warning-500"; // Pendiente
      case "C":
        return "bg-success-500"; // Completado
      case "A":
        return "bg-danger-600"; // Anulado
      default:
        return "bg-text-subtle";
    }
  };

  const getStatusText = (status: unknown) => {
    switch (status) {
      case "P":
        return "Pendiente";
      case "C":
        return "Completado";
      case "A":
        return "Anulado";
      default:
        return "Desconocido";
    }
  };

  return (
    <>
      <div className="flex flex-col sm:flex-row gap-4 mb-4">
        <div className="flex-1">
          <SearchButton
            searchTerm={searchTerm}
            onSearch={onSearch}
            onKeyPress={onKeyPress}
            onSearchSubmit={onSearchSubmit}
            placeholder="Buscar compras..."
          />
        </div>
        <div className="py-4 flex gap-2">
          {onFiltersChange && onToggleFilters && (
            <button
              type="button"
              onClick={onToggleFilters}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-text-muted bg-surface border border-border rounded-md hover:bg-surface-sunken focus:outline-none focus:ring-2 focus:ring-brand-500 cursor-pointer"
            >
              <FunnelIcon className="w-4 h-4" />
              Filtros
              {activeFilterCount > 0 && (
                <span className="inline-flex items-center justify-center min-w-5 h-5 px-1.5 text-xs font-semibold text-white bg-brand-600 rounded-full">
                  {activeFilterCount}
                </span>
              )}
            </button>
          )}
          {onCreate && (
            <Button leftIcon={PlusIcon} onClick={onCreate}>
              Nueva Compra
            </Button>
          )}
        </div>
      </div>
      {onFiltersChange && showFilters && (
        <div className="bg-surface-sunken border border-border rounded-lg p-4 mb-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <div>
              <label className="block mb-1 text-xs font-medium text-text-muted">
                Tipo
              </label>
              <select
                value={activeFilters.tipo || ""}
                onChange={(e) =>
                  updateFilter(
                    "tipo",
                    (e.target.value as CompraFilters["tipo"]) || ""
                  )
                }
                className="w-full bg-surface border border-border text-text text-sm rounded-md focus:ring-brand-500 focus:border-brand-600 p-2"
              >
                <option value="">Todos</option>
                <option value="CO">Contado</option>
                <option value="CR">Crédito</option>
              </select>
            </div>
            <div>
              <label className="block mb-1 text-xs font-medium text-text-muted">
                Proveedor
              </label>
              <Combobox
                value={
                  activeFilters.proveedorId
                    ? Number(activeFilters.proveedorId)
                    : TODOS_ID
                }
                opciones={opcionesProveedor}
                placeholder="Escribí para buscar…"
                soloAlElegir
                onSelect={(id) =>
                  updateFilter("proveedorId", id && id !== TODOS_ID ? id : "")
                }
              />
            </div>
            <div>
              <label className="block mb-1 text-xs font-medium text-text-muted">
                Almacén
              </label>
              <select
                value={activeFilters.almacenId ?? ""}
                onChange={(e) =>
                  updateFilter("almacenId", e.target.value || "")
                }
                className="w-full bg-surface border border-border text-text text-sm rounded-md focus:ring-brand-500 focus:border-brand-600 p-2"
              >
                <option value="">Todos</option>
                {almacenes.map((a) => (
                  <option key={a.AlmacenId} value={a.AlmacenId}>
                    {a.AlmacenNombre}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block mb-1 text-xs font-medium text-text-muted">
                Desde
              </label>
              <input
                type="date"
                value={fechaDesdeLocal}
                max={fechaHastaLocal || undefined}
                onChange={(e) => setFechaDesdeLocal(e.target.value)}
                onBlur={(e) => {
                  const value = e.target.value;
                  if (value && fechaHastaLocal && value > fechaHastaLocal) {
                    setFechaDesdeLocal(activeFilters.fechaDesde || "");
                    return;
                  }
                  if (value !== (activeFilters.fechaDesde || "")) {
                    updateFilter("fechaDesde", value);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                className="w-full bg-surface border border-border text-text text-sm rounded-md focus:ring-brand-500 focus:border-brand-600 p-2"
              />
            </div>
            <div>
              <label className="block mb-1 text-xs font-medium text-text-muted">
                Hasta
              </label>
              <input
                type="date"
                value={fechaHastaLocal}
                min={fechaDesdeLocal || undefined}
                onChange={(e) => setFechaHastaLocal(e.target.value)}
                onBlur={(e) => {
                  const value = e.target.value;
                  if (value && fechaDesdeLocal && value < fechaDesdeLocal) {
                    setFechaHastaLocal(activeFilters.fechaHasta || "");
                    return;
                  }
                  if (value !== (activeFilters.fechaHasta || "")) {
                    updateFilter("fechaHasta", value);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                className="w-full bg-surface border border-border text-text text-sm rounded-md focus:ring-brand-500 focus:border-brand-600 p-2"
              />
            </div>
          </div>
          {activeFilterCount > 0 && (
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-sm text-text-muted hover:text-text cursor-pointer"
              >
                <XMarkIcon className="w-4 h-4" />
                Limpiar filtros
              </button>
            </div>
          )}
        </div>
      )}
      <div className="flex justify-between items-center mb-4">
        <div className="text-sm text-text-muted">
          Mostrando {formatMiles(comprasWithAlmacen.length)} de{" "}
          {formatMiles(pagination?.totalItems || comprasWithAlmacen.length)}{" "}
          compras
        </div>
      </div>

      <DataTable<CompraWithId>
        columns={columns}
        data={comprasWithAlmacen}
        onEdit={onViewDetails}
        onDelete={onDelete}
        extraActions={
          onCambiarProveedor
            ? (compra) => (
                <button
                  onClick={() => onCambiarProveedor(compra)}
                  aria-label="Cambiar proveedor"
                  title="Cambiar proveedor"
                  className="inline-flex items-center justify-center h-9 w-9 rounded-md text-brand-700 hover:bg-brand-50 transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
                >
                  <BuildingStorefrontIcon className="h-5 w-5" />
                </button>
              )
            : undefined
        }
        emptyMessage="No hay compras registradas"
        getStatusColor={getStatusColor}
        getStatusText={getStatusText}
        sortKey={sortKey}
        sortOrder={sortOrder}
        onSort={onSort}
      />
    </>
  );
};

export default ComprasList;
