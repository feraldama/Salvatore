import api from "./api";
import type { AxiosError } from "axios";

// Repartos de la distribuidora (migración 036). El backend devuelve las
// columnas en snake_case (contrato compartido con la futura app mobile).

const fail = (error: unknown, msg: string) => {
  const axiosError = error as AxiosError<{ message?: string }>;
  return axiosError.response?.data || { message: msg };
};

export type RepartoEstado = "ARMADO" | "EN_RUTA" | "RECIBIDO" | "ANULADO";

export const REPARTO_ESTADO_LABEL: Record<RepartoEstado, string> = {
  ARMADO: "Armado",
  EN_RUTA: "En ruta",
  RECIBIDO: "Recibido",
  ANULADO: "Anulado",
};

export const REPARTO_ESTADO_BADGE: Record<RepartoEstado, string> = {
  ARMADO: "bg-amber-50 text-amber-700 border-amber-200",
  EN_RUTA: "bg-blue-50 text-blue-700 border-blue-200",
  RECIBIDO: "bg-emerald-50 text-emerald-700 border-emerald-200",
  ANULADO: "bg-slate-100 text-slate-600 border-slate-200",
};

export interface Reparto {
  id: number;
  empresa_id: number;
  fecha: string;
  vehiculo_id: number;
  vehiculo_chapa: string;
  chofer_id: string | null;
  chofer_nombre: string | null;
  estado: RepartoEstado;
  observacion: string | null;
  viaje_id: number | null;
  creado_por: string | null;
  creado_en: string;
  salida_en: string | null;
  salida_por: string | null;
  recepcion_en: string | null;
  recepcion_por: string | null;
  recepcion_observacion: string | null;
  cantidad_ventas: number;
  total_ventas: number;
  /** 1st, 2nd... trip of the vehicle that day (null if it has not left or was undone). */
  nro_salida: number | null;
  /** Ventas que volvieron sin entregar (ya no cuentan en cantidad_ventas). */
  ventas_no_entregadas: number;
  /** Cajas retornables: calculadas en vivo si está ARMADO, congeladas después. */
  cajas_salida: number;
  /** null hasta que se confirma la recepción. */
  cajas_recibidas: number | null;
  /** Recibido con algún tipo de caja que no coincide. */
  con_diferencia: boolean;
}

export interface RepartoVenta {
  venta_id: number;
  venta_fecha: string;
  venta_total: number;
  cliente: string | null;
  envio_estado: string | null;
  /** Volvió sin entregar en la recepción (quedó libre para otro reparto). */
  no_entregada: boolean;
  /** Lo cobrado por forma de pago (movimientos de caja de la venta). */
  cobro?: MontosPagoEnvio;
  /** Partial returns registered for this sale in this reparto, and their amount. */
  devoluciones?: number;
  devuelto?: number;
}

export interface RepartoProducto {
  producto_id: number;
  producto_codigo: string;
  producto_nombre: string;
  tipo_caja: string | null;
  cajas: number;
  unidades: number;
}

export interface RepartoCaja {
  tipo_caja: string;
  cajas_salida: number;
  cajas_recibidas: number | null;
}

export interface RepartoDetalle extends Reparto {
  ventas: RepartoVenta[];
  productos: RepartoProducto[];
  cajas: RepartoCaja[];
}

export interface VentaDisponible {
  venta_id: number;
  venta_fecha: string;
  venta_total: number;
  cliente_id: number | null;
  cliente: string | null;
  vehiculo_id: number;
  vehiculo_chapa: string;
  cajas: number;
}

export interface RepartoInput {
  fecha?: string;
  vehiculo_id: number;
  chofer_id?: string | null;
  observacion?: string | null;
}

export const getRepartos = async (filtros: {
  estado?: string;
  desde?: string;
  hasta?: string;
  conDiferencia?: boolean;
} = {}): Promise<Reparto[]> => {
  try {
    const res = await api.get("/repartos", { params: filtros });
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al obtener repartos");
  }
};

export const getReparto = async (id: number): Promise<RepartoDetalle> => {
  try {
    const res = await api.get(`/repartos/${id}`);
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al obtener el reparto");
  }
};

export const getVentasDisponibles = async (filtros: {
  desde?: string;
  hasta?: string;
  q?: string;
}): Promise<VentaDisponible[]> => {
  try {
    const res = await api.get("/repartos/ventas-disponibles", { params: filtros });
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al obtener ventas de envío");
  }
};

export const createReparto = async (data: RepartoInput): Promise<number> => {
  try {
    const res = await api.post("/repartos", data);
    return res.data.id;
  } catch (error) {
    throw fail(error, "Error al crear el reparto");
  }
};

export const updateReparto = async (id: number, data: RepartoInput) => {
  try {
    await api.put(`/repartos/${id}`, data);
  } catch (error) {
    throw fail(error, "Error al actualizar el reparto");
  }
};

export const anularReparto = async (id: number) => {
  try {
    await api.post(`/repartos/${id}/anular`);
  } catch (error) {
    throw fail(error, "Error al anular el reparto");
  }
};

export const asignarVentas = async (id: number, ventaIds: number[]) => {
  try {
    await api.post(`/repartos/${id}/ventas`, { venta_ids: ventaIds });
  } catch (error) {
    throw fail(error, "Error al asignar ventas");
  }
};

export const quitarVenta = async (id: number, ventaId: number) => {
  try {
    await api.delete(`/repartos/${id}/ventas/${ventaId}`);
  } catch (error) {
    throw fail(error, "Error al quitar la venta");
  }
};

// Tablet: productos y cajas por tipo de las ventas marcadas (antes de salir).
export const getResumenCarga = async (
  ventaIds: number[],
): Promise<{ productos: RepartoProducto[]; cajas: { tipo_caja: string; cajas: number }[] }> => {
  try {
    const res = await api.get("/repartos/carga", { params: { ventas: ventaIds.join(",") } });
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al calcular la carga");
  }
};

// Tablet: crea el reparto con las ventas marcadas de un vehículo y sale.
export const salidaDirecta = async (data: {
  vehiculo_id: number;
  chofer_id?: string | null;
  venta_ids: number[];
}): Promise<number> => {
  try {
    const res = await api.post("/repartos/salida-directa", data);
    return res.data.id;
  } catch (error) {
    throw fail(error, "Error al confirmar la salida");
  }
};

export const confirmarSalida = async (id: number) => {
  try {
    await api.post(`/repartos/${id}/salida`);
  } catch (error) {
    throw fail(error, "Error al confirmar la salida");
  }
};

// Ruteador: deshace una salida equivocada (primeros minutos, antes de recibir).
// El reparto se anula y sus ventas vuelven a pendientes.
// "2ª salida" for the vehicle's trip number of the day.
export const textoSalida = (n: number) => `${n}ª salida`;

export const agregarVentasEnRuta = async (id: number, ventaIds: number[]) => {
  try {
    await api.post(`/repartos/${id}/agregar-ventas`, { venta_ids: ventaIds });
  } catch (error) {
    throw fail(error, "Error al agregar las ventas");
  }
};

export const cambiarChofer = async (id: number, choferId: string) => {
  try {
    await api.post(`/repartos/${id}/chofer`, { chofer_id: choferId });
  } catch (error) {
    throw fail(error, "Error al cambiar el chofer");
  }
};

export const deshacerSalida = async (id: number) => {
  try {
    await api.post(`/repartos/${id}/deshacer-salida`);
  } catch (error) {
    throw fail(error, "Error al deshacer la salida");
  }
};

export const confirmarRecepcion = async (
  id: number,
  cajas: { tipo_caja: string; cajas_recibidas: number }[],
  observacion: string,
  noEntregadas: number[] = [],
): Promise<{ hayDiferencia: boolean; noEntregadas: number }> => {
  try {
    const res = await api.post(`/repartos/${id}/recepcion`, {
      cajas,
      observacion,
      no_entregadas: noEntregadas,
    });
    return res.data;
  } catch (error) {
    throw fail(error, "Error al registrar la recepción");
  }
};

// ── Cobro de ventas de envío (permiso CORREGIRCOBROENVIO) ─────────────────────

export type MetodoPagoEnvio = "efectivo" | "pos" | "voucher" | "transferencia";

export const METODOS_PAGO_ENVIO: { key: MetodoPagoEnvio; label: string }[] = [
  { key: "efectivo", label: "Efectivo" },
  { key: "pos", label: "POS" },
  { key: "voucher", label: "Voucher" },
  { key: "transferencia", label: "Transferencia" },
];

export type MontosPagoEnvio = Record<MetodoPagoEnvio, number>;

// cuenta_corriente is only present when the correction changed the credit balance.
export type MontosCorreccionPago = MontosPagoEnvio & { cuenta_corriente?: number };

export interface CorreccionPagoEnvio {
  id: number;
  usuario_id: string | null;
  corregido_en: string;
  antes: MontosCorreccionPago;
  despues: MontosCorreccionPago;
  observacion: string | null;
}

export interface PagosEnvio extends MontosPagoEnvio {
  venta_id: number;
  total: number;
  es_credito: boolean;
  // Credit balance still owed (Total - VentaEntrega) when the sale is CR.
  cuenta_corriente: number;
  // Why the credit cannot be turned into paid here (null when it can).
  cuenta_corriente_bloqueo: string | null;
  correcciones: CorreccionPagoEnvio[];
}

export const getPagosEnvio = async (id: number, ventaId: number): Promise<PagosEnvio> => {
  try {
    const res = await api.get(`/repartos/${id}/ventas/${ventaId}/pagos`);
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al obtener la forma de pago");
  }
};

export const corregirPagosEnvio = async (
  id: number,
  ventaId: number,
  montos: MontosPagoEnvio,
  observacion: string,
  cuentaCorriente?: number,
) => {
  try {
    await api.put(`/repartos/${id}/ventas/${ventaId}/pagos`, {
      ...montos,
      ...(cuentaCorriente === undefined ? {} : { cuenta_corriente: cuentaCorriente }),
      observacion,
    });
  } catch (error) {
    throw fail(error, "Error al corregir la forma de pago");
  }
};

// ── Partial return at delivery (migration 040) ─────────────────────────────

export type MetodoDevolucion = MetodoPagoEnvio | "cuenta_corriente";

export interface LineaDevolucion {
  linea: number;
  producto_id: number;
  producto_codigo: number | null;
  producto_nombre: string | null;
  unidad: "C" | "U";
  cantidad: number;
  precio_total: number;
  devuelta: number;
}

export interface DevolucionRegistrada {
  id: number;
  reparto_id: number | null;
  usuario_id: string | null;
  creado_en: string;
  metodo: MetodoDevolucion;
  monto: number;
  observacion: string;
  productos: {
    linea: number;
    producto_id: number;
    producto_nombre: string | null;
    unidad: "C" | "U";
    cantidad: number;
    monto: number;
  }[];
}

export interface DevolucionVenta {
  venta_id: number;
  reparto_estado: string;
  venta_total: number;
  es_credito: boolean;
  pagos: Record<MetodoDevolucion, number>;
  lineas: LineaDevolucion[];
  devoluciones: DevolucionRegistrada[];
}

export const getDevolucion = async (id: number, ventaId: number): Promise<DevolucionVenta> => {
  try {
    const res = await api.get(`/repartos/${id}/ventas/${ventaId}/devolucion`);
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al obtener la venta para la devolución");
  }
};

export const registrarDevolucion = async (
  id: number,
  ventaId: number,
  data: { productos: { linea: number; cantidad: number }[]; metodo: MetodoDevolucion; observacion: string },
): Promise<{ devolucion_id: number; monto: number }> => {
  try {
    const res = await api.post(`/repartos/${id}/ventas/${ventaId}/devolucion`, data);
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al registrar la devolución");
  }
};

// ── Day's cash-up: what each vehicle collected, by payment method ───────────

export interface RendicionSalida {
  id: number;
  nro_salida: number | null;
  estado: "EN_RUTA" | "RECIBIDO";
  chofer_nombre: string | null;
  cantidad_ventas: number;
  montos: MontosPagoEnvio;
  total: number;
}

export interface RendicionVehiculo {
  vehiculo_id: number;
  vehiculo_chapa: string;
  salidas: RendicionSalida[];
  montos: MontosPagoEnvio;
  total: number;
}

export interface RendicionDia {
  fecha: string;
  vehiculos: RendicionVehiculo[];
  montos: MontosPagoEnvio;
  total: number;
}

export const getRendicionDia = async (fecha: string): Promise<RendicionDia> => {
  try {
    const res = await api.get("/repartos/rendicion", { params: { fecha } });
    return res.data.data;
  } catch (error) {
    throw fail(error, "Error al obtener la rendición del día");
  }
};
