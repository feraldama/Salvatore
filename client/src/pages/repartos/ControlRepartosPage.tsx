import { useCallback, useEffect, useMemo, useState } from "react";
import Swal from "sweetalert2";
import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowsRightLeftIcon,
  BanknotesIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  PlusIcon,
  TruckIcon,
  ArrowUturnLeftIcon,
} from "@heroicons/react/24/outline";
import {
  Button,
  LoadingState,
  ErrorState,
  EmptyState,
  Modal,
  PermissionDenied,
} from "../../components/common/ui";
import { usePermiso } from "../../hooks/usePermiso";
import {
  getRepartos,
  getReparto,
  confirmarSalida,
  confirmarRecepcion,
  deshacerSalida,
  cambiarChofer,
  agregarVentasEnRuta,
  textoSalida,
  getVentasDisponibles,
  getResumenCarga,
  getRendicionDia,
  salidaDirecta,
  METODOS_PAGO_ENVIO,
  type MetodoPagoEnvio,
  type MontosPagoEnvio,
  type RendicionDia,
  type Reparto,
  type RepartoDetalle,
  type VentaDisponible,
} from "../../services/reparto.service";
import {
  getChoferes,
  getChoferesDeVehiculo,
  getVehiculosActivos,
  type Chofer,
  type VehiculoFlota,
} from "../../services/flota.service";
import { updateEnvioVehiculo } from "../../services/venta.service";
import { formatFecha, formatFechaHora, formatMiles } from "../../utils/utils";
import { labelTipoCaja } from "../../utils/tiposCaja";
import { hoyISO, sumarDias } from "./fechas";
import { imprimirHojaDeCarga } from "./hojaDeCarga";
import { CorregirCobroModal } from "./RepartosPage";
import { DevolucionModal } from "./DevolucionModal";

// Pantalla del RUTEADOR (pensada para tablet): controla la SALIDA y la
// RECEPCIÓN de los vehículos, contando las cajas retornables por tipo. La
// salida se arma acá mismo: una pestaña por vehículo con las ventas de envío
// que ya traen ese vehículo desde la venta; el ruteador marca las que salen y
// confirma. Botones y números grandes para uso táctil.

type Modo = "salida" | "recepcion";
const msg = (e: unknown, fallback: string) =>
  (e as { message?: string })?.message || fallback;
const REFRESCO_MS = 30000;
// Minutos en que una salida se puede deshacer (api: VENTANA_DESHACER_MIN en
// reparto.model; el servidor es el que manda).
const VENTANA_DESHACER_MIN = 15;
const puedeDeshacer = (salidaEn: string | null) =>
  Boolean(salidaEn) && Date.now() - new Date(salidaEn!).getTime() < VENTANA_DESHACER_MIN * 60_000;

function TarjetaReparto({ r, onClick }: { r: Reparto; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="text-left w-full rounded-xl border-2 border-border bg-surface p-5 shadow-sm hover:border-brand-600 active:bg-surface-sunken transition-colors cursor-pointer"
    >
      <div className="flex items-center gap-3">
        <TruckIcon className="h-9 w-9 text-brand-700 shrink-0" />
        <div className="min-w-0">
          <div className="text-2xl font-bold text-text">
            {r.vehiculo_chapa}
            {r.nro_salida != null && (
              <span className="ml-2 text-brand-700">· {textoSalida(r.nro_salida)}</span>
            )}
          </div>
          <div className="text-base text-text-muted truncate">{r.chofer_nombre ?? "Sin chofer asignado"}</div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-text-muted">
        <span>Reparto #{r.id}</span>
        <span>{formatFecha(r.fecha)}</span>
        <span>{r.cantidad_ventas} venta(s)</span>
        {r.salida_en && <span>Salió {formatFechaHora(r.salida_en)}</span>}
      </div>
    </button>
  );
}

// ── Salida por vehículo (pestañas) ─────────────────────────────────────────
const nombreChofer = (c: Chofer) => `${c.nombre} ${c.apellido ?? ""}`.trim();

// Una venta pendiente vendida hace más de DIAS_ATRASO días se resalta.
const DIAS_ATRASO = 2;

type ResumenCarga = Awaited<ReturnType<typeof getResumenCarga>>;
type Grupo = { clave: string; cliente: string; fecha: string; ventas: VentaDisponible[] };

// Grouped by customer and sale date (customer A-Z, newest date first): one
// tap marks that customer's sales of that day only, never older pending ones.
function agruparVentas(ventas: VentaDisponible[]): Grupo[] {
  const m = new Map<string, Grupo>();
  for (const v of ventas) {
    const fecha = String(v.venta_fecha).slice(0, 10);
    const clave = `${v.cliente_id != null ? `c${v.cliente_id}` : `v${v.venta_id}`}|${fecha}`;
    const g = m.get(clave) ?? { clave, cliente: v.cliente ?? "Sin cliente", fecha, ventas: [] };
    g.ventas.push(v);
    m.set(clave, g);
  }
  return [...m.values()].sort((a, b) => a.cliente.localeCompare(b.cliente) || b.fecha.localeCompare(a.fecha));
}

// Distinct customers among the sales (a sale without customer counts as one).
const contarClientes = (ventas: VentaDisponible[]) =>
  new Set(ventas.map((v) => (v.cliente_id != null ? `c${v.cliente_id}` : `v${v.venta_id}`))).size;

const casillaCls = (estado: "si" | "no" | "algunas") =>
  `h-8 w-8 shrink-0 rounded-lg border-2 flex items-center justify-center text-xl font-bold ${
    estado === "no" ? "border-border" : "border-brand-600 bg-brand-600 text-white"
  }`;

function SalidaPorVehiculo({ puedeEditar }: { puedeEditar: boolean }) {
  const limiteAtraso = sumarDias(hoyISO(), -DIAS_ATRASO);
  const [ventas, setVentas] = useState<VentaDisponible[]>([]);
  // Repartos en ruta (sin recibir), para avisar antes de otra salida del mismo vehículo.
  const [enRuta, setEnRuta] = useState<Reparto[]>([]);
  // Today's repartos, to number the next trip of each vehicle (1ª, 2ª salida...).
  const [deHoy, setDeHoy] = useState<Reparto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<number | null>(null);
  const [sel, setSel] = useState<Set<number>>(() => new Set());
  const [busqueda, setBusqueda] = useState("");
  const [choferes, setChoferes] = useState<Chofer[]>([]);
  const [vehiculosFlota, setVehiculosFlota] = useState<VehiculoFlota[]>([]);
  // Choferes asignados a cada vehículo en Flota (se propone el primero activo)
  // y el que eligió el ruteador, por vehículo.
  const [asignadosDe, setAsignadosDe] = useState<Record<number, string[]>>({});
  const [choferDe, setChoferDe] = useState<Record<number, string>>({});
  const [resumen, setResumen] = useState<ResumenCarga | null>(null);
  // The full product list is shown by default (client request); it can be collapsed.
  const [verProductos, setVerProductos] = useState(true);
  const [saving, setSaving] = useState(false);

  const cargar = useCallback(async (silencioso = false) => {
    if (!silencioso) setLoading(true);
    setError(null);
    try {
      // Todas las pendientes: las viejas de antes de los repartos se
      // cerraron con scripts/cerrar_envios_pendientes.js.
      const [data, rutas, hoy] = await Promise.all([
        getVentasDisponibles({}),
        getRepartos({ estado: "EN_RUTA" }).catch(() => [] as Reparto[]),
        getRepartos({ desde: hoyISO(), hasta: hoyISO() }).catch(() => [] as Reparto[]),
      ]);
      setVentas(data);
      setEnRuta(rutas);
      setDeHoy(hoy);
      // Lo marcado que ya salió (otra tablet) o cambió de vehículo se desmarca.
      const ids = new Set(data.map((v) => v.venta_id));
      setSel((prev) => new Set([...prev].filter((id) => ids.has(id))));
    } catch (e) {
      setError(msg(e, "Error al obtener las ventas de envío"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (saving) return;
    cargar();
    const t = window.setInterval(() => cargar(true), REFRESCO_MS);
    return () => window.clearInterval(t);
  }, [cargar, saving]);

  useEffect(() => {
    getChoferes()
      .then((cs) => setChoferes(cs.filter((c) => c.estado !== "I")))
      .catch(() => setChoferes([]));
    getVehiculosActivos()
      .then(setVehiculosFlota)
      .catch(() => setVehiculosFlota([]));
  }, []);

  const vehiculos = useMemo(() => {
    const m = new Map<number, { id: number; chapa: string; n: number; atrasadas: number }>();
    for (const v of ventas) {
      const x = m.get(v.vehiculo_id) ?? { id: v.vehiculo_id, chapa: v.vehiculo_chapa, n: 0, atrasadas: 0 };
      x.n++;
      if (String(v.venta_fecha).slice(0, 10) < limiteAtraso) x.atrasadas++;
      m.set(v.vehiculo_id, x);
    }
    return [...m.values()].sort((a, b) => a.chapa.localeCompare(b.chapa));
  }, [ventas, limiteAtraso]);

  const actual = vehiculos.find((v) => v.id === tab) ?? vehiculos[0] ?? null;
  const ventasTab = useMemo(
    () => (actual ? ventas.filter((v) => v.vehiculo_id === actual.id) : []),
    [ventas, actual],
  );
  const marcadas = ventasTab.filter((v) => sel.has(v.venta_id));
  const cajasMarcadas = marcadas.reduce((a, v) => a + v.cajas, 0);

  // Búsqueda por cliente o N° de venta; "Marcar todas" actúa sobre lo visible.
  const visibles = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    if (!q) return ventasTab;
    return ventasTab.filter(
      (v) => String(v.venta_id).includes(q) || (v.cliente ?? "").toLowerCase().includes(q),
    );
  }, [ventasTab, busqueda]);
  // The same search over the other vehicles' pending sales (assigned by
  // mistake to another vehicle), so they can be brought to this tab.
  const enOtros = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    if (!q || !actual) return [];
    return ventas.filter(
      (v) =>
        v.vehiculo_id !== actual.id &&
        (String(v.venta_id).includes(q) || (v.cliente ?? "").toLowerCase().includes(q)),
    );
  }, [ventas, actual, busqueda]);
  const todas = visibles.length > 0 && visibles.every((v) => sel.has(v.venta_id));

  const grupos = useMemo(() => agruparVentas(visibles), [visibles]);
  const clientesMarcados = contarClientes(marcadas);

  // Resumen de carga de lo marcado (productos y cajas por tipo), en vivo.
  const claveMarcadas = marcadas
    .map((v) => v.venta_id)
    .sort((a, b) => a - b)
    .join(",");
  useEffect(() => {
    if (!claveMarcadas) {
      setResumen(null);
      return;
    }
    let vigente = true;
    const t = window.setTimeout(() => {
      getResumenCarga(claveMarcadas.split(",").map(Number))
        .then((r) => vigente && setResumen(r))
        .catch(() => vigente && setResumen(null));
    }, 300);
    return () => {
      vigente = false;
      window.clearTimeout(t);
    };
  }, [claveMarcadas]);

  // Trae los choferes asignados al vehículo la primera vez que se abre la pestaña.
  useEffect(() => {
    if (!actual || asignadosDe[actual.id] !== undefined) return;
    const id = actual.id;
    getChoferesDeVehiculo(id)
      .catch(() => [] as string[])
      .then((ids) => setAsignadosDe((p) => ({ ...p, [id]: ids })));
  }, [actual, asignadosDe]);

  // Solo vale un chofer activo (los inactivos no están en la lista).
  const activo = (id: string) => choferes.find((c) => c.usuario_id.trim() === id.trim());
  const asignados = actual ? asignadosDe[actual.id] : undefined;
  const elegido = actual ? choferDe[actual.id] : undefined;
  const propuesto = (asignados ?? []).find((id) => activo(id));
  const chofer = activo(elegido ?? propuesto ?? "");
  const choferId = chofer?.usuario_id ?? "";
  const sinChoferEnFlota = asignados !== undefined && choferes.length > 0 && !propuesto;
  const enRutaDelVehiculo = actual ? enRuta.filter((r) => r.vehiculo_id === actual.id) : [];
  const proximaSalida = actual
    ? deHoy.filter((r) => r.vehiculo_id === actual.id && r.nro_salida != null).length + 1
    : 1;
  const textoEnRuta = enRutaDelVehiculo
    .map((r) => `#${r.id}${r.salida_en ? ` (salió ${formatFechaHora(r.salida_en)})` : ""}`)
    .join(", ");

  const marcar = (ids: number[], valor: boolean) =>
    setSel((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (valor) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const toggle = (id: number) => marcar([id], !sel.has(id));

  const mover = async (v: VentaDisponible) => {
    const otros = vehiculosFlota.filter((x) => x.id !== v.vehiculo_id);
    if (!otros.length) {
      Swal.fire("Sin otros vehículos", "No hay otro vehículo activo en Flota.", "info");
      return;
    }
    const r = await Swal.fire({
      title: `Pasar la venta #${v.venta_id} a otro vehículo`,
      text: v.cliente ?? undefined,
      input: "select",
      inputOptions: Object.fromEntries(otros.map((x) => [String(x.id), x.chapa])),
      inputPlaceholder: "Elija el vehículo",
      showCancelButton: true,
      confirmButtonText: "Pasar",
      cancelButtonText: "Cancelar",
      inputValidator: (val) => (val ? undefined : "Elija el vehículo"),
    });
    if (!r.isConfirmed) return;
    try {
      const res = await updateEnvioVehiculo(v.venta_id, Number(r.value));
      marcar([v.venta_id], false);
      Swal.fire({ icon: "success", title: `Pasada a ${res.chapa}`, timer: 1500, showConfirmButton: false });
      cargar(true);
    } catch (e) {
      Swal.fire("No se pudo pasar", msg(e, "Error al cambiar el vehículo"), "error");
      cargar(true);
    }
  };

  // A sale searched from this tab that was assigned to another vehicle by
  // mistake: bring it here and leave it marked to go out on this trip.
  const traer = async (v: VentaDisponible) => {
    if (!actual) return;
    const ok = await Swal.fire({
      title: `¿Pasar la venta #${v.venta_id} a ${actual.chapa}?`,
      text: `${v.cliente ?? "Sin cliente"} · hoy está en ${v.vehiculo_chapa}`,
      icon: "question",
      showCancelButton: true,
      confirmButtonText: `Pasar a ${actual.chapa}`,
      cancelButtonText: "Cancelar",
    });
    if (!ok.isConfirmed) return;
    try {
      const res = await updateEnvioVehiculo(v.venta_id, actual.id);
      marcar([v.venta_id], true);
      Swal.fire({ icon: "success", title: `Pasada a ${res.chapa}`, timer: 1500, showConfirmButton: false });
    } catch (e) {
      Swal.fire("No se pudo pasar", msg(e, "Error al cambiar el vehículo"), "error");
    } finally {
      cargar(true);
    }
  };

  const confirmar = async () => {
    if (!actual || !marcadas.length) return;
    const ok = await Swal.fire({
      title: `¿Confirmar la ${textoSalida(proximaSalida)} de ${actual.chapa}?`,
      html:
        `Salen <b>${clientesMarcados}</b> cliente(s): <b>${marcadas.length}</b> venta(s) y ` +
        `<b>${formatMiles(cajasMarcadas)}</b> caja(s) retornable(s).<br>` +
        `Chofer: <b>${chofer ? nombreChofer(chofer) : "sin asignar"}</b>` +
        (enRutaDelVehiculo.length
          ? `<br><br><span style="color:#b45309">Ojo: ${actual.chapa} todavía tiene en ruta el reparto ${textoEnRuta}, sin recibir.</span>`
          : ""),
      icon: "question",
      showCancelButton: true,
      confirmButtonText: "Confirmar salida",
      cancelButtonText: "Cancelar",
    });
    if (!ok.isConfirmed) return;
    setSaving(true);
    try {
      const id = await salidaDirecta({
        vehiculo_id: actual.id,
        chofer_id: choferId || null,
        venta_ids: marcadas.map((v) => v.venta_id),
      });
      setSel(new Set());
      setBusqueda("");
      // La hoja de carga queda lista para el chofer.
      const det = await getReparto(id).catch(() => null);
      const r = await Swal.fire({
        icon: "success",
        title: det?.nro_salida != null ? `${textoSalida(det.nro_salida)} de ${det.vehiculo_chapa} confirmada` : "Salida confirmada",
        text:
          `Reparto #${id}. Al volver, aparece en "Llegan (recepción)". ` +
          `Si se equivocó, puede deshacerla desde ahí en los próximos ${VENTANA_DESHACER_MIN} minutos.`,
        showConfirmButton: Boolean(det),
        confirmButtonText: "Imprimir hoja de carga",
        showCancelButton: true,
        cancelButtonText: "Listo",
      });
      if (r.isConfirmed && det) imprimirHojaDeCarga(det);
    } catch (e) {
      // Recarga ya (sin esperar el refresco): lo que salió en otra tablet o
      // cambió de vehículo se desmarca solo.
      await cargar(true);
      Swal.fire(
        "No se pudo confirmar",
        `${msg(e, "Error al confirmar la salida").replace(/\s*Actualice la lista\.?\s*$/, "")} ` +
          "La lista ya se actualizó: revise lo marcado.",
        "error",
      );
    } finally {
      setSaving(false);
    }
  };

  const filtroCls =
    "h-12 w-full text-base bg-surface border border-border rounded-xl px-3 text-text focus:outline-none focus:ring-2 focus:ring-brand-600/30";

  const filaVenta = (v: VentaDisponible, conCliente: boolean) => {
    const marcada = sel.has(v.venta_id);
    const atrasada = String(v.venta_fecha).slice(0, 10) < limiteAtraso;
    return (
      <div key={v.venta_id} className="flex items-stretch gap-2">
        <button
          type="button"
          onClick={() => toggle(v.venta_id)}
          aria-pressed={marcada}
          className={`flex-1 min-w-0 text-left rounded-xl border-2 bg-surface p-3 flex items-center gap-4 cursor-pointer ${
            marcada ? "border-brand-600 bg-brand-50" : atrasada ? "border-warning-500" : "border-border"
          }`}
        >
          <span className={casillaCls(marcada ? "si" : "no")} aria-hidden>
            {marcada ? "✓" : ""}
          </span>
          <span className="flex-1 min-w-0">
            {conCliente && (
              <span className="block text-lg font-semibold text-text truncate">{v.cliente ?? "Sin cliente"}</span>
            )}
            <span className={`block text-base ${conCliente ? "text-text-muted" : "text-text"}`}>
              Venta #{v.venta_id} · {formatFecha(v.venta_fecha)} · Gs. {formatMiles(v.venta_total)}
              {atrasada && (
                <span className="ml-2 rounded-md bg-warning-50 px-2 py-0.5 text-sm font-semibold text-warning-700">
                  Atrasada
                </span>
              )}
            </span>
          </span>
          <span className="text-right shrink-0">
            <span className="block text-2xl font-bold text-text">{formatMiles(v.cajas)}</span>
            <span className="block text-sm text-text-muted">caja(s)</span>
          </span>
        </button>
        {puedeEditar && (
          <button
            type="button"
            onClick={() => mover(v)}
            aria-label={`Pasar la venta ${v.venta_id} a otro vehículo`}
            title="Pasar a otro vehículo"
            className="w-14 shrink-0 rounded-xl border border-border bg-surface flex flex-col items-center justify-center text-text-muted active:bg-surface-sunken cursor-pointer"
          >
            <ArrowsRightLeftIcon className="h-6 w-6" />
            <span className="text-xs">Mover</span>
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4 pb-28">
      {loading ? (
        <LoadingState fullPage={false} />
      ) : error ? (
        <ErrorState message={error} onRetry={() => cargar()} />
      ) : !actual ? (
        <EmptyState
          title="No hay ventas de envío pendientes"
          description="La lista se actualiza sola cada 30 segundos."
        />
      ) : (
        <>
          <div role="tablist" className="flex gap-2 overflow-x-auto pb-1">
            {vehiculos.map((v) => {
              const esActual = v.id === actual.id;
              return (
                <button
                  key={v.id}
                  role="tab"
                  aria-selected={esActual}
                  onClick={() => {
                    setTab(v.id);
                    setBusqueda("");
                  }}
                  className={`shrink-0 flex items-center gap-2 rounded-xl border-2 px-4 py-3 text-lg font-bold cursor-pointer ${
                    esActual
                      ? "border-brand-600 bg-brand-50 text-brand-700"
                      : "border-border bg-surface text-text-muted"
                  }`}
                >
                  <TruckIcon className="h-6 w-6" />
                  {v.chapa}
                  <span
                    className={`rounded-full px-2 py-0.5 text-sm ${
                      esActual ? "bg-brand-600 text-white" : "bg-surface-sunken text-text-muted"
                    }`}
                  >
                    {v.n}
                  </span>
                  {v.atrasadas > 0 && (
                    <span
                      className="rounded-full bg-warning-50 px-2 py-0.5 text-sm text-warning-700"
                      title="Ventas atrasadas"
                    >
                      {v.atrasadas} atras.
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div>
            <label className="block">
              <span className="block text-sm text-text-muted mb-1">Chofer</span>
              <select
                value={choferId}
                onChange={(e) => setChoferDe((p) => ({ ...p, [actual.id]: e.target.value }))}
                className={filtroCls}
              >
                <option value="">Sin asignar</option>
                {choferes.map((c) => (
                  <option key={c.usuario_id} value={c.usuario_id}>
                    {nombreChofer(c)}
                  </option>
                ))}
              </select>
            </label>
            {sinChoferEnFlota && (
              <p className="mt-1 text-sm text-warning-700">
                Este vehículo no tiene un chofer activo asignado en Flota: elíjalo de la lista.
              </p>
            )}
          </div>

          {enRutaDelVehiculo.length > 0 && (
            <div role="alert" className="rounded-xl border border-warning-600 bg-warning-50 p-3 text-base text-warning-700">
              {actual!.chapa} todavía tiene en ruta el reparto {textoEnRuta}, sin recibir. Si es un segundo viaje,
              reciba el primero cuando vuelva; si fue una salida equivocada, deshágala desde «Llegan (recepción)».
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-56">
              <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-text-muted" />
              <input
                value={busqueda}
                onChange={(e) => setBusqueda(e.target.value)}
                placeholder="Buscar cliente o N° de venta"
                aria-label="Buscar cliente o número de venta"
                className={`${filtroCls} pl-10`}
              />
            </div>
            <button
              type="button"
              onClick={() => marcar(visibles.map((v) => v.venta_id), !todas)}
              disabled={!visibles.length}
              className="h-12 px-4 rounded-xl border border-border bg-surface text-base font-semibold text-text cursor-pointer disabled:opacity-50"
            >
              {todas ? "Desmarcar todas" : busqueda.trim() ? "Marcar las encontradas" : "Marcar todas"}
            </button>
          </div>

          {marcadas.length > 0 && (
            <section className="rounded-xl border border-border bg-surface p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-semibold text-text">Para cargar</h2>
                {resumen && resumen.productos.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setVerProductos((x) => !x)}
                    className="text-base font-semibold text-brand-700 cursor-pointer"
                  >
                    {verProductos ? "Ocultar productos" : `Ver productos (${resumen.productos.length})`}
                  </button>
                )}
              </div>
              {!resumen ? (
                <p className="mt-2 text-text-muted">Calculando…</p>
              ) : (
                <>
                  <h3 className="mt-3 text-base font-semibold text-text">Cajas retornables</h3>
                  {resumen.cajas.length ? (
                    <div className="mt-2 grid grid-cols-2 md:grid-cols-4 gap-2">
                      {resumen.cajas.map((c) => (
                        <div key={c.tipo_caja} className="rounded-lg bg-surface-sunken p-2">
                          <div className="text-sm text-text-muted">{labelTipoCaja(c.tipo_caja)}</div>
                          <div className="text-2xl font-bold text-text">{formatMiles(c.cajas)}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-2 text-text-muted">Sin cajas retornables.</p>
                  )}
                  {verProductos && resumen.productos.length > 0 && (
                    <h3 className="mt-4 text-base font-semibold text-text">
                      Productos ({formatMiles(resumen.productos.length)})
                    </h3>
                  )}
                  {verProductos && (
                    <div className="mt-1 divide-y divide-border border-t border-border">
                      {resumen.productos.map((p) => (
                        <div key={p.producto_id} className="flex items-center justify-between gap-3 py-2 text-base">
                          <span className="text-text">{p.producto_nombre}</span>
                          <span className="font-semibold text-text whitespace-nowrap">
                            {p.cajas ? `${formatMiles(p.cajas)} caja(s)` : ""}
                            {p.cajas && p.unidades ? " + " : ""}
                            {p.unidades ? `${formatMiles(p.unidades)} unid.` : ""}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          <p className="text-base text-text-muted">
            Marque las ventas que salen en este viaje. Las que no marque quedan pendientes para el próximo.
          </p>
          {!grupos.length ? (
            <p className="text-text-muted">
              {enOtros.length && actual ? `Sin resultados en ${actual.chapa}.` : "Sin resultados."}
            </p>
          ) : (
            <div className="space-y-3">
              {grupos.map((g) => {
                if (g.ventas.length === 1) return filaVenta(g.ventas[0], true);
                const n = g.ventas.filter((v) => sel.has(v.venta_id)).length;
                const estado = n === 0 ? "no" : n === g.ventas.length ? "si" : "algunas";
                const ids = g.ventas.map((v) => v.venta_id);
                return (
                  <div key={g.clave} className="rounded-xl border border-border bg-surface-sunken p-2 space-y-2">
                    <button
                      type="button"
                      onClick={() => marcar(ids, estado !== "si")}
                      aria-pressed={estado === "si"}
                      className="w-full text-left flex items-center gap-4 px-1 py-1 cursor-pointer"
                    >
                      <span className={casillaCls(estado)} aria-hidden>
                        {estado === "si" ? "✓" : estado === "algunas" ? "–" : ""}
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="block text-lg font-semibold text-text truncate">{g.cliente}</span>
                        <span className="block text-sm text-text-muted">
                          {g.ventas.length} ventas del {formatFecha(g.fecha)} ·{" "}
                          {formatMiles(g.ventas.reduce((a, v) => a + v.cajas, 0))} caja(s) · toque para marcarlas todas
                        </span>
                      </span>
                    </button>
                    {g.ventas.map((v) => filaVenta(v, false))}
                  </div>
                );
              })}
            </div>
          )}

          {enOtros.length > 0 && actual && (
            <section className="mt-6">
              <h3 className="text-lg font-semibold text-text mb-2">En otros vehículos</h3>
              <div className="space-y-2">
                {enOtros.map((v) => (
                  <div
                    key={v.venta_id}
                    className="rounded-xl border-2 border-dashed border-border bg-surface p-3 flex flex-wrap items-center gap-3"
                  >
                    <div className="flex-1 min-w-40">
                      <div className="text-lg font-semibold text-text">{v.cliente ?? "Sin cliente"}</div>
                      <div className="text-sm text-text-muted">
                        Venta #{v.venta_id} · {formatFecha(v.venta_fecha)} · Gs. {formatMiles(v.venta_total)} ·{" "}
                        {formatMiles(v.cajas)} caja(s)
                      </div>
                      <div className="text-base font-medium text-warning-700">Está en {v.vehiculo_chapa}</div>
                    </div>
                    {puedeEditar && (
                      <button
                        type="button"
                        onClick={() => traer(v)}
                        className="h-14 px-4 rounded-xl border-2 border-brand-600 bg-surface text-base font-semibold text-brand-700 inline-flex items-center gap-2 cursor-pointer active:bg-surface-sunken"
                      >
                        <ArrowsRightLeftIcon className="h-6 w-6" /> Pasar a {actual.chapa}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="fixed inset-x-0 bottom-0 z-10 border-t border-border bg-surface/95 p-3 backdrop-blur">
            <div className="max-w-5xl mx-auto">
              <Button
                size="lg"
                variant="success"
                fullWidth
                loading={saving}
                disabled={!puedeEditar || !marcadas.length}
                onClick={confirmar}
                className="py-4! text-lg!"
              >
                {!puedeEditar
                  ? "No tiene permiso para confirmar"
                  : !marcadas.length
                    ? "Marque las ventas que salen"
                    : `Confirmar ${textoSalida(proximaSalida)} de ${actual.chapa}: ${clientesMarcados} cliente(s) · ${marcadas.length} venta(s), ${formatMiles(cajasMarcadas)} caja(s)`}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ── Detalle: salida ────────────────────────────────────────────────────────
function DetalleSalida({ det, onHecho }: { det: RepartoDetalle; onHecho: () => void }) {
  const [saving, setSaving] = useState(false);
  const total = det.cajas.reduce((a, c) => a + c.cajas_salida, 0);

  const confirmar = async () => {
    const ok = await Swal.fire({
      title: `¿Confirmar la salida de ${det.vehiculo_chapa}?`,
      html: `Salen <b>${formatMiles(total)}</b> caja(s) retornable(s) y ${det.ventas.length} venta(s).`,
      icon: "question",
      showCancelButton: true,
      confirmButtonText: "Confirmar salida",
      cancelButtonText: "Cancelar",
    });
    if (!ok.isConfirmed) return;
    setSaving(true);
    try {
      await confirmarSalida(det.id);
      await Swal.fire({ icon: "success", title: "Salida confirmada", timer: 1500, showConfirmButton: false });
      onHecho();
    } catch (e) {
      Swal.fire("No se pudo confirmar", msg(e, "Error al confirmar la salida"), "error");
      onHecho();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <section>
        <h2 className="text-lg font-semibold text-text mb-3">Cajas que tiene que llevar</h2>
        {!det.cajas.length ? (
          <p className="text-text-muted">Este reparto no lleva cajas retornables.</p>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {det.cajas.map((c) => (
              <div key={c.tipo_caja} className="rounded-xl border border-border bg-surface p-4">
                <div className="text-base text-text-muted">{labelTipoCaja(c.tipo_caja)}</div>
                <div className="text-4xl font-bold text-text">{formatMiles(c.cajas_salida)}</div>
              </div>
            ))}
          </div>
        )}
      </section>
      <section>
        <h2 className="text-lg font-semibold text-text mb-3">Productos</h2>
        <div className="rounded-xl border border-border bg-surface divide-y divide-border">
          {det.productos.map((p) => (
            <div key={p.producto_id} className="flex items-center justify-between gap-3 p-3 text-base">
              <span className="text-text">{p.producto_nombre}</span>
              <span className="font-semibold text-text whitespace-nowrap">
                {p.cajas ? `${formatMiles(p.cajas)} caja(s)` : ""}
                {p.cajas && p.unidades ? " + " : ""}
                {p.unidades ? `${formatMiles(p.unidades)} unid.` : ""}
              </span>
            </div>
          ))}
        </div>
      </section>
      <Button size="lg" variant="success" fullWidth loading={saving} onClick={confirmar} className="py-4! text-lg!">
        Confirmar salida
      </Button>
    </div>
  );
}

// ── Detalle: recepción ─────────────────────────────────────────────────────
const LABEL_METODO: Record<MetodoPagoEnvio, string> = Object.fromEntries(
  METODOS_PAGO_ENVIO.map((m) => [m.key, m.label]),
) as Record<MetodoPagoEnvio, string>;

// "Efectivo 100.000 · Transferencia 150.000" (solo las formas con monto).
const textoCobro = (c?: MontosPagoEnvio) => {
  const partes = METODOS_PAGO_ENVIO.filter((m) => (c?.[m.key] ?? 0) > 0).map(
    (m) => `${m.label} ${formatMiles(c![m.key])}`,
  );
  return partes.length ? partes.join(" · ") : "Sin cobro registrado";
};

// ── Cobrado en el día, por vehículo ───────────────────────────────────────
// Efectivo y transferencia (POS y voucher only when there are any) of every
// vehicle over its trips of the day, and the day's total. A trip still on the
// road counts what it should bring back.
function RendicionDelDia({ rend }: { rend: RendicionDia }) {
  if (!rend.vehiculos.length) return null;
  const metodos = METODOS_PAGO_ENVIO.filter(
    (m) => m.key === "efectivo" || m.key === "transferencia" || rend.montos[m.key] > 0,
  );
  const enRuta = rend.vehiculos.reduce(
    (a, v) => a + v.salidas.filter((s) => s.estado === "EN_RUTA").length,
    0,
  );
  const celda = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
  return (
    <section className="mt-8">
      <h2 className="text-xl font-semibold text-text">
        {String(rend.fecha).slice(0, 10) === hoyISO() ? "Cobrado hoy" : "Cobrado el día"} ({formatFecha(rend.fecha)})
      </h2>
      <p className="text-sm text-text-muted mb-3">
        Lo cobrado por cada vehículo en todas sus salidas del día.
        {enRuta > 0 && ` Incluye ${enRuta} salida(s) todavía en ruta (lo que tienen que traer).`}
      </p>
      <div className="overflow-x-auto rounded-xl border border-border bg-surface">
        <table className="w-full text-base">
          <thead className="bg-surface-sunken text-text-muted text-sm">
            <tr>
              <th className="px-3 py-2 text-left">Vehículo</th>
              {metodos.map((m) => (
                <th key={m.key} className="px-3 py-2 text-right">
                  {m.label}
                </th>
              ))}
              <th className="px-3 py-2 text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {rend.vehiculos.map((v) => (
              <tr key={v.vehiculo_id} className="border-t border-border align-top">
                <td className="px-3 py-2">
                  <div className="font-semibold text-text">{v.vehiculo_chapa}</div>
                  <div className="text-sm text-text-muted">
                    {v.salidas
                      .map(
                        (s) =>
                          `${s.nro_salida != null ? textoSalida(s.nro_salida) : `#${s.id}`}` +
                          (s.estado === "EN_RUTA" ? " (en ruta)" : ""),
                      )
                      .join(" · ")}
                  </div>
                </td>
                {metodos.map((m) => (
                  <td key={m.key} className={celda}>
                    {formatMiles(v.montos[m.key])}
                  </td>
                ))}
                <td className={`${celda} font-semibold`}>{formatMiles(v.total)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-border bg-surface-sunken font-bold text-text">
              <td className="px-3 py-3">Total del día</td>
              {metodos.map((m) => (
                <td key={m.key} className={`${celda} py-3`}>
                  {formatMiles(rend.montos[m.key])}
                </td>
              ))}
              <td className={`${celda} py-3 text-lg`}>Gs. {formatMiles(rend.total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

// ── Agregar ventas a un reparto en ruta ────────────────────────────────────
// Pending sales of the reparto's vehicle (a customer or ticket added at the
// last minute). They go out in this trip and their crates add to the expected.
function AgregarEnRutaModal({
  det,
  onClose,
  onAgregadas,
}: {
  det: RepartoDetalle;
  onClose: () => void;
  onAgregadas: () => void;
}) {
  const limiteAtraso = sumarDias(hoyISO(), -DIAS_ATRASO);
  const [ventas, setVentas] = useState<VentaDisponible[]>([]);
  const [loading, setLoading] = useState(true);
  const [busqueda, setBusqueda] = useState("");
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let vigente = true;
    getVentasDisponibles({})
      .then((d) => vigente && setVentas(d.filter((v) => v.vehiculo_id === det.vehiculo_id)))
      .catch((e) => {
        if (!vigente) return;
        Swal.fire("Error", msg(e, "No se pudieron cargar las ventas"), "error");
        onClose();
      })
      .finally(() => vigente && setLoading(false));
    return () => {
      vigente = false;
    };
  }, [det.vehiculo_id, onClose]);

  const q = busqueda.trim().toLowerCase();
  const visibles = q
    ? ventas.filter((v) => String(v.venta_id).includes(q) || (v.cliente ?? "").toLowerCase().includes(q))
    : ventas;
  const grupos = agruparVentas(visibles);
  const marcadas = ventas.filter((v) => sel.has(v.venta_id));
  const cajas = marcadas.reduce((a, v) => a + v.cajas, 0);
  const marcar = (ids: number[], valor: boolean) =>
    setSel((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (valor) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const agregar = async () => {
    if (!marcadas.length) return;
    setSaving(true);
    try {
      await agregarVentasEnRuta(det.id, marcadas.map((v) => v.venta_id));
      Swal.fire({
        icon: "success",
        title: `${marcadas.length} venta(s) agregada(s)`,
        timer: 1500,
        showConfirmButton: false,
      });
      onAgregadas();
    } catch (e) {
      Swal.fire("No se pudieron agregar", msg(e, "Error al agregar las ventas"), "error");
      setSaving(false);
    }
  };

  const fila = (v: VentaDisponible, conCliente: boolean) => {
    const marcada = sel.has(v.venta_id);
    const atrasada = String(v.venta_fecha).slice(0, 10) < limiteAtraso;
    return (
      <button
        key={v.venta_id}
        type="button"
        onClick={() => marcar([v.venta_id], !marcada)}
        aria-pressed={marcada}
        className={`w-full text-left rounded-xl border-2 bg-surface p-3 flex items-center gap-4 cursor-pointer ${
          marcada ? "border-brand-600 bg-brand-50" : atrasada ? "border-warning-500" : "border-border"
        }`}
      >
        <span className={casillaCls(marcada ? "si" : "no")} aria-hidden>
          {marcada ? "✓" : ""}
        </span>
        <span className="flex-1 min-w-0">
          {conCliente && (
            <span className="block text-lg font-semibold text-text truncate">{v.cliente ?? "Sin cliente"}</span>
          )}
          <span className={`block text-base ${conCliente ? "text-text-muted" : "text-text"}`}>
            Venta #{v.venta_id} · {formatFecha(v.venta_fecha)} · Gs. {formatMiles(v.venta_total)}
            {atrasada && (
              <span className="ml-2 rounded-md bg-warning-50 px-2 py-0.5 text-sm font-semibold text-warning-700">
                Atrasada
              </span>
            )}
          </span>
        </span>
        <span className="text-right shrink-0">
          <span className="block text-2xl font-bold text-text">{formatMiles(v.cajas)}</span>
          <span className="block text-sm text-text-muted">caja(s)</span>
        </span>
      </button>
    );
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="2xl"
      title={`Agregar ventas a ${det.vehiculo_chapa}${det.nro_salida != null ? ` · ${textoSalida(det.nro_salida)}` : ""}`}
      description={`Reparto #${det.id}, ya en ruta. Las ventas pendientes de ${det.vehiculo_chapa} que marque salen en este viaje y sus cajas se suman a las que tiene que recibir.`}
      footer={
        <>
          <span className="mr-auto text-base text-text-muted">
            {contarClientes(marcadas)} cliente(s) · {marcadas.length} venta(s) · {formatMiles(cajas)} caja(s)
          </span>
          <Button variant="secondary" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={agregar} loading={saving} disabled={!marcadas.length}>
            Agregar al reparto
          </Button>
        </>
      }
    >
      {loading ? (
        <LoadingState fullPage={false} />
      ) : !ventas.length ? (
        <EmptyState
          title={`${det.vehiculo_chapa} no tiene ventas pendientes`}
          description="Cargue la venta de envío con este vehículo y vuelva a intentarlo."
        />
      ) : (
        <div className="space-y-3">
          <div className="relative">
            <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-text-muted" />
            <input
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="Buscar cliente o N° de venta"
              className="h-12 w-full text-base bg-surface border border-border rounded-xl pl-10 pr-3 text-text focus:outline-none focus:ring-2 focus:ring-brand-600/30"
            />
          </div>
          {!grupos.length ? (
            <p className="text-text-muted">Sin resultados.</p>
          ) : (
            <div className="max-h-[55vh] overflow-auto space-y-3 pr-1">
              {grupos.map((g) => {
                if (g.ventas.length === 1) return fila(g.ventas[0], true);
                const n = g.ventas.filter((v) => sel.has(v.venta_id)).length;
                const estado = n === 0 ? "no" : n === g.ventas.length ? "si" : "algunas";
                return (
                  <div key={g.clave} className="rounded-xl border border-border bg-surface-sunken p-2 space-y-2">
                    <button
                      type="button"
                      onClick={() => marcar(g.ventas.map((v) => v.venta_id), estado !== "si")}
                      aria-pressed={estado === "si"}
                      className="w-full text-left flex items-center gap-4 px-1 py-1 cursor-pointer"
                    >
                      <span className={casillaCls(estado)} aria-hidden>
                        {estado === "si" ? "✓" : estado === "algunas" ? "–" : ""}
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="block text-lg font-semibold text-text truncate">{g.cliente}</span>
                        <span className="block text-sm text-text-muted">
                          {g.ventas.length} ventas del {formatFecha(g.fecha)} · toque para marcarlas todas
                        </span>
                      </span>
                    </button>
                    {g.ventas.map((v) => fila(v, false))}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function DetalleRecepcion({
  det,
  onHecho,
  onRecargar,
}: {
  det: RepartoDetalle;
  onHecho: () => void;
  onRecargar: () => void;
}) {
  const puedeCorregirCobro = usePermiso("CORREGIRCOBROENVIO", "editar");
  const [cobroVentaId, setCobroVentaId] = useState<number | null>(null);
  const [devolucionVentaId, setDevolucionVentaId] = useState<number | null>(null);
  const cerrarDevolucion = useCallback(() => setDevolucionVentaId(null), []);
  // Arranca vacío: el ruteador tiene que contar, no aceptar lo esperado.
  const [recibidas, setRecibidas] = useState<Record<string, number | "">>(() =>
    Object.fromEntries(det.cajas.map((c) => [c.tipo_caja, ""])),
  );
  // A sale added en ruta can bring a new crate type: it starts empty too,
  // keeping what was already counted.
  useEffect(() => {
    setRecibidas((prev) => {
      const faltan = det.cajas.filter((c) => !(c.tipo_caja in prev));
      return faltan.length
        ? { ...prev, ...Object.fromEntries(faltan.map((c) => [c.tipo_caja, ""])) }
        : prev;
    });
  }, [det.cajas]);
  const [observacion, setObservacion] = useState("");
  // Ventas que volvieron sin entregar: quedan pendientes para otro reparto.
  const [noEntregadas, setNoEntregadas] = useState<Set<number>>(() => new Set());
  const [saving, setSaving] = useState(false);

  const set = (tipo: string, v: number | "") =>
    setRecibidas((prev) => ({ ...prev, [tipo]: v === "" ? "" : Math.max(0, v) }));

  const toggleEntrega = (ventaId: number) =>
    setNoEntregadas((prev) => {
      const next = new Set(prev);
      if (next.has(ventaId)) next.delete(ventaId);
      else next.add(ventaId);
      return next;
    });

  const faltanCargar = det.cajas.some((c) => recibidas[c.tipo_caja] === "");
  const hayDiferencia = det.cajas.some(
    (c) => recibidas[c.tipo_caja] !== "" && recibidas[c.tipo_caja] !== c.cajas_salida,
  );
  const obsObligatoria = hayDiferencia || noEntregadas.size > 0;
  const obsFaltante = obsObligatoria && !observacion.trim();
  // Lo cobrado de las ventas entregadas: el efectivo lo trae el chofer.
  const rendicion = det.ventas
    .filter((v) => !v.no_entregada && !noEntregadas.has(v.venta_id))
    .reduce<MontosPagoEnvio>(
      (a, v) => {
        for (const m of METODOS_PAGO_ENVIO) a[m.key] += v.cobro?.[m.key] ?? 0;
        return a;
      },
      { efectivo: 0, pos: 0, voucher: 0, transferencia: 0 },
    );

  const motivoObs = [
    hayDiferencia && "hay diferencias",
    noEntregadas.size > 0 && "hay ventas no entregadas",
  ]
    .filter(Boolean)
    .join(" y ");

  const confirmar = async () => {
    if (faltanCargar || obsFaltante) return;
    const avisos = [
      hayDiferencia ? "Las cajas tienen diferencias." : "Las cajas coinciden.",
      noEntregadas.size > 0 &&
        `${noEntregadas.size} venta(s) no entregada(s) vuelven a pendientes para otro reparto.`,
    ].filter(Boolean);
    const ok = await Swal.fire({
      title: `¿Confirmar la recepción de ${det.vehiculo_chapa}?`,
      text: avisos.join(" "),
      icon: obsObligatoria ? "warning" : "question",
      showCancelButton: true,
      confirmButtonText: "Confirmar",
      cancelButtonText: "Cancelar",
    });
    if (!ok.isConfirmed) return;
    setSaving(true);
    try {
      await confirmarRecepcion(
        det.id,
        det.cajas.map((c) => ({ tipo_caja: c.tipo_caja, cajas_recibidas: Number(recibidas[c.tipo_caja]) })),
        observacion,
        [...noEntregadas],
      );
      await Swal.fire({ icon: "success", title: "Recepción registrada", timer: 1500, showConfirmButton: false });
      onHecho();
    } catch (e) {
      Swal.fire("No se pudo registrar", msg(e, "Error al registrar la recepción"), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <section>
        <h2 className="text-lg font-semibold text-text mb-3">Cajas que tiene que recibir</h2>
        {!det.cajas.length ? (
          <p className="text-text-muted">Este reparto no llevó cajas retornables.</p>
        ) : (
          <div className="space-y-3">
            {det.cajas.map((c) => {
              const v = recibidas[c.tipo_caja];
              const dif = v === "" ? null : v - c.cajas_salida;
              return (
                <div
                  key={c.tipo_caja}
                  className={`rounded-xl border-2 bg-surface p-4 flex flex-wrap items-center gap-4 ${
                    dif == null ? "border-border" : dif === 0 ? "border-success-600" : "border-danger-600"
                  }`}
                >
                  <div className="flex-1 min-w-40">
                    <div className="text-lg font-semibold text-text">{labelTipoCaja(c.tipo_caja)}</div>
                    <div className="text-base text-text-muted">
                      Tiene que recibir: <span className="text-2xl font-bold text-text">{formatMiles(c.cajas_salida)}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => set(c.tipo_caja, v === "" ? 0 : v - 1)}
                      aria-label={`Restar ${labelTipoCaja(c.tipo_caja)}`}
                      className="h-14 w-14 rounded-xl border border-border bg-surface-sunken flex items-center justify-center active:bg-border cursor-pointer"
                    >
                      <MinusIcon className="h-7 w-7" />
                    </button>
                    <input
                      inputMode="numeric"
                      value={v === "" ? "" : formatMiles(v)}
                      onChange={(e) => {
                        const d = e.target.value.replace(/\D/g, "");
                        set(c.tipo_caja, d === "" ? "" : Number(d));
                      }}
                      placeholder="—"
                      aria-label={`Recibidas ${labelTipoCaja(c.tipo_caja)}`}
                      className="h-14 w-24 text-center text-3xl font-bold bg-surface border border-border rounded-xl text-text focus:outline-none focus:ring-2 focus:ring-brand-600/30"
                    />
                    <button
                      type="button"
                      onClick={() => set(c.tipo_caja, v === "" ? 1 : v + 1)}
                      aria-label={`Sumar ${labelTipoCaja(c.tipo_caja)}`}
                      className="h-14 w-14 rounded-xl border border-border bg-surface-sunken flex items-center justify-center active:bg-border cursor-pointer"
                    >
                      <PlusIcon className="h-7 w-7" />
                    </button>
                  </div>
                  <div className="w-full sm:w-32 text-right text-lg font-semibold">
                    {dif == null ? (
                      <span className="text-text-muted">Sin contar</span>
                    ) : dif === 0 ? (
                      <span className="text-success-700">Completo</span>
                    ) : dif < 0 ? (
                      <span className="text-danger-700">Faltan {formatMiles(-dif)}</span>
                    ) : (
                      <span className="text-danger-700">Sobran {formatMiles(dif)}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
      <section>
        <h2 className="text-lg font-semibold text-text mb-1">Ventas</h2>
        <p className="text-base text-text-muted mb-3">
          Marque las que volvieron sin entregar: quedan pendientes para otro reparto.
        </p>
        <div className="space-y-2">
          {det.ventas.map((v) => {
            const noEntregada = noEntregadas.has(v.venta_id);
            return (
              <div
                key={v.venta_id}
                className={`rounded-xl border-2 bg-surface p-3 flex flex-wrap items-center gap-3 ${
                  noEntregada ? "border-danger-600" : "border-border"
                }`}
              >
                <div className="flex-1 min-w-40">
                  <div className="text-lg font-semibold text-text">{v.cliente ?? "Sin cliente"}</div>
                  <div className="text-base text-text-muted">
                    Venta #{v.venta_id} · Gs. {formatMiles(v.venta_total)}
                  </div>
                  <div className={`text-base ${noEntregada ? "text-text-muted line-through" : "text-text"}`}>
                    {textoCobro(v.cobro)}
                  </div>
                  {(v.devoluciones ?? 0) > 0 && (
                    <div className="text-base font-medium text-warning-700">
                      Devolvió productos: Gs. {formatMiles(v.devuelto ?? 0)}
                    </div>
                  )}
                </div>
                {!noEntregada && (
                  <button
                    type="button"
                    onClick={() => setDevolucionVentaId(v.venta_id)}
                    className="h-14 px-4 rounded-xl border border-border bg-surface text-base font-semibold text-text inline-flex items-center gap-2 cursor-pointer"
                  >
                    <ArrowUturnLeftIcon className="h-6 w-6" /> Devolución
                  </button>
                )}
                {puedeCorregirCobro && !noEntregada && (
                  <button
                    type="button"
                    onClick={() => setCobroVentaId(v.venta_id)}
                    className="h-14 px-4 rounded-xl border border-border bg-surface text-base font-semibold text-text inline-flex items-center gap-2 cursor-pointer"
                  >
                    <BanknotesIcon className="h-6 w-6" /> Forma de pago
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => toggleEntrega(v.venta_id)}
                  aria-pressed={noEntregada}
                  // A sale with a return was delivered: it can't go back as not delivered.
                  disabled={(v.devoluciones ?? 0) > 0}
                  title={(v.devoluciones ?? 0) > 0 ? "Tiene una devolución registrada: se entregó" : undefined}
                  className={`h-14 px-5 rounded-xl text-lg font-semibold border-2 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${
                    noEntregada
                      ? "bg-danger-50 text-danger-700 border-danger-600"
                      : "bg-success-50 text-success-700 border-success-600"
                  }`}
                >
                  {noEntregada ? "No entregada" : "Entregada"}
                </button>
              </div>
            );
          })}
        </div>
      </section>
      <section className="rounded-xl border-2 border-brand-600 bg-surface p-4">
        <h2 className="text-lg font-semibold text-text">Rendición del chofer</h2>
        <div className="mt-1 text-base text-text-muted">Efectivo que tiene que entregar (ventas entregadas)</div>
        <div className="text-4xl font-bold text-text">Gs. {formatMiles(rendicion.efectivo)}</div>
        {(["pos", "voucher", "transferencia"] as MetodoPagoEnvio[]).some((m) => rendicion[m] > 0) && (
          <div className="mt-2 text-base text-text-muted">
            No los trae en mano:{" "}
            {(["pos", "voucher", "transferencia"] as MetodoPagoEnvio[])
              .filter((m) => rendicion[m] > 0)
              .map((m) => `${LABEL_METODO[m]} ${formatMiles(rendicion[m])}`)
              .join(" · ")}
          </div>
        )}
        <p className="mt-2 text-sm text-text-muted">
          Si un cliente pagó distinto de lo cargado (p. ej. transfirió lo que iba a pagar en efectivo),
          {puedeCorregirCobro
            ? " corríjalo con «Forma de pago» en la venta."
            : " avise a un cajero para que corrija la forma de pago."}
        </p>
      </section>
      <section>
        <label className="block text-lg font-semibold text-text mb-2">
          Observación {obsObligatoria && <span className="text-danger-700">(obligatoria: {motivoObs})</span>}
        </label>
        <textarea
          value={observacion}
          onChange={(e) => setObservacion(e.target.value)}
          rows={3}
          className={`w-full text-base bg-surface border rounded-xl p-3 text-text focus:outline-none focus:ring-2 focus:ring-brand-600/30 ${
            obsFaltante ? "border-danger-600" : "border-border"
          }`}
        />
      </section>
      <Button
        size="lg"
        variant="success"
        fullWidth
        loading={saving}
        disabled={faltanCargar || obsFaltante}
        onClick={confirmar}
        className="py-4! text-lg!"
      >
        {faltanCargar ? "Cargue todas las cajas recibidas" : obsFaltante ? "Escriba la observación" : "Confirmar recepción"}
      </Button>
      {devolucionVentaId != null && (
        <DevolucionModal
          repartoId={det.id}
          ventaId={devolucionVentaId}
          onClose={cerrarDevolucion}
          onGuardado={() => {
            setDevolucionVentaId(null);
            onRecargar();
          }}
        />
      )}
      {cobroVentaId != null && (
        <CorregirCobroModal
          repartoId={det.id}
          ventaId={cobroVentaId}
          onClose={() => setCobroVentaId(null)}
          onGuardado={() => {
            setCobroVentaId(null);
            onRecargar();
          }}
        />
      )}
    </div>
  );
}

// ── Página ─────────────────────────────────────────────────────────────────
export default function ControlRepartosPage() {
  const puedeLeer = usePermiso("CONTROLREPARTOS", "leer");
  const puedeEditar = usePermiso("CONTROLREPARTOS", "editar");

  const [modo, setModo] = useState<Modo>("recepcion");
  const [repartos, setRepartos] = useState<Reparto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [det, setDet] = useState<RepartoDetalle | null>(null);
  const [cargandoDet, setCargandoDet] = useState(false);
  const [rendicion, setRendicion] = useState<RendicionDia | null>(null);
  // Date filter (client request): by default only today's trips; "" shows every date.
  const [fecha, setFecha] = useState(hoyISO());

  const cargar = useCallback(async (silencioso = false) => {
    if (!silencioso) setLoading(true);
    setError(null);
    try {
      setRepartos(await getRepartos({ estado: modo === "salida" ? "ARMADO" : "EN_RUTA" }));
      // The day's cash-up is extra: if it fails, the list still works.
      if (modo === "recepcion") {
        getRendicionDia(fecha || hoyISO())
          .then(setRendicion)
          .catch(() => setRendicion(null));
      }
    } catch (e) {
      setError(msg(e, "Error al obtener repartos"));
    } finally {
      setLoading(false);
    }
  }, [modo, fecha]);

  const delDia = (r: Reparto) => !fecha || String(r.fecha).slice(0, 10) === fecha;
  const visibles = repartos.filter(delDia);
  // Trips of other dates that are still pending stay reachable through a warning.
  const ocultos = repartos.length - visibles.length;

  useEffect(() => {
    if (!puedeLeer || det) return;
    cargar();
    const t = window.setInterval(() => cargar(true), REFRESCO_MS);
    return () => window.clearInterval(t);
  }, [puedeLeer, det, cargar]);

  const abrir = async (r: Reparto) => {
    setCargandoDet(true);
    try {
      setDet(await getReparto(r.id));
    } catch (e) {
      Swal.fire("Error", msg(e, "No se pudo abrir el reparto"), "error");
    } finally {
      setCargandoDet(false);
    }
  };

  // Salida equivocada: el reparto se anula y sus ventas vuelven a la pestaña del vehículo.
  const deshacer = async (d: RepartoDetalle) => {
    const ok = await Swal.fire({
      title: `¿Deshacer la salida de ${d.vehiculo_chapa}?`,
      html:
        `El reparto #${d.id} se anula y sus <b>${d.ventas.length}</b> venta(s) vuelven a pendientes ` +
        `en la pestaña del vehículo, para marcarlas de nuevo.`,
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: "Deshacer salida",
      cancelButtonText: "Cancelar",
    });
    if (!ok.isConfirmed) return;
    try {
      await deshacerSalida(d.id);
      setDet(null);
      Swal.fire({ icon: "success", title: "Salida deshecha", timer: 1500, showConfirmButton: false });
    } catch (e) {
      Swal.fire("No se pudo deshacer", msg(e, "Error al deshacer la salida"), "error");
    }
  };

  const [agregandoA, setAgregandoA] = useState<RepartoDetalle | null>(null);
  const cerrarAgregar = useCallback(() => setAgregandoA(null), []);

  // Chofer de último momento (o salió sin chofer): se cambia mientras no se reciba.
  const cambiarChoferDe = async (d: RepartoDetalle) => {
    let activos: Chofer[];
    try {
      activos = (await getChoferes()).filter((c) => c.estado !== "I");
    } catch (e) {
      Swal.fire("Error", msg(e, "No se pudieron cargar los choferes"), "error");
      return;
    }
    if (!activos.length) {
      Swal.fire("Sin choferes", "No hay choferes activos en Flota.", "info");
      return;
    }
    const r = await Swal.fire({
      title: `Chofer de ${d.vehiculo_chapa}`,
      text: `Reparto #${d.id}. Ahora: ${d.chofer_nombre ?? "sin chofer asignado"}.`,
      input: "select",
      inputOptions: Object.fromEntries(activos.map((c) => [c.usuario_id.trim(), nombreChofer(c)])),
      inputValue: d.chofer_id?.trim() ?? "",
      inputPlaceholder: "Elija el chofer",
      showCancelButton: true,
      confirmButtonText: "Guardar",
      cancelButtonText: "Cancelar",
      inputValidator: (val) => (val ? undefined : "Elija el chofer"),
    });
    if (!r.isConfirmed) return;
    try {
      await cambiarChofer(d.id, String(r.value));
      setDet(await getReparto(d.id));
      Swal.fire({ icon: "success", title: "Chofer actualizado", timer: 1500, showConfirmButton: false });
    } catch (e) {
      Swal.fire("No se pudo cambiar", msg(e, "Error al cambiar el chofer"), "error");
    }
  };

  if (!puedeLeer) return <PermissionDenied />;

  if (det) {
    const esSalida = det.estado === "ARMADO";
    return (
      <div className="p-4 max-w-4xl mx-auto">
        <button
          onClick={() => setDet(null)}
          className="mb-4 inline-flex items-center gap-2 text-lg text-brand-700 font-medium py-2 cursor-pointer"
        >
          <ArrowLeftIcon className="h-6 w-6" /> Volver
        </button>
        <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-3xl font-bold text-text">
              {det.vehiculo_chapa}
              {det.nro_salida != null && <span className="text-brand-700"> · {textoSalida(det.nro_salida)}</span>}
            </h1>
            <p className="text-lg text-text-muted">
              {det.chofer_nombre ?? "Sin chofer asignado"} · Reparto #{det.id} · {formatFecha(det.fecha)} ·{" "}
              {det.ventas.length} venta(s)
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {puedeEditar && det.estado === "EN_RUTA" && (
              <Button variant="outline" onClick={() => setAgregandoA(det)}>
                Agregar ventas
              </Button>
            )}
            {puedeEditar && (det.estado === "ARMADO" || det.estado === "EN_RUTA") && (
              <Button variant="outline" onClick={() => cambiarChoferDe(det)}>
                Cambiar chofer
              </Button>
            )}
            {puedeEditar && det.estado === "EN_RUTA" && puedeDeshacer(det.salida_en) && (
              <Button variant="danger" onClick={() => deshacer(det)}>
                Deshacer salida
              </Button>
            )}
          </div>
        </div>
        {!puedeEditar ? (
          <p className="text-text-muted">No tiene permiso para confirmar.</p>
        ) : esSalida ? (
          <DetalleSalida det={det} onHecho={() => setDet(null)} />
        ) : det.estado === "EN_RUTA" ? (
          <DetalleRecepcion
            det={det}
            onHecho={() => setDet(null)}
            onRecargar={() => getReparto(det.id).then(setDet).catch(() => undefined)}
          />
        ) : (
          <p className="text-text-muted">Este reparto ya está {det.estado.toLowerCase()}.</p>
        )}
        {agregandoA && (
          <AgregarEnRutaModal
            det={agregandoA}
            onClose={cerrarAgregar}
            onAgregadas={() => {
              setAgregandoA(null);
              getReparto(det.id).then(setDet).catch(() => undefined);
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <div className="flex items-center justify-between gap-3 mb-4">
        <h1 className="text-2xl font-bold text-text">Control de vehículos</h1>
        <button
          onClick={() => cargar()}
          aria-label="Actualizar"
          className="h-12 w-12 rounded-xl border border-border bg-surface flex items-center justify-center cursor-pointer"
        >
          <ArrowPathIcon className="h-6 w-6 text-text-muted" />
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2 mb-5 rounded-xl bg-surface-sunken p-1.5">
        {(
          [
            ["recepcion", "Llegan (recepción)"],
            ["salida", "Salen (carga)"],
          ] as [Modo, string][]
        ).map(([m, label]) => (
          <button
            key={m}
            onClick={() => setModo(m)}
            className={`py-3 rounded-lg text-lg font-semibold cursor-pointer ${
              modo === m ? "bg-surface text-brand-700 shadow-sm" : "text-text-muted"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 mb-5">
        <label htmlFor="filtro-fecha" className="text-base font-medium text-text">
          Fecha
        </label>
        <input
          id="filtro-fecha"
          type="date"
          value={fecha}
          onChange={(e) => setFecha(e.target.value)}
          className="h-12 rounded-xl border border-border bg-surface px-3 text-lg text-text"
        />
        <Button variant={fecha === hoyISO() ? "primary" : "outline"} onClick={() => setFecha(hoyISO())}>
          Hoy
        </Button>
        <Button variant={!fecha ? "primary" : "outline"} onClick={() => setFecha("")}>
          Todas
        </Button>
      </div>
      {!loading && !error && ocultos > 0 && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-600 bg-warning-50 px-4 py-3 text-warning-700">
          <span>
            Hay <b>{ocultos}</b> reparto(s) {modo === "salida" ? "armado(s)" : "en ruta sin recibir"} de otras fechas.
          </span>
          <Button variant="outline" onClick={() => setFecha("")}>
            Ver todos
          </Button>
        </div>
      )}
      {modo === "salida" ? (
        <>
          {/* Repartos que la oficina armó a mano: siguen saliendo como antes. */}
          {!loading && !cargandoDet && !error && visibles.length > 0 && (
            <section className="mb-6">
              <h2 className="text-lg font-semibold text-text mb-3">Armados en oficina</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {visibles.map((r) => (
                  <TarjetaReparto key={r.id} r={r} onClick={() => abrir(r)} />
                ))}
              </div>
            </section>
          )}
          {cargandoDet ? <LoadingState fullPage={false} /> : <SalidaPorVehiculo puedeEditar={puedeEditar} />}
        </>
      ) : loading || cargandoDet ? (
        <LoadingState fullPage={false} />
      ) : error ? (
        <ErrorState message={error} onRetry={() => cargar()} />
      ) : (
        <>
          {!visibles.length ? (
            <EmptyState
              title={fecha ? `No hay vehículos en ruta del ${formatFecha(fecha)}` : "No hay vehículos en ruta"}
              description="La lista se actualiza sola cada 30 segundos."
            />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {visibles.map((r) => (
                <TarjetaReparto key={r.id} r={r} onClick={() => abrir(r)} />
              ))}
            </div>
          )}
          {rendicion && <RendicionDelDia rend={rendicion} />}
        </>
      )}
    </div>
  );
}
