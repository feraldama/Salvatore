const Reparto = require("../models/reparto.model");
const { sendError, isSafeMessage } = require("../utils/errors");

// Los errores de negocio del modelo vienen como { status, message }.
function fail(res, err, contexto) {
  if (isSafeMessage(err)) return sendError(res, err, err.status || 400);
  console.error(`Error en reparto (${contexto}):`, err);
  return sendError(res, err, 500);
}

const usuarioDe = (req) => req.user?.id ?? null;

exports.list = async (req, res) => {
  try {
    const { estado, desde, hasta, conDiferencia } = req.query;
    const data = await Reparto.list(req.empresaId, { estado, desde, hasta, conDiferencia });
    res.json({ data });
  } catch (err) {
    fail(res, err, "list");
  }
};

exports.getById = async (req, res) => {
  try {
    const data = await Reparto.getById(req.empresaId, req.params.id);
    if (!data) return res.status(404).json({ message: "Reparto no encontrado" });
    res.json({ data });
  } catch (err) {
    fail(res, err, "getById");
  }
};

exports.ventasDisponibles = async (req, res) => {
  try {
    const { desde, hasta, q } = req.query;
    const data = await Reparto.ventasDisponibles(req.empresaId, { desde, hasta, q });
    res.json({ data });
  } catch (err) {
    fail(res, err, "ventasDisponibles");
  }
};

// ?ventas=1,2,3 -> productos y cajas por tipo a cargar.
exports.rendicionDia = async (req, res) => {
  try {
    const data = await Reparto.rendicionDia(req.empresaId, req.query.fecha);
    res.json({ data });
  } catch (err) {
    fail(res, err, "rendicionDia");
  }
};

exports.resumenCarga = async (req, res) => {
  try {
    const ids = String(req.query.ventas || "").split(",").filter(Boolean);
    const data = await Reparto.resumenCarga(req.empresaId, ids);
    res.json({ data });
  } catch (err) {
    fail(res, err, "resumenCarga");
  }
};

exports.create = async (req, res) => {
  try {
    const id = await Reparto.create(req.empresaId, req.body || {}, usuarioDe(req));
    res.status(201).json({ id, message: "Reparto creado" });
  } catch (err) {
    fail(res, err, "create");
  }
};

exports.update = async (req, res) => {
  try {
    await Reparto.update(req.empresaId, req.params.id, req.body || {});
    res.json({ message: "Reparto actualizado" });
  } catch (err) {
    fail(res, err, "update");
  }
};

exports.anular = async (req, res) => {
  try {
    await Reparto.anular(req.empresaId, req.params.id);
    res.json({ message: "Reparto anulado" });
  } catch (err) {
    fail(res, err, "anular");
  }
};

exports.asignarVentas = async (req, res) => {
  try {
    const n = await Reparto.asignarVentas(
      req.empresaId,
      req.params.id,
      req.body?.venta_ids
    );
    res.json({ message: `${n} venta(s) asignada(s)`, asignadas: n });
  } catch (err) {
    fail(res, err, "asignarVentas");
  }
};

exports.quitarVenta = async (req, res) => {
  try {
    await Reparto.quitarVenta(req.empresaId, req.params.id, req.params.ventaId);
    res.json({ message: "Venta quitada del reparto" });
  } catch (err) {
    fail(res, err, "quitarVenta");
  }
};

exports.confirmarSalida = async (req, res) => {
  try {
    await Reparto.confirmarSalida(req.empresaId, req.params.id, usuarioDe(req));
    console.log(`reparto #${req.params.id}: salida confirmada por ${usuarioDe(req) ?? "?"}`);
    res.json({ message: "Salida confirmada" });
  } catch (err) {
    fail(res, err, "confirmarSalida");
  }
};

// Tablet: crea el reparto con las ventas marcadas de un vehículo y sale.
exports.salidaDirecta = async (req, res) => {
  try {
    const id = await Reparto.salidaDirecta(req.empresaId, req.body || {}, usuarioDe(req));
    console.log(`reparto #${id}: salida directa confirmada por ${usuarioDe(req) ?? "?"}`);
    res.status(201).json({ id, message: "Salida confirmada" });
  } catch (err) {
    fail(res, err, "salidaDirecta");
  }
};

exports.agregarVentasEnRuta = async (req, res) => {
  try {
    const n = await Reparto.agregarVentasEnRuta(req.empresaId, req.params.id, req.body?.venta_ids);
    console.log(`reparto #${req.params.id}: ${n} venta(s) agregada(s) en ruta por ${usuarioDe(req) ?? "?"}`);
    res.json({ message: "Ventas agregadas", ventas: n });
  } catch (err) {
    fail(res, err, "agregarVentasEnRuta");
  }
};

exports.cambiarChofer = async (req, res) => {
  try {
    await Reparto.cambiarChofer(req.empresaId, req.params.id, req.body?.chofer_id);
    console.log(`reparto #${req.params.id}: chofer cambiado a ${req.body?.chofer_id} por ${usuarioDe(req) ?? "?"}`);
    res.json({ message: "Chofer actualizado" });
  } catch (err) {
    fail(res, err, "cambiarChofer");
  }
};

exports.deshacerSalida = async (req, res) => {
  try {
    const n = await Reparto.deshacerSalida(req.empresaId, req.params.id);
    console.log(`reparto #${req.params.id}: salida deshecha por ${usuarioDe(req) ?? "?"} (${n} ventas vuelven a pendientes)`);
    res.json({ message: "Salida deshecha", ventas: n });
  } catch (err) {
    fail(res, err, "deshacerSalida");
  }
};

exports.confirmarRecepcion = async (req, res) => {
  try {
    const result = await Reparto.confirmarRecepcion(
      req.empresaId,
      req.params.id,
      usuarioDe(req),
      {
        cajas: req.body?.cajas,
        observacion: req.body?.observacion,
        no_entregadas: req.body?.no_entregadas,
      }
    );
    console.log(
      `reparto #${req.params.id}: recepción confirmada por ${usuarioDe(req) ?? "?"}${result.hayDiferencia ? " (con diferencias)" : ""}`
    );
    res.json({ message: "Recepción registrada", ...result });
  } catch (err) {
    fail(res, err, "confirmarRecepcion");
  }
};

// Cobro de una venta de envío del reparto (permiso CORREGIRCOBROENVIO).
exports.getPagosEnvio = async (req, res) => {
  try {
    const data = await Reparto.getPagosEnvio(req.empresaId, req.params.id, req.params.ventaId);
    res.json({ data });
  } catch (err) {
    fail(res, err, "getPagosEnvio");
  }
};

exports.corregirPagosEnvio = async (req, res) => {
  try {
    const data = await Reparto.corregirPagosEnvio(
      req.empresaId,
      req.params.id,
      req.params.ventaId,
      usuarioDe(req),
      req.body || {}
    );
    // Rastro en el log del servidor, además de venta_pago_correccion.
    console.log(
      `reparto #${req.params.id}: cobro de la venta #${data.venta_id} corregido por ${usuarioDe(req) ?? "?"}`
    );
    res.json({ message: "Forma de pago corregida", data });
  } catch (err) {
    fail(res, err, "corregirPagosEnvio");
  }
};

// Devolución parcial de una venta del reparto (migración 040).
exports.getDevolucion = async (req, res) => {
  try {
    const data = await Reparto.getDevolucion(req.empresaId, req.params.id, req.params.ventaId);
    res.json({ data });
  } catch (err) {
    fail(res, err, "getDevolucion");
  }
};

exports.registrarDevolucion = async (req, res) => {
  try {
    const data = await Reparto.registrarDevolucion(
      req.empresaId,
      req.params.id,
      req.params.ventaId,
      usuarioDe(req),
      req.body || {}
    );
    console.log(
      `reparto #${req.params.id}: devolución #${data.devolucion_id} de la venta #${data.venta_id} (Gs. ${data.monto}, ${data.metodo}) por ${usuarioDe(req) ?? "?"}`
    );
    res.status(201).json({ message: "Devolución registrada", data });
  } catch (err) {
    fail(res, err, "registrarDevolucion");
  }
};
