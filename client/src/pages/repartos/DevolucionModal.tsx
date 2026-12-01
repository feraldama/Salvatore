import { useEffect, useMemo, useState } from "react";
import Swal from "sweetalert2";
import { Button, Modal, LoadingState } from "../../components/common/ui";
import {
  getDevolucion,
  registrarDevolucion,
  METODOS_PAGO_ENVIO,
  type DevolucionVenta,
  type LineaDevolucion,
  type MetodoDevolucion,
} from "../../services/reparto.service";
import { formatFechaHora, formatMiles } from "../../utils/utils";

const msg = (e: unknown, fallback: string) =>
  (e as { message?: string })?.message || fallback;

const inputCls =
  "w-full bg-surface border border-border text-text text-sm rounded-md focus:outline-none focus:ring-2 focus:ring-brand-600/30 focus:border-brand-600 p-2";
const labelCls = "block mb-1 text-xs font-medium text-text-muted";

const METODOS: { key: MetodoDevolucion; label: string }[] = [
  ...METODOS_PAGO_ENVIO,
  { key: "cuenta_corriente", label: "Cuenta corriente" },
];
const labelMetodo = (k: MetodoDevolucion) => METODOS.find((m) => m.key === k)?.label ?? k;
const textoUnidad = (u: "C" | "U", n: number) => (u === "U" ? `${n} unid.` : `${n} caja(s)`);
const escaparHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// Same prorating as the API (reparto.model montoDevolucion): cumulative, so
// returning the whole line (at once or in parts) adds up to its exact total.
const montoDe = (l: LineaDevolucion, k: number) =>
  Math.round((l.precio_total * (l.devuelta + k)) / l.cantidad) -
  Math.round((l.precio_total * l.devuelta) / l.cantidad);

// Partial return at delivery: the customer gives back part of a sale. Stock
// goes back to the sale's warehouse and the amount is taken off one payment
// method (what the driver has to bring) and off the sale's total.
export function DevolucionModal({
  repartoId,
  ventaId,
  onClose,
  onGuardado,
}: {
  repartoId: number;
  ventaId: number | null;
  onClose: () => void;
  onGuardado: () => void;
}) {
  const [data, setData] = useState<DevolucionVenta | null>(null);
  const [cantidades, setCantidades] = useState<Record<number, number>>({});
  const [metodo, setMetodo] = useState<MetodoDevolucion | "">("");
  const [observacion, setObservacion] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (ventaId == null) {
      setData(null);
      return;
    }
    let vigente = true;
    setLoading(true);
    setCantidades({});
    setObservacion("");
    getDevolucion(repartoId, ventaId)
      .then((d) => {
        if (!vigente) return;
        setData(d);
        // Cash first (what the driver brings back), else the first method with money.
        const conPlata = METODOS.filter((m) => d.pagos[m.key] > 0).map((m) => m.key);
        setMetodo(conPlata.includes("efectivo") ? "efectivo" : (conPlata[0] ?? ""));
      })
      .catch((e) => {
        if (!vigente) return;
        Swal.fire("Error", msg(e, "No se pudo cargar la venta"), "error");
        onClose();
      })
      .finally(() => vigente && setLoading(false));
    return () => {
      vigente = false;
    };
  }, [repartoId, ventaId, onClose]);

  const items = useMemo(
    () =>
      (data?.lineas ?? [])
        .filter((l) => (cantidades[l.linea] ?? 0) > 0)
        .map((l) => ({ l, cantidad: cantidades[l.linea], monto: montoDe(l, cantidades[l.linea]) })),
    [data, cantidades],
  );
  const total = items.reduce((a, x) => a + x.monto, 0);
  const excedida = (data?.lineas ?? []).find((l) => (cantidades[l.linea] ?? 0) > l.cantidad - l.devuelta);
  const disponibleMetodo = data && metodo ? data.pagos[metodo] : 0;
  const noAlcanza = total > 0 && (!metodo || total > disponibleMetodo);
  const puedeGuardar = !!data && items.length > 0 && !excedida && !noAlcanza && observacion.trim() !== "" && !saving;

  const guardar = async () => {
    if (!data || ventaId == null || !puedeGuardar) return;
    const detalle = items
      .map(
        (x) =>
          `${escaparHtml(x.l.producto_nombre ?? `Producto ${x.l.producto_id}`)}: ${textoUnidad(x.l.unidad, x.cantidad)}`,
      )
      .join("<br>");
    const ok = await Swal.fire({
      title: "¿Registrar la devolución?",
      html:
        `${detalle}<br><br>Vuelve al stock y se descuentan <b>Gs. ${formatMiles(total)}</b>` +
        (total > 0 && metodo ? ` de ${labelMetodo(metodo).toLowerCase()}.` : "."),
      icon: "question",
      showCancelButton: true,
      confirmButtonText: "Registrar",
      cancelButtonText: "Cancelar",
    });
    if (!ok.isConfirmed) return;
    setSaving(true);
    try {
      await registrarDevolucion(repartoId, ventaId, {
        productos: items.map((x) => ({ linea: x.l.linea, cantidad: x.cantidad })),
        metodo: (metodo || "efectivo") as MetodoDevolucion,
        observacion: observacion.trim(),
      });
      Swal.fire({ icon: "success", title: "Devolución registrada", timer: 1500, showConfirmButton: false });
      onGuardado();
    } catch (e) {
      Swal.fire("No se pudo registrar", msg(e, "Error al registrar la devolución"), "error");
    } finally {
      setSaving(false);
    }
  };

  const metodosConPlata = data ? METODOS.filter((m) => data.pagos[m.key] > 0) : [];

  return (
    <Modal
      open={ventaId != null}
      onClose={onClose}
      size="lg"
      title={ventaId != null ? `Devolución — Venta #${ventaId}` : "Devolución"}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={guardar} disabled={!puedeGuardar}>
            {saving ? "Guardando..." : "Registrar devolución"}
          </Button>
        </>
      }
    >
      {loading || !data ? (
        <LoadingState fullPage={false} />
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-text-muted">
            Cargue cuánto devolvió el cliente de cada producto. Vuelve al stock del depósito de la venta y el monto se
            descuenta de lo cobrado. Total actual de la venta: <b className="text-text">Gs. {formatMiles(data.venta_total)}</b>.
          </p>
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead className="bg-surface-sunken text-text-muted text-xs">
                <tr>
                  <th className="px-2 py-2 text-left">Producto</th>
                  <th className="px-2 py-2 text-right">Vendido</th>
                  <th className="px-2 py-2 text-right">Ya devuelto</th>
                  <th className="px-2 py-2 text-right w-28">Devuelve</th>
                  <th className="px-2 py-2 text-right">Monto</th>
                </tr>
              </thead>
              <tbody>
                {data.lineas.map((l) => {
                  const disponible = l.cantidad - l.devuelta;
                  const n = cantidades[l.linea] ?? 0;
                  const mal = n > disponible;
                  return (
                    <tr key={l.linea} className="border-t border-border">
                      <td className="px-2 py-2">{l.producto_nombre ?? `Producto ${l.producto_id}`}</td>
                      <td className="px-2 py-2 text-right whitespace-nowrap">{textoUnidad(l.unidad, l.cantidad)}</td>
                      <td className="px-2 py-2 text-right">{l.devuelta ? formatMiles(l.devuelta) : "—"}</td>
                      <td className="px-2 py-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          aria-label={`Cantidad devuelta de ${l.producto_nombre ?? l.producto_id}`}
                          disabled={disponible <= 0}
                          className={`${inputCls} text-right ${mal ? "border-danger-600" : ""}`}
                          value={n ? formatMiles(n) : ""}
                          placeholder="0"
                          onChange={(e) =>
                            setCantidades((p) => ({ ...p, [l.linea]: Number(e.target.value.replace(/\D/g, "")) }))
                          }
                        />
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums">
                        {n && !mal ? formatMiles(montoDe(l, n)) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {excedida && (
            <p className="text-sm text-danger-700">
              De {excedida.producto_nombre ?? `producto ${excedida.producto_id}`} se pueden devolver como máximo{" "}
              {excedida.cantidad - excedida.devuelta}.
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls} htmlFor="dev-metodo">
                Descontar de
              </label>
              <select
                id="dev-metodo"
                className={inputCls}
                value={metodo}
                onChange={(e) => setMetodo(e.target.value as MetodoDevolucion)}
              >
                {metodosConPlata.length === 0 && <option value="">Sin pagos registrados</option>}
                {metodosConPlata.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label} (Gs. {formatMiles(data.pagos[m.key])})
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-end">
              <div className={`text-base font-semibold ${noAlcanza ? "text-danger-700" : "text-text"}`}>
                A descontar: Gs. {formatMiles(total)}
                {noAlcanza && metodo && (
                  <div className="text-xs font-normal">
                    Supera lo que hay en {labelMetodo(metodo).toLowerCase()}. Elija otra forma de pago o corrija la
                    forma de pago primero.
                  </div>
                )}
              </div>
            </div>
          </div>
          <div>
            <label className={labelCls} htmlFor="dev-obs">
              Motivo
            </label>
            <input
              id="dev-obs"
              type="text"
              className={inputCls}
              value={observacion}
              maxLength={250}
              placeholder="Ej.: el cliente devolvió 2 cajas por vencimiento"
              onChange={(e) => setObservacion(e.target.value)}
            />
          </div>
          {data.devoluciones.length > 0 && (
            <section>
              <h4 className="text-xs font-semibold text-text-muted mb-1">Devoluciones anteriores</h4>
              <ul className="text-xs space-y-1">
                {data.devoluciones.map((d) => (
                  <li key={d.id} className="border border-border rounded-md p-2">
                    <div className="text-text-muted">
                      {formatFechaHora(d.creado_en)} · {d.usuario_id ?? "?"} · Gs. {formatMiles(d.monto)} de{" "}
                      {labelMetodo(d.metodo).toLowerCase()}
                    </div>
                    <div>
                      {d.productos
                        .map((p) => `${p.producto_nombre ?? `Producto ${p.producto_id}`}: ${textoUnidad(p.unidad, p.cantidad)}`)
                        .join(" · ")}
                    </div>
                    <div className="text-text-muted">{d.observacion}</div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </Modal>
  );
}
