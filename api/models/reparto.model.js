const db = require("../config/db");
const { sumarUnidades } = require("../utils/stockOps");

// Repartos (migración 036): agrupan ventas de envío que salen juntas en un
// vehículo. La oficina los arma (ARMADO); el ruteador confirma la salida
// (EN_RUTA, congela las cajas por tipo) y la recepción (RECIBIDO, cajas
// contadas). Las columnas viajan en snake_case, igual que flota_* y
// venta_envio: es el contrato que va a consumir la app mobile.
//
// Errores de negocio: se lanzan como objetos planos { status, message } para
// que sendError los devuelva tal cual (ver utils/errors.isSafeMessage).

const ESTADOS = ["ARMADO", "EN_RUTA", "RECIBIDO", "ANULADO"];
// Minutos después de la salida en que el ruteador todavía puede deshacerla
// (client: VENTANA_DESHACER_MIN en ControlRepartosPage).
const VENTANA_DESHACER_MIN = 15;

function negocio(status, message) {
  return { status, message };
}

// Reparto recibido con al menos un tipo de caja que no coincide.
const CON_DIFERENCIA_SQL = `
  SELECT 1 FROM reparto_caja rc
   WHERE rc.reparto_id = r.id
     AND rc.cajas_recibidas IS NOT NULL
     AND rc.cajas_recibidas <> rc.cajas_salida`;

const CAB_SELECT = `
  SELECT r.id, r.empresa_id, r.fecha, r.vehiculo_id, fv.chapa AS vehiculo_chapa,
         TRIM(r.chofer_id) AS chofer_id,
         NULLIF(TRIM(COALESCE(u.usuarionombre, '') || ' ' || COALESCE(u.usuarioapellido, '')), '') AS chofer_nombre,
         r.estado, r.observacion, r.viaje_id,
         TRIM(r.creado_por) AS creado_por, r.creado_en,
         r.salida_en, TRIM(r.salida_por) AS salida_por,
         r.recepcion_en, TRIM(r.recepcion_por) AS recepcion_por, r.recepcion_observacion,
         (SELECT COUNT(*) FROM venta_envio e WHERE e.reparto_id = r.id)::int AS cantidad_ventas,
         (SELECT COALESCE(SUM(v.Total), 0) FROM venta_envio e
            JOIN venta v ON v.VentaId = e.venta_id
           WHERE e.reparto_id = r.id)::bigint AS total_ventas,
         (SELECT COUNT(*) FROM reparto_venta_no_entregada ne
           WHERE ne.reparto_id = r.id)::int AS ventas_no_entregadas,
         (CASE WHEN r.estado IN ('ARMADO', 'ANULADO') THEN
            (SELECT COALESCE(SUM(vp.VentaProductoCantidad), 0)
               FROM venta_envio e
               JOIN ventaproducto vp ON vp.VentaId = e.venta_id
               JOIN producto p ON p.ProductoId = vp.ProductoId
              WHERE e.reparto_id = r.id
                AND vp.VentaProductoUnitario = 'C'
                AND p.ProductoTipoCaja IS NOT NULL)
          ELSE
            (SELECT COALESCE(SUM(rc.cajas_salida), 0)
               FROM reparto_caja rc WHERE rc.reparto_id = r.id)
          END)::int AS cajas_salida,
         (SELECT SUM(rc.cajas_recibidas)
            FROM reparto_caja rc WHERE rc.reparto_id = r.id)::int AS cajas_recibidas,
         EXISTS (${CON_DIFERENCIA_SQL}) AS con_diferencia,
         -- 1st, 2nd... trip of the vehicle that day, by departure time. Only
         -- repartos that left count (not ARMADO), and an undone one (ANULADO) not.
         (CASE WHEN r.salida_en IS NOT NULL AND r.estado <> 'ANULADO' THEN
            (SELECT COUNT(*) FROM reparto r2
              WHERE r2.empresa_id = r.empresa_id
                AND r2.vehiculo_id = r.vehiculo_id
                AND r2.fecha = r.fecha
                AND r2.estado <> 'ANULADO'
                AND r2.salida_en IS NOT NULL
                AND (r2.salida_en < r.salida_en OR (r2.salida_en = r.salida_en AND r2.id <= r.id)))
          END)::int AS nro_salida
    FROM reparto r
    JOIN flota_vehiculo fv ON fv.id = r.vehiculo_id
    LEFT JOIN usuario u ON u.usuarioid = r.chofer_id`;

// Cajas retornables por tipo según las ventas asignadas (solo líneas por caja
// de productos con tipo de caja). Es el cálculo "en vivo" mientras el reparto
// está ARMADO; al salir se congela en reparto_caja.
const CAJAS_CALCULADAS_SQL = `
  SELECT p.ProductoTipoCaja AS tipo_caja,
         SUM(vp.VentaProductoCantidad)::int AS cajas
    FROM venta_envio e
    JOIN ventaproducto vp ON vp.VentaId = e.venta_id
    JOIN producto p ON p.ProductoId = vp.ProductoId
   WHERE e.reparto_id = ?
     AND vp.VentaProductoUnitario = 'C'
     AND p.ProductoTipoCaja IS NOT NULL
   GROUP BY p.ProductoTipoCaja
   ORDER BY p.ProductoTipoCaja`;

// Usuario por id tolerando el padding de usuarioid (CHAR heredado): devuelve
// el valor exacto almacenado, que es el que exige la FK.
async function resolverUsuarioId(conn, usuarioId) {
  if (usuarioId == null || String(usuarioId).trim() === "") return null;
  const [rows] = await conn.query(
    `SELECT usuarioid AS id FROM usuario WHERE TRIM(usuarioid) = ? LIMIT 1`,
    [String(usuarioId).trim()]
  );
  if (!rows.length) throw negocio(400, "Chofer inexistente");
  return rows[0].id;
}

async function validarVehiculo(conn, vehiculoId) {
  const [rows] = await conn.query(
    `SELECT id FROM flota_vehiculo WHERE id = ? AND activo`,
    [Number(vehiculoId)]
  );
  if (!rows.length) throw negocio(400, "Vehículo inexistente o inactivo");
}

// Bloquea la fila del reparto (FOR UPDATE) dentro de la transacción y valida
// empresa y estado. Toda transición pasa por acá: dos tablets confirmando a la
// vez se serializan y la segunda ve el estado ya cambiado.
async function lockReparto(conn, empresaId, id, estadosPermitidos) {
  const [rows] = await conn.query(
    `SELECT id, estado, vehiculo_id, chofer_id
       FROM reparto WHERE id = ? AND empresa_id = ? FOR UPDATE`,
    [Number(id), Number(empresaId)]
  );
  if (!rows.length) throw negocio(404, "Reparto no encontrado");
  const r = rows[0];
  if (estadosPermitidos && !estadosPermitidos.includes(r.estado)) {
    throw negocio(
      409,
      `El reparto está ${r.estado.replace("_", " ")} y no admite esta operación`
    );
  }
  return r;
}

// ── Cobro de ventas de envío ────────────────────────────────────────────────
// Al confirmar un envío, cada forma de pago queda como un movimiento de caja
// (registrodiariocaja, TipoGastoId 2) en los grupos dedicados 7-10, atado a la
// venta por el "N°: <id>" del detalle (ver Venta.registrarPagosEnCaja). Los
// "Cobro Crédito ..." posteriores no son parte del cobro del envío.
const GRUPO_POR_METODO = { efectivo: 7, pos: 8, voucher: 9, transferencia: 10 };
const METODOS = Object.keys(GRUPO_POR_METODO);
const METODO_POR_GRUPO = Object.fromEntries(
  METODOS.map((m) => [GRUPO_POR_METODO[m], m])
);

const PAGOS_ENVIO_SQL = `
  SELECT RegistroDiarioCajaId AS rdc_id, TipoGastoGrupoId AS grupo,
         RegistroDiarioCajaMonto AS monto, CajaId AS caja_id,
         RegistroDiarioCajaFecha AS fecha, UsuarioId AS usuario_id
    FROM registrodiariocaja
   WHERE TipoGastoId = 2
     AND TipoGastoGrupoId IN (7, 8, 9, 10)
     AND NOT (RegistroDiarioCajaDetalle LIKE 'Cobro Crédito%')
     AND CAST(substring(RegistroDiarioCajaDetalle from 'N°:\\s*([0-9]+)') AS INTEGER) = ?
   ORDER BY RegistroDiarioCajaId`;

// Igual que PAGOS_ENVIO_SQL pero para varias ventas a la vez (con su id).
const PAGOS_ENVIO_POR_VENTAS_SQL = `
  SELECT x.venta_id, x.grupo, x.monto
    FROM (SELECT CAST(substring(RegistroDiarioCajaDetalle from 'N°:\\s*([0-9]+)') AS INTEGER) AS venta_id,
                 TipoGastoGrupoId AS grupo, RegistroDiarioCajaMonto AS monto
            FROM registrodiariocaja
           WHERE TipoGastoId = 2
             AND TipoGastoGrupoId IN (7, 8, 9, 10)
             AND NOT (RegistroDiarioCajaDetalle LIKE 'Cobro Crédito%')) x
   WHERE x.venta_id = ANY(?::int[])`;

const montosVacios = () => ({ efectivo: 0, pos: 0, voucher: 0, transferencia: 0 });

function sumarPorMetodo(rows) {
  const m = montosVacios();
  for (const r of rows) m[METODO_POR_GRUPO[Number(r.grupo)]] += Number(r.monto);
  return m;
}

const totalDe = (m) => METODOS.reduce((a, k) => a + m[k], 0);
const miles = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ".");

function detallePago(metodo, ventaId, esCredito) {
  const base = {
    efectivo: esCredito ? "Venta Crédito" : "Venta",
    pos: "Venta POS",
    voucher: "Venta Voucher",
    transferencia: "Venta Transferencia",
  }[metodo];
  return `${base} N°: ${ventaId} (ENVÍO)`;
}

// La venta tiene que estar hoy en este reparto (las no entregadas ya salieron
// de él y se corrigen desde el reparto donde se entreguen).
async function validarVentaDelReparto(conn, repartoId, ventaId, { lock = false } = {}) {
  const id = Number(ventaId);
  if (!Number.isInteger(id) || id <= 0) throw negocio(400, "Venta inválida");
  const [rows] = await conn.query(
    `SELECT venta_id FROM venta_envio WHERE reparto_id = ? AND venta_id = ?${lock ? " FOR UPDATE" : ""}`,
    [Number(repartoId), id]
  );
  if (!rows.length) throw negocio(404, `La venta #${id} no está en este reparto`);
  return id;
}

async function enTransaccion(fn) {
  const conn = await db.promise().getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* conexión ya rota: el error original es el que importa */
    }
    throw err;
  } finally {
    conn.release();
  }
}

// ── Devolución parcial al entregar (migración 040) ─────────────────────────
// El cliente devuelve parte de una venta de envío al recibirla. El stock
// vuelve al depósito de la venta y el monto (prorrateado del total de cada
// línea) se descuenta de una forma de pago y del total de la venta. Las
// líneas de ventaproducto no se tocan: lo devuelto queda en venta_devolucion.
const METODOS_DEVOLUCION = [...METODOS, "cuenta_corriente"];
const NOMBRE_METODO = {
  efectivo: "efectivo",
  pos: "POS",
  voucher: "voucher",
  transferencia: "transferencia",
  cuenta_corriente: "cuenta corriente",
};

// Fila informativa de la parte a crédito de un envío (Venta.registrarPagosEnCaja, grupo 11).
const CUENTA_CORRIENTE_SQL = `
  SELECT RegistroDiarioCajaId AS rdc_id, RegistroDiarioCajaMonto AS monto,
         CajaId AS caja_id, RegistroDiarioCajaFecha AS fecha, UsuarioId AS usuario_id
    FROM registrodiariocaja
   WHERE TipoGastoId = 2
     AND TipoGastoGrupoId = 11
     AND RegistroDiarioCajaDetalle LIKE 'Venta Cuenta Corriente%'
     AND CAST(substring(RegistroDiarioCajaDetalle from 'N°:\\s*([0-9]+)') AS INTEGER) = ?
   ORDER BY RegistroDiarioCajaId`;

// Parte a crédito de una venta de envío y si se puede pasar a cobrada desde la
// corrección de cobro. Solo mientras la deuda sea exactamente la que quedó al
// vender (fila del grupo 11) y no haya cobros de crédito posteriores
// (ventacreditopago > 1): esos ya movieron la caja por otro lado.
// Las dos condiciones hacen falta: un cobro sobre una venta 100% a crédito
// queda como pago 1 (no > 1), pero sube VentaEntrega sin bajar el grupo 11,
// así que lo detecta la de "no coincide".
async function creditoDeVenta(q, ventaId, { lock = false } = {}) {
  const [ven] = await q.query(
    `SELECT VentaTipo AS venta_tipo, Total AS venta_total, VentaEntrega AS entrega
       FROM venta WHERE VentaId = ?${lock ? " FOR UPDATE" : ""}`,
    [ventaId]
  );
  const v = ven[0] || {};
  const esCredito = v.venta_tipo === "CR";
  const pendiente = esCredito ? Math.max(0, Number(v.venta_total) - Number(v.entrega)) : 0;
  const [filas] = await q.query(`${CUENTA_CORRIENTE_SQL}${lock ? " FOR UPDATE" : ""}`, [ventaId]);
  let bloqueo = null;
  if (pendiente > 0) {
    const [cobros] = await q.query(
      `SELECT COUNT(*)::int AS n FROM ventacreditopago
        WHERE VentaCreditoPagoId > 1
          AND VentaCreditoId IN (SELECT VentaCreditoId FROM ventacredito WHERE VentaId = ?)`,
      [ventaId]
    );
    const enFilas = filas.reduce((a, f) => a + Number(f.monto), 0);
    if (cobros[0].n > 0) {
      bloqueo = "La venta ya tiene cobros de crédito: el saldo se cobra desde Cobro de Créditos";
    } else if (enFilas !== pendiente) {
      bloqueo = "El saldo a crédito de la venta no coincide con su registro en caja: se cobra desde Cobro de Créditos";
    }
  }
  return { esCredito, pendiente, entrega: Number(v.entrega), filas, bloqueo };
}

// Líneas de la venta con lo ya devuelto de cada una.
async function lineasDeVenta(q, ventaId) {
  const [rows] = await q.query(
    `SELECT vp.VentaProductoId AS linea, vp.ProductoId AS producto_id,
            p.ProductoCodigo AS producto_codigo, p.ProductoNombre AS producto_nombre,
            vp.VentaProductoUnitario AS unidad, vp.VentaProductoCantidad AS cantidad,
            vp.VentaProductoPrecioTotal AS precio_total,
            COALESCE(dv.devuelta, 0)::int AS devuelta
       FROM ventaproducto vp
       LEFT JOIN producto p ON p.ProductoId = vp.ProductoId
       LEFT JOIN (SELECT dp.venta_producto_id, SUM(dp.cantidad) AS devuelta
                    FROM venta_devolucion_producto dp
                    JOIN venta_devolucion d ON d.id = dp.devolucion_id
                   WHERE d.venta_id = ?
                   GROUP BY dp.venta_producto_id) dv ON dv.venta_producto_id = vp.VentaProductoId
      WHERE vp.VentaId = ?
      ORDER BY vp.VentaProductoId`,
    [ventaId, ventaId]
  );
  return rows.map((r) => ({
    ...r,
    linea: Number(r.linea),
    unidad: r.unidad === "U" ? "U" : "C",
    cantidad: Number(r.cantidad),
    precio_total: Number(r.precio_total),
    devuelta: Number(r.devuelta),
  }));
}

// Monto de devolver `k` más de una línea: prorrateo acumulado, así devolver
// la línea completa (en una o varias veces) suma exactamente su total.
const montoDevolucion = (l, k) =>
  Math.round((l.precio_total * (l.devuelta + k)) / l.cantidad) -
  Math.round((l.precio_total * l.devuelta) / l.cantidad);

// Baja `monto` de las filas de caja dadas (de la última a la primera); una
// fila que queda en cero se borra.
async function descontarDeFilas(conn, filas, monto) {
  let resta = monto;
  for (const f of [...filas].reverse()) {
    if (resta <= 0) break;
    const actual = Number(f.monto);
    const baja = Math.min(actual, resta);
    if (baja === actual) {
      await conn.query(`DELETE FROM registrodiariocaja WHERE RegistroDiarioCajaId = ?`, [f.rdc_id]);
    } else {
      await conn.query(
        `UPDATE registrodiariocaja SET RegistroDiarioCajaMonto = ? WHERE RegistroDiarioCajaId = ?`,
        [actual - baja, f.rdc_id]
      );
    }
    resta -= baja;
  }
}

// Repone el stock de una línea devuelta en el depósito, igual que el borrado
// de una venta (venta.controller): C suma cajas, U suma unidades sueltas.
async function reponerStock(conn, productoId, unidad, cantidad, almacenId) {
  if (unidad === "C") {
    await conn.query(
      `UPDATE producto SET ProductoStock = ProductoStock + ? WHERE ProductoId = ?`,
      [cantidad, productoId]
    );
    const [upd] = await conn.query(
      `UPDATE productoalmacen SET ProductoAlmacenStock = ProductoAlmacenStock + ?
        WHERE ProductoId = ? AND AlmacenId = ?`,
      [cantidad, productoId, almacenId]
    );
    if (!upd.affectedRows) {
      await conn.query(
        `INSERT INTO productoalmacen (ProductoId, AlmacenId, ProductoAlmacenStock, ProductoAlmacenStockUnitario)
         VALUES (?, ?, ?, 0)`,
        [productoId, almacenId, cantidad]
      );
    }
    return;
  }
  const [prod] = await conn.query(
    `SELECT ProductoCantidadCaja, ProductoStock, ProductoStockUnitario
       FROM producto WHERE ProductoId = ? FOR UPDATE`,
    [productoId]
  );
  if (!prod.length) throw negocio(409, `Producto ${productoId} no encontrado`);
  const porCaja = Number(prod[0].ProductoCantidadCaja);
  const np = sumarUnidades(prod[0].ProductoStock, prod[0].ProductoStockUnitario, cantidad, porCaja);
  await conn.query(
    `UPDATE producto SET ProductoStock = ?, ProductoStockUnitario = ? WHERE ProductoId = ?`,
    [np.stock, np.stockUnitario, productoId]
  );
  const [pa] = await conn.query(
    `SELECT ProductoAlmacenStock, ProductoAlmacenStockUnitario
       FROM productoalmacen WHERE ProductoId = ? AND AlmacenId = ? FOR UPDATE`,
    [productoId, almacenId]
  );
  const na = sumarUnidades(
    pa.length ? pa[0].ProductoAlmacenStock : 0,
    pa.length ? pa[0].ProductoAlmacenStockUnitario : 0,
    cantidad,
    porCaja
  );
  if (pa.length) {
    await conn.query(
      `UPDATE productoalmacen SET ProductoAlmacenStock = ?, ProductoAlmacenStockUnitario = ?
        WHERE ProductoId = ? AND AlmacenId = ?`,
      [na.stock, na.stockUnitario, productoId, almacenId]
    );
  } else {
    await conn.query(
      `INSERT INTO productoalmacen (ProductoId, AlmacenId, ProductoAlmacenStock, ProductoAlmacenStockUnitario)
       VALUES (?, ?, ?, ?)`,
      [productoId, almacenId, na.stock, na.stockUnitario]
    );
  }
}

async function devolucionesDeVenta(q, ventaId) {
  const [cab] = await q.query(
    `SELECT id, reparto_id, TRIM(usuario_id) AS usuario_id, creado_en, metodo, monto, observacion
       FROM venta_devolucion WHERE venta_id = ? ORDER BY id`,
    [ventaId]
  );
  if (!cab.length) return [];
  const [det] = await q.query(
    `SELECT dp.devolucion_id, dp.venta_producto_id AS linea, dp.producto_id,
            p.ProductoNombre AS producto_nombre, dp.unidad, dp.cantidad, dp.monto
       FROM venta_devolucion_producto dp
       LEFT JOIN producto p ON p.ProductoId = dp.producto_id
      WHERE dp.devolucion_id = ANY(?::int[])
      ORDER BY dp.id`,
    [cab.map((c) => c.id)]
  );
  return cab.map((c) => ({
    ...c,
    monto: Number(c.monto),
    productos: det
      .filter((d) => d.devolucion_id === c.id)
      .map((d) => ({ ...d, cantidad: Number(d.cantidad), monto: Number(d.monto) })),
  }));
}

// Ventas del reparto con alguna devolución registrada en él.
async function ventasConDevolucion(conn, repartoId, ventaIds = null) {
  const [rows] = await conn.query(
    `SELECT DISTINCT venta_id FROM venta_devolucion
      WHERE reparto_id = ?${ventaIds ? " AND venta_id = ANY(?::int[])" : ""}`,
    ventaIds ? [repartoId, ventaIds] : [repartoId]
  );
  return rows.map((r) => Number(r.venta_id));
}

// ── Pasos compartidos (dentro de una transacción) ─────────────────────────
// Los usan tanto el armado en oficina (crear -> asignar -> salida, en tres
// llamadas) como la salida directa de la tablet (los tres juntos).

async function insertarReparto(conn, empresaId, data, usuarioId) {
  // Los repartos son solo de la distribuidora (EmpresaTipo 'D').
  const [emp] = await conn.query(
    `SELECT EmpresaTipo AS tipo FROM empresa WHERE EmpresaId = ?`,
    [Number(empresaId)]
  );
  if (!emp.length || emp[0].tipo !== "D") {
    throw negocio(400, "Los repartos son solo de la distribuidora");
  }
  if (!data.vehiculo_id) throw negocio(400, "Seleccione el vehículo");
  await validarVehiculo(conn, data.vehiculo_id);
  const choferId = await resolverUsuarioId(conn, data.chofer_id);
  const [rows] = await conn.query(
    `INSERT INTO reparto (empresa_id, fecha, vehiculo_id, chofer_id, observacion, creado_por)
     VALUES (?, COALESCE(?::date, CURRENT_DATE), ?, ?, ?, ?)
     RETURNING id`,
    [
      Number(empresaId),
      data.fecha || null,
      Number(data.vehiculo_id),
      choferId,
      data.observacion?.trim() || null,
      usuarioId != null ? String(usuarioId).trim() : null,
    ]
  );
  return rows[0].id;
}

function idsDeVentas(ventaIds) {
  const ids = [
    ...new Set(
      (Array.isArray(ventaIds) ? ventaIds : [])
        .map((v) => Math.round(Number(v)))
        .filter((v) => v > 0)
    ),
  ];
  if (!ids.length) throw negocio(400, "Seleccione al menos una venta");
  return ids;
}

// Asigna ventas al reparto r (ya bloqueado). Solo toma las que siguen
// PENDIENTE, sin reparto y de la misma empresa; si alguna no califica se
// rechaza todo. Con soloDelVehiculo, además tienen que estar asignadas a ese
// vehículo desde la venta (salida directa por pestaña de vehículo).
async function asignarEn(conn, empresaId, r, ids, { soloDelVehiculo = false } = {}) {
  const [res] = await conn.query(
    `UPDATE venta_envio e
        SET reparto_id = ?, vehiculo_id = ?
       FROM venta v
      WHERE v.VentaId = e.venta_id
        AND v.EmpresaId = ?
        AND e.venta_id = ANY(?::int[])
        AND e.estado = 'PENDIENTE'
        AND e.reparto_id IS NULL${soloDelVehiculo ? " AND e.vehiculo_id = ?" : ""}`,
    [r.id, r.vehiculo_id, Number(empresaId), ids, ...(soloDelVehiculo ? [r.vehiculo_id] : [])]
  );
  if (res.affectedRows !== ids.length) {
    throw negocio(
      409,
      soloDelVehiculo
        ? "Alguna de las ventas ya no está disponible (salió en otro reparto, ya no está pendiente o la pasaron a otro vehículo). Actualice la lista."
        : "Alguna de las ventas ya no está disponible (asignada a otro reparto o ya no está pendiente). Actualice la lista."
    );
  }
  return ids.length;
}

// Confirma la salida del reparto r (ya bloqueado, en ARMADO): congela las
// cajas por tipo y pasa las ventas a EN_RUTA con el chofer del reparto.
async function salidaEn(conn, r, usuarioId) {
  const [cnt] = await conn.query(
    `SELECT COUNT(*)::int AS n FROM venta_envio WHERE reparto_id = ?`,
    [r.id]
  );
  if (!cnt[0].n) throw negocio(400, "El reparto no tiene ventas asignadas");

  const [cajas] = await conn.query(CAJAS_CALCULADAS_SQL, [r.id]);
  await conn.query(`DELETE FROM reparto_caja WHERE reparto_id = ?`, [r.id]);
  for (const c of cajas) {
    await conn.query(
      `INSERT INTO reparto_caja (reparto_id, tipo_caja, cajas_salida) VALUES (?, ?, ?)`,
      [r.id, c.tipo_caja, c.cajas]
    );
  }
  await conn.query(
    `UPDATE reparto SET estado = 'EN_RUTA', salida_en = now(), salida_por = ?
      WHERE id = ?`,
    [usuarioId != null ? String(usuarioId).trim() : null, r.id]
  );
  await conn.query(
    `UPDATE venta_envio SET estado = 'EN_RUTA', chofer_id = COALESCE(?, chofer_id)
      WHERE reparto_id = ?`,
    [r.chofer_id, r.id]
  );
}

const Reparto = {
  ESTADOS,

  list: async (empresaId, { estado, desde, hasta, conDiferencia } = {}) => {
    const cond = ["r.empresa_id = ?"];
    const params = [Number(empresaId)];
    if (estado) {
      const estados = String(estado)
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter((s) => ESTADOS.includes(s));
      if (estados.length) {
        cond.push(`r.estado IN (${estados.map(() => "?").join(", ")})`);
        params.push(...estados);
      }
    }
    if (desde) {
      cond.push("r.fecha >= ?");
      params.push(desde);
    }
    if (hasta) {
      cond.push("r.fecha <= ?");
      params.push(hasta);
    }
    if (conDiferencia === true || conDiferencia === "1" || conDiferencia === "true") {
      cond.push(`EXISTS (${CON_DIFERENCIA_SQL})`);
    }
    const [rows] = await db
      .promise()
      .query(
        `${CAB_SELECT} WHERE ${cond.join(" AND ")} ORDER BY r.fecha DESC, r.id DESC`,
        params
      );
    return rows;
  },

  // Cabecera + ventas + cajas por tipo + productos (hoja de carga).
  getById: async (empresaId, id) => {
    const pe = db.promise();
    const [cab] = await pe.query(
      `${CAB_SELECT} WHERE r.id = ? AND r.empresa_id = ?`,
      [Number(id), Number(empresaId)]
    );
    if (!cab.length) return null;
    const reparto = cab[0];

    // Ventas del reparto: las que siguen en él y las que volvieron sin
    // entregar (migración 037), aunque ya estén en otro reparto.
    const [ventas] = await pe.query(
      `SELECT v.VentaId AS venta_id, v.VentaFecha AS venta_fecha, v.Total AS venta_total,
              NULLIF(TRIM(COALESCE(c.ClienteNombre, '') || ' ' || COALESCE(c.ClienteApellido, '')), '') AS cliente,
              e.estado AS envio_estado, false AS no_entregada
         FROM venta_envio e
         JOIN venta v ON v.VentaId = e.venta_id
         LEFT JOIN clientes c ON c.ClienteId = v.ClienteId
        WHERE e.reparto_id = ?
       UNION ALL
       SELECT v.VentaId, v.VentaFecha, v.Total,
              NULLIF(TRIM(COALESCE(c.ClienteNombre, '') || ' ' || COALESCE(c.ClienteApellido, '')), ''),
              e.estado, true
         FROM reparto_venta_no_entregada ne
         JOIN venta v ON v.VentaId = ne.venta_id
         LEFT JOIN venta_envio e ON e.venta_id = ne.venta_id
         LEFT JOIN clientes c ON c.ClienteId = v.ClienteId
        WHERE ne.reparto_id = ?
        ORDER BY venta_id`,
      [reparto.id, reparto.id]
    );

    // Cobro de cada venta por forma de pago (rendición del chofer en la
    // recepción): mismo criterio que getPagosEnvio, en una sola consulta.
    if (ventas.length) {
      const [pagos] = await pe.query(PAGOS_ENVIO_POR_VENTAS_SQL, [
        ventas.map((v) => Number(v.venta_id)),
      ]);
      const porVenta = new Map();
      for (const p of pagos) {
        const k = Number(p.venta_id);
        if (!porVenta.has(k)) porVenta.set(k, []);
        porVenta.get(k).push(p);
      }
      for (const v of ventas) v.cobro = sumarPorMetodo(porVenta.get(Number(v.venta_id)) || []);
      // Lo devuelto de cada venta en este reparto (migración 040).
      const [dev] = await pe.query(
        `SELECT venta_id, SUM(monto)::bigint AS monto, COUNT(*)::int AS n
           FROM venta_devolucion WHERE reparto_id = ? GROUP BY venta_id`,
        [reparto.id]
      );
      const devPorVenta = new Map(dev.map((d) => [Number(d.venta_id), d]));
      for (const v of ventas) {
        const d = devPorVenta.get(Number(v.venta_id));
        v.devoluciones = d ? d.n : 0;
        v.devuelto = d ? Number(d.monto) : 0;
      }
    }

    const [productos] = await pe.query(
      `SELECT p.ProductoId AS producto_id, p.ProductoCodigo AS producto_codigo,
              p.ProductoNombre AS producto_nombre, p.ProductoTipoCaja AS tipo_caja,
              SUM(CASE WHEN vp.VentaProductoUnitario = 'C' THEN vp.VentaProductoCantidad ELSE 0 END)::int AS cajas,
              SUM(CASE WHEN vp.VentaProductoUnitario = 'C' THEN 0 ELSE vp.VentaProductoCantidad END)::int AS unidades
         FROM ventaproducto vp
         JOIN producto p ON p.ProductoId = vp.ProductoId
        WHERE vp.VentaId IN (
                SELECT venta_id FROM venta_envio WHERE reparto_id = ?
                UNION
                SELECT venta_id FROM reparto_venta_no_entregada WHERE reparto_id = ?)
        GROUP BY p.ProductoId, p.ProductoCodigo, p.ProductoNombre, p.ProductoTipoCaja
        ORDER BY p.ProductoNombre`,
      [reparto.id, reparto.id]
    );

    let cajas;
    if (reparto.estado === "ARMADO" || reparto.estado === "ANULADO") {
      const [calc] = await pe.query(CAJAS_CALCULADAS_SQL, [reparto.id]);
      cajas = calc.map((c) => ({
        tipo_caja: c.tipo_caja,
        cajas_salida: c.cajas,
        cajas_recibidas: null,
      }));
    } else {
      const [frozen] = await pe.query(
        `SELECT tipo_caja, cajas_salida, cajas_recibidas
           FROM reparto_caja WHERE reparto_id = ? ORDER BY tipo_caja`,
        [reparto.id]
      );
      cajas = frozen;
    }

    return { ...reparto, ventas, productos, cajas };
  },

  // Ventas de envío que se pueden asignar: PENDIENTE y sin reparto.
  ventasDisponibles: async (empresaId, { desde, hasta, q } = {}) => {
    const cond = [
      "v.EmpresaId = ?",
      "e.estado = 'PENDIENTE'",
      "e.reparto_id IS NULL",
    ];
    const params = [Number(empresaId)];
    if (desde) {
      cond.push("v.VentaFecha >= ?");
      params.push(desde);
    }
    if (hasta) {
      cond.push("v.VentaFecha <= ?");
      params.push(hasta);
    }
    if (q && String(q).trim()) {
      const term = `%${String(q).trim()}%`;
      cond.push(
        `(CAST(v.VentaId AS TEXT) LIKE ? OR c.ClienteNombre LIKE ? OR c.ClienteApellido LIKE ?)`
      );
      params.push(term, term, term);
    }
    const [rows] = await db.promise().query(
      `SELECT v.VentaId AS venta_id, v.VentaFecha AS venta_fecha, v.Total AS venta_total,
              v.ClienteId AS cliente_id,
              NULLIF(TRIM(COALESCE(c.ClienteNombre, '') || ' ' || COALESCE(c.ClienteApellido, '')), '') AS cliente,
              e.vehiculo_id, fv.chapa AS vehiculo_chapa,
              (SELECT COALESCE(SUM(vp.VentaProductoCantidad), 0)
                 FROM ventaproducto vp
                 JOIN producto p ON p.ProductoId = vp.ProductoId
                WHERE vp.VentaId = v.VentaId
                  AND vp.VentaProductoUnitario = 'C'
                  AND p.ProductoTipoCaja IS NOT NULL)::int AS cajas
         FROM venta_envio e
         JOIN venta v ON v.VentaId = e.venta_id
         JOIN flota_vehiculo fv ON fv.id = e.vehiculo_id
         LEFT JOIN clientes c ON c.ClienteId = v.ClienteId
        WHERE ${cond.join(" AND ")}
        ORDER BY v.VentaFecha DESC, v.VentaId DESC
        LIMIT 2000`,
      params
    );
    return rows;
  },

  // Lo que hay que cargar para un grupo de ventas (las que el ruteador va
  // marcando en la tablet, antes de que exista el reparto): productos y cajas
  // retornables por tipo, con el mismo criterio que la hoja de carga.
  resumenCarga: async (empresaId, ventaIds) => {
    const ids = idsDeVentas(ventaIds);
    const pe = db.promise();
    const params = [ids, Number(empresaId)];
    const [productos] = await pe.query(
      `SELECT p.ProductoId AS producto_id, p.ProductoCodigo AS producto_codigo,
              p.ProductoNombre AS producto_nombre, p.ProductoTipoCaja AS tipo_caja,
              SUM(CASE WHEN vp.VentaProductoUnitario = 'C' THEN vp.VentaProductoCantidad ELSE 0 END)::int AS cajas,
              SUM(CASE WHEN vp.VentaProductoUnitario = 'C' THEN 0 ELSE vp.VentaProductoCantidad END)::int AS unidades
         FROM ventaproducto vp
         JOIN venta v ON v.VentaId = vp.VentaId
         JOIN producto p ON p.ProductoId = vp.ProductoId
        WHERE vp.VentaId = ANY(?::int[]) AND v.EmpresaId = ?
        GROUP BY p.ProductoId, p.ProductoCodigo, p.ProductoNombre, p.ProductoTipoCaja
        ORDER BY p.ProductoNombre`,
      params
    );
    const [cajas] = await pe.query(
      `SELECT p.ProductoTipoCaja AS tipo_caja, SUM(vp.VentaProductoCantidad)::int AS cajas
         FROM ventaproducto vp
         JOIN venta v ON v.VentaId = vp.VentaId
         JOIN producto p ON p.ProductoId = vp.ProductoId
        WHERE vp.VentaId = ANY(?::int[]) AND v.EmpresaId = ?
          AND vp.VentaProductoUnitario = 'C'
          AND p.ProductoTipoCaja IS NOT NULL
        GROUP BY p.ProductoTipoCaja
        ORDER BY p.ProductoTipoCaja`,
      params
    );
    return { productos, cajas };
  },

  create: async (empresaId, data, usuarioId) =>
    enTransaccion((conn) => insertarReparto(conn, empresaId, data, usuarioId)),

  // Solo en ARMADO. Si cambia el vehículo, se propaga a sus ventas para que
  // venta_envio siga diciendo en qué móvil sale cada una.
  update: async (empresaId, id, data) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["ARMADO"]);
      if (!data.vehiculo_id) throw negocio(400, "Seleccione el vehículo");
      await validarVehiculo(conn, data.vehiculo_id);
      const choferId = await resolverUsuarioId(conn, data.chofer_id);
      await conn.query(
        `UPDATE reparto
            SET fecha = COALESCE(?::date, fecha), vehiculo_id = ?, chofer_id = ?, observacion = ?
          WHERE id = ?`,
        [
          data.fecha || null,
          Number(data.vehiculo_id),
          choferId,
          data.observacion?.trim() || null,
          r.id,
        ]
      );
      if (Number(data.vehiculo_id) !== Number(r.vehiculo_id)) {
        await conn.query(
          `UPDATE venta_envio SET vehiculo_id = ? WHERE reparto_id = ?`,
          [Number(data.vehiculo_id), r.id]
        );
      }
    }),

  // Solo en ARMADO: libera las ventas para que puedan ir en otro reparto.
  anular: async (empresaId, id) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["ARMADO"]);
      await conn.query(
        `UPDATE venta_envio SET reparto_id = NULL WHERE reparto_id = ?`,
        [r.id]
      );
      await conn.query(`UPDATE reparto SET estado = 'ANULADO' WHERE id = ?`, [
        r.id,
      ]);
    }),

  // Asigna ventas al reparto (ARMADO), todo o nada (ver asignarEn): así la
  // oficina no cree que cargó algo que no entró.
  asignarVentas: async (empresaId, id, ventaIds) =>
    enTransaccion(async (conn) => {
      const ids = idsDeVentas(ventaIds);
      const r = await lockReparto(conn, empresaId, id, ["ARMADO"]);
      return asignarEn(conn, empresaId, r, ids);
    }),

  quitarVenta: async (empresaId, id, ventaId) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["ARMADO"]);
      const [res] = await conn.query(
        `UPDATE venta_envio SET reparto_id = NULL
          WHERE reparto_id = ? AND venta_id = ?`,
        [r.id, Number(ventaId)]
      );
      if (!res.affectedRows) throw negocio(404, "La venta no está en este reparto");
    }),

  // Cierre de envíos viejos (scripts/cerrar_envios_pendientes.js): las
  // ventas de envío de antes de los repartos quedaron PENDIENTE para siempre
  // aunque se entregaron. Pasa a ENTREGADO las PENDIENTE sin reparto con
  // VentaFecha anterior a `antes` (aaaa-mm-dd). entregado_en queda NULL: así
  // se distinguen de las entregadas por una recepción. Sin `aplicar` solo
  // cuenta (simulación).
  cerrarPendientesViejos: async ({ antes, empresaId, aplicar = false } = {}) =>
    enTransaccion(async (conn) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(antes || ""))) {
        throw negocio(400, "Fecha de corte inválida (use aaaa-mm-dd)");
      }
      const cond = [
        "e.estado = 'PENDIENTE'",
        "e.reparto_id IS NULL",
        "v.VentaFecha < ?::date",
      ];
      const params = [antes];
      if (empresaId != null) {
        cond.push("v.EmpresaId = ?");
        params.push(Number(empresaId));
      }
      const [porVehiculo] = await conn.query(
        `SELECT fv.chapa, COUNT(*)::int AS cantidad,
                MIN(v.VentaFecha)::date AS desde, MAX(v.VentaFecha)::date AS hasta
           FROM venta_envio e
           JOIN venta v ON v.VentaId = e.venta_id
           JOIN flota_vehiculo fv ON fv.id = e.vehiculo_id
          WHERE ${cond.join(" AND ")}
          GROUP BY fv.chapa
          ORDER BY fv.chapa`,
        params
      );
      const cantidad = porVehiculo.reduce((a, x) => a + x.cantidad, 0);
      if (aplicar && cantidad) {
        const [res] = await conn.query(
          `UPDATE venta_envio e
              SET estado = 'ENTREGADO'
             FROM venta v
            WHERE v.VentaId = e.venta_id AND ${cond.join(" AND ")}`,
          params
        );
        if (res.affectedRows !== cantidad) {
          throw negocio(409, "Las ventas cambiaron mientras se cerraban; vuelva a intentar");
        }
      }
      return { aplicado: Boolean(aplicar), cantidad, porVehiculo };
    }),

  // Ruteador: confirma la salida de un reparto armado en oficina.
  confirmarSalida: async (empresaId, id, usuarioId) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["ARMADO"]);
      await salidaEn(conn, r, usuarioId);
    }),

  // Ruteador (tablet, pestaña por vehículo): en un solo paso crea el reparto
  // con las ventas marcadas, que ya venían asignadas a ese vehículo desde la
  // venta, y confirma la salida. Si algo falla no queda nada creado.
  salidaDirecta: async (empresaId, data, usuarioId) =>
    enTransaccion(async (conn) => {
      if (!data.vehiculo_id) throw negocio(400, "Seleccione el vehículo");
      const ids = idsDeVentas(data.venta_ids);
      const id = await insertarReparto(conn, empresaId, data, usuarioId);
      const r = await lockReparto(conn, empresaId, id, ["ARMADO"]);
      await asignarEn(conn, empresaId, r, ids, { soloDelVehiculo: true });
      await salidaEn(conn, r, usuarioId);
      return id;
    }),

  // Ruteador: deshace una salida equivocada (ventas de más, chofer o vehículo
  // mal elegido) dentro de los VENTANA_DESHACER_MIN minutos y antes de la
  // recepción. El reparto queda ANULADO y sus ventas vuelven a PENDIENTE, sin
  // chofer (se lo puso la salida), en su vehículo, listas para otra salida.
  // Ruteador: suma ventas pendientes del vehículo a un reparto que ya salió
  // (un cliente o ticket de último momento). Quedan EN_RUTA con el chofer del
  // reparto y sus cajas se suman a las congeladas, así la recepción espera
  // también las de ellas. Todo o nada.
  agregarVentasEnRuta: async (empresaId, id, ventaIds) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["EN_RUTA"]);
      const ids = idsDeVentas(ventaIds);
      await asignarEn(conn, empresaId, r, ids, { soloDelVehiculo: true });
      await conn.query(
        `UPDATE venta_envio SET estado = 'EN_RUTA', chofer_id = COALESCE(?, chofer_id)
          WHERE venta_id = ANY(?::int[])`,
        [r.chofer_id, ids]
      );
      const [cajas] = await conn.query(
        `SELECT p.ProductoTipoCaja AS tipo_caja, SUM(vp.VentaProductoCantidad)::int AS cajas
           FROM ventaproducto vp
           JOIN producto p ON p.ProductoId = vp.ProductoId
          WHERE vp.VentaId = ANY(?::int[])
            AND vp.VentaProductoUnitario = 'C'
            AND p.ProductoTipoCaja IS NOT NULL
          GROUP BY p.ProductoTipoCaja`,
        [ids]
      );
      for (const c of cajas) {
        await conn.query(
          `INSERT INTO reparto_caja (reparto_id, tipo_caja, cajas_salida) VALUES (?, ?, ?)
           ON CONFLICT (reparto_id, tipo_caja)
           DO UPDATE SET cajas_salida = reparto_caja.cajas_salida + EXCLUDED.cajas_salida`,
          [r.id, c.tipo_caja, c.cajas]
        );
      }
      return ids.length;
    }),

  // Ruteador: cambia el chofer de un reparto que todavía no se recibió (p. ej.
  // salió sin chofer o lo reemplazaron a último momento). En ruta también
  // actualiza sus ventas, que guardan quién las llevó.
  cambiarChofer: async (empresaId, id, choferId) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["ARMADO", "EN_RUTA"]);
      const chofer = await resolverUsuarioId(conn, choferId);
      if (!chofer) throw negocio(400, "Seleccione el chofer");
      await conn.query(`UPDATE reparto SET chofer_id = ? WHERE id = ?`, [chofer, r.id]);
      if (r.estado === "EN_RUTA") {
        await conn.query(
          `UPDATE venta_envio SET chofer_id = ? WHERE reparto_id = ? AND estado = 'EN_RUTA'`,
          [chofer, r.id]
        );
      }
    }),

  deshacerSalida: async (empresaId, id) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["EN_RUTA"]);
      const [vigente] = await conn.query(
        `SELECT salida_en > now() - make_interval(mins => ?) AS ok FROM reparto WHERE id = ?`,
        [VENTANA_DESHACER_MIN, r.id]
      );
      if (!vigente[0].ok) {
        throw negocio(
          409,
          `La salida se puede deshacer solo en los primeros ${VENTANA_DESHACER_MIN} minutos. Márquelas como no entregadas en la recepción.`
        );
      }
      if ((await ventasConDevolucion(conn, r.id)).length) {
        throw negocio(409, "El reparto tiene devoluciones registradas; no se puede deshacer la salida");
      }
      const [res] = await conn.query(
        `UPDATE venta_envio SET estado = 'PENDIENTE', reparto_id = NULL, chofer_id = NULL
          WHERE reparto_id = ? AND estado = 'EN_RUTA'`,
        [r.id]
      );
      const [quedan] = await conn.query(
        `SELECT COUNT(*)::int AS n FROM venta_envio WHERE reparto_id = ?`,
        [r.id]
      );
      if (quedan[0].n) {
        throw negocio(409, "Alguna venta del reparto ya cambió de estado; no se puede deshacer");
      }
      await conn.query(`DELETE FROM reparto_caja WHERE reparto_id = ?`, [r.id]);
      await conn.query(`UPDATE reparto SET estado = 'ANULADO' WHERE id = ?`, [r.id]);
      return res.affectedRows;
    }),

  // Ruteador: registra las cajas recibidas por tipo y las ventas que volvieron
  // sin entregar. Si alguna caja no coincide con lo que salió, o hay ventas
  // no entregadas, la observación es obligatoria. Las no entregadas vuelven a
  // PENDIENTE y quedan libres para otro reparto (migración 037); sus cajas
  // no cambian el esperado porque vuelven llenas y cuentan igual.
  confirmarRecepcion: async (
    empresaId,
    id,
    usuarioId,
    { cajas, observacion, no_entregadas }
  ) =>
    enTransaccion(async (conn) => {
      const r = await lockReparto(conn, empresaId, id, ["EN_RUTA"]);
      const [esperadas] = await conn.query(
        `SELECT tipo_caja, cajas_salida FROM reparto_caja WHERE reparto_id = ?`,
        [r.id]
      );
      const recibidas = new Map();
      for (const c of Array.isArray(cajas) ? cajas : []) {
        const raw = c?.cajas_recibidas;
        const n = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
        if (!Number.isInteger(n) || n < 0) {
          throw negocio(400, `Cantidad inválida para ${c?.tipo_caja ?? "una caja"}`);
        }
        recibidas.set(String(c?.tipo_caja), n);
      }
      for (const tipo of recibidas.keys()) {
        if (!esperadas.some((e) => e.tipo_caja === tipo)) {
          throw negocio(400, `El tipo de caja ${tipo} no salió en este reparto`);
        }
      }
      let hayDiferencia = false;
      for (const e of esperadas) {
        if (!recibidas.has(e.tipo_caja)) {
          throw negocio(400, `Falta cargar las cajas recibidas de ${e.tipo_caja}`);
        }
        if (recibidas.get(e.tipo_caja) !== Number(e.cajas_salida)) hayDiferencia = true;
      }

      if (no_entregadas != null && !Array.isArray(no_entregadas)) {
        throw negocio(400, "Lista de ventas no entregadas inválida");
      }
      const noEntregadas = [
        ...new Set(
          (no_entregadas || []).map((v) => {
            const n = v === null || v === "" ? NaN : Number(v);
            if (!Number.isInteger(n) || n <= 0) {
              throw negocio(400, "Venta no entregada inválida");
            }
            return n;
          })
        ),
      ];
      if (noEntregadas.length) {
        // Mismo orden de locks que el resto: reparto (arriba) -> venta_envio.
        const [enReparto] = await conn.query(
          `SELECT venta_id FROM venta_envio
            WHERE reparto_id = ? AND venta_id = ANY(?::int[])
            FOR UPDATE`,
          [r.id, noEntregadas]
        );
        const presentes = new Set(enReparto.map((x) => Number(x.venta_id)));
        const ajena = noEntregadas.find((v) => !presentes.has(v));
        if (ajena) throw negocio(400, `La venta #${ajena} no está en este reparto`);
        // Una venta con devolución ya se entregó (y su stock y cobro cambiaron).
        const [conDev] = await ventasConDevolucion(conn, r.id, noEntregadas);
        if (conDev) {
          throw negocio(409, `La venta #${conDev} tiene una devolución registrada: no puede quedar como no entregada`);
        }
      }

      const obs = observacion ? String(observacion).trim() : "";
      if (hayDiferencia && !obs) {
        throw negocio(
          400,
          "Hay diferencias entre las cajas que salieron y las recibidas: escriba una observación"
        );
      }
      if (noEntregadas.length && !obs) {
        throw negocio(
          400,
          "Hay ventas no entregadas: escriba una observación con el motivo"
        );
      }
      for (const e of esperadas) {
        await conn.query(
          `UPDATE reparto_caja SET cajas_recibidas = ? WHERE reparto_id = ? AND tipo_caja = ?`,
          [recibidas.get(e.tipo_caja), r.id, e.tipo_caja]
        );
      }
      await conn.query(
        `UPDATE reparto
            SET estado = 'RECIBIDO', recepcion_en = now(), recepcion_por = ?,
                recepcion_observacion = ?
          WHERE id = ?`,
        [usuarioId != null ? String(usuarioId).trim() : null, obs || null, r.id]
      );
      if (noEntregadas.length) {
        await conn.query(
          `INSERT INTO reparto_venta_no_entregada (reparto_id, venta_id)
           SELECT ?, unnest(?::int[])
           ON CONFLICT DO NOTHING`,
          [r.id, noEntregadas]
        );
        await conn.query(
          `UPDATE venta_envio
              SET estado = 'PENDIENTE', reparto_id = NULL, entregado_en = NULL
            WHERE reparto_id = ? AND venta_id = ANY(?::int[])`,
          [r.id, noEntregadas]
        );
      }
      await conn.query(
        `UPDATE venta_envio SET estado = 'ENTREGADO', entregado_en = now()
          WHERE reparto_id = ?`,
        [r.id]
      );
      return { hayDiferencia, noEntregadas: noEntregadas.length };
    }),

  // Una venta que ya salió en un reparto (EN_RUTA / RECIBIDO) no se edita:
  // la hoja de carga, las cajas congeladas y lo que se cobra dejarían de
  // coincidir con lo que llevó el vehículo. Devuelve el mensaje para el
  // usuario, o null si se puede editar (sin reparto o reparto ARMADO).
  bloqueoEdicionVenta: async (ventaId) => {
    const id = Number(ventaId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const [rows] = await db.promise().query(
      `SELECT r.id, r.estado
         FROM venta_envio e
         JOIN reparto r ON r.id = e.reparto_id
        WHERE e.venta_id = ? AND r.estado IN ('EN_RUTA', 'RECIBIDO')`,
      [id]
    );
    if (!rows.length) return null;
    return `La venta #${id} ya salió en el reparto #${rows[0].id} (${rows[0].estado.replace(
      "_",
      " "
    )}): no se puede modificar`;
  },

  // Lo cobrado al confirmar una venta de envío, por forma de pago, y el
  // historial de correcciones.
  // Day's cash-up: what each vehicle collected (by payment method) over its
  // trips of that day, and the grand total. Only repartos that left count
  // (EN_RUTA: what it should bring back; RECIBIDO: its delivered sales).
  rendicionDia: async (empresaId, fecha) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || ""))) {
      throw negocio(400, "Fecha inválida (aaaa-mm-dd)");
    }
    const pe = db.promise();
    const [reps] = await pe.query(
      `${CAB_SELECT}
        WHERE r.empresa_id = ? AND r.fecha = ? AND r.estado IN ('EN_RUTA', 'RECIBIDO')
        ORDER BY fv.chapa, r.salida_en, r.id`,
      [Number(empresaId), fecha]
    );
    const porReparto = new Map(reps.map((r) => [Number(r.id), montosVacios()]));
    if (reps.length) {
      const [ventas] = await pe.query(
        "SELECT venta_id, reparto_id FROM venta_envio WHERE reparto_id = ANY(?::int[])",
        [[...porReparto.keys()]]
      );
      const repartoDe = new Map(ventas.map((v) => [Number(v.venta_id), Number(v.reparto_id)]));
      if (ventas.length) {
        const [pagos] = await pe.query(PAGOS_ENVIO_POR_VENTAS_SQL, [[...repartoDe.keys()]]);
        for (const p of pagos) {
          const m = porReparto.get(repartoDe.get(Number(p.venta_id)));
          m[METODO_POR_GRUPO[Number(p.grupo)]] += Number(p.monto);
        }
      }
    }
    const sumar = (a, b) => {
      for (const k of METODOS) a[k] += b[k];
      return a;
    };
    const vehiculos = [];
    for (const r of reps) {
      let v = vehiculos.find((x) => x.vehiculo_id === r.vehiculo_id);
      if (!v) {
        v = { vehiculo_id: r.vehiculo_id, vehiculo_chapa: r.vehiculo_chapa, salidas: [], montos: montosVacios() };
        vehiculos.push(v);
      }
      const montos = porReparto.get(Number(r.id));
      v.salidas.push({
        id: r.id,
        nro_salida: r.nro_salida,
        estado: r.estado,
        chofer_nombre: r.chofer_nombre,
        cantidad_ventas: r.cantidad_ventas,
        montos,
        total: totalDe(montos),
      });
      sumar(v.montos, montos);
    }
    for (const v of vehiculos) v.total = totalDe(v.montos);
    const montos = vehiculos.reduce((a, v) => sumar(a, v.montos), montosVacios());
    return { fecha, vehiculos, montos, total: totalDe(montos) };
  },

  getPagosEnvio: async (empresaId, repartoId, ventaId) => {
    const pe = db.promise();
    const [rep] = await pe.query(
      `SELECT estado FROM reparto WHERE id = ? AND empresa_id = ?`,
      [Number(repartoId), Number(empresaId)]
    );
    if (!rep.length) throw negocio(404, "Reparto no encontrado");
    if (rep[0].estado === "ANULADO") throw negocio(409, "El reparto está ANULADO");
    const id = await validarVentaDelReparto(pe, repartoId, ventaId);
    const [rows] = await pe.query(PAGOS_ENVIO_SQL, [id]);
    const montos = sumarPorMetodo(rows);
    const credito = await creditoDeVenta(pe, id);
    const [correcciones] = await pe.query(
      `SELECT id, TRIM(usuario_id) AS usuario_id, corregido_en, antes, despues, observacion
         FROM venta_pago_correccion WHERE venta_id = ? ORDER BY id`,
      [id]
    );
    return {
      venta_id: id,
      ...montos,
      total: totalDe(montos),
      es_credito: credito.esCredito,
      cuenta_corriente: credito.pendiente,
      cuenta_corriente_bloqueo: credito.bloqueo,
      correcciones,
    };
  },

  // El cajero redistribuye lo cobrado de una venta de envío entre efectivo,
  // POS, voucher y transferencia (p. ej. el efectivo a cobrar al entregar
  // terminó siendo transferencia). El total no cambia. Se reescriben los
  // movimientos de caja de la venta en su lugar (misma caja, fecha y usuario
  // de origen, aunque esa caja ya esté cerrada: los grupos 7-10 no cuentan en
  // el arqueo del cajero) y queda registro en venta_pago_correccion.
  // Una venta a crédito puede además pasar a cobrada (toda o en parte) si el
  // cliente terminó pagando al recibir: data.cuenta_corriente es el saldo que
  // queda (solo puede bajar); lo que baja pasa a las formas de pago, sube
  // VentaEntrega y, si no queda saldo, la venta deja de ser CR.
  corregirPagosEnvio: async (empresaId, repartoId, ventaId, usuarioId, data = {}) =>
    enTransaccion(async (conn) => {
      const nuevos = montosVacios();
      for (const m of METODOS) {
        const v = data[m];
        if (v === undefined || v === null || v === "") continue;
        const n = Number(v);
        if (!Number.isSafeInteger(n) || n < 0) throw negocio(400, `Monto de ${m} inválido`);
        nuevos[m] = n;
      }
      let ccPedida = null;
      if (data.cuenta_corriente !== undefined && data.cuenta_corriente !== null && data.cuenta_corriente !== "") {
        ccPedida = Number(data.cuenta_corriente);
        if (!Number.isSafeInteger(ccPedida) || ccPedida < 0) {
          throw negocio(400, "Monto de cuenta corriente inválido");
        }
      }

      await lockReparto(conn, empresaId, repartoId, ["ARMADO", "EN_RUTA", "RECIBIDO"]);
      const id = await validarVentaDelReparto(conn, repartoId, ventaId, { lock: true });
      const credito = await creditoDeVenta(conn, id, { lock: true });
      const ccAntes = credito.pendiente;
      const ccDespues = ccPedida ?? ccAntes;
      if (ccDespues > ccAntes) {
        throw negocio(
          400,
          `El saldo a crédito no puede subir: la venta debe Gs. ${miles(ccAntes)} en cuenta corriente`
        );
      }
      const pasaACobrado = ccAntes - ccDespues;
      if (pasaACobrado > 0 && credito.bloqueo) throw negocio(409, credito.bloqueo);
      // Deja de ser crédito solo si esta corrección cancela todo el saldo.
      const esCredito = pasaACobrado > 0 ? ccDespues > 0 : credito.esCredito;

      const [rows] = await conn.query(`${PAGOS_ENVIO_SQL} FOR UPDATE`, [id]);
      if (!rows.length && !(ccAntes > 0 && !credito.bloqueo)) {
        throw negocio(409, `La venta #${id} no tiene pagos de envío para corregir`);
      }
      const antes = sumarPorMetodo(rows);
      const cobrado = totalDe(antes);
      // Lo que pasa a cobrado se suma a lo entregado: los movimientos de caja
      // tienen que coincidir con lo entregado de la venta antes de tocarlos.
      if (pasaACobrado > 0 && cobrado !== credito.entrega) {
        throw negocio(
          409,
          "Lo cobrado en caja no coincide con lo entregado de la venta: el saldo se cobra desde Cobro de Créditos"
        );
      }
      const total = cobrado + pasaACobrado;
      if (totalDe(nuevos) !== total) {
        throw negocio(
          400,
          pasaACobrado > 0
            ? `La suma de las formas de pago debe ser Gs. ${miles(total)} (lo cobrado más lo que deja de ser crédito)`
            : `La suma de las formas de pago debe ser Gs. ${miles(total)} (lo cobrado en la venta)`
        );
      }
      if (pasaACobrado === 0 && METODOS.every((m) => nuevos[m] === antes[m])) {
        throw negocio(400, "No hay cambios en la forma de pago");
      }

      // Cada forma de pago con monto conserva, si existe, el movimiento que ya
      // tenía su grupo; las demás reusan los movimientos sobrantes y, si no
      // alcanzan, se agregan nuevos con la caja, fecha y usuario de origen.
      const destinos = METODOS.filter((m) => nuevos[m] > 0);
      const libres = [...rows];
      const asignados = new Map();
      for (const m of destinos) {
        const i = libres.findIndex((r) => Number(r.grupo) === GRUPO_POR_METODO[m]);
        if (i >= 0) asignados.set(m, libres.splice(i, 1)[0]);
      }
      for (const m of destinos) {
        if (!asignados.has(m) && libres.length) asignados.set(m, libres.shift());
      }
      // Movimientos nuevos: caja, fecha y usuario del cobro original o, si la
      // venta quedó toda a crédito, de su fila de cuenta corriente.
      const origen = rows[0] || credito.filas[0];
      for (const m of destinos) {
        const fila = asignados.get(m);
        const detalle = detallePago(m, id, esCredito);
        if (fila) {
          await conn.query(
            `UPDATE registrodiariocaja
                SET TipoGastoGrupoId = ?, RegistroDiarioCajaDetalle = ?, RegistroDiarioCajaMonto = ?
              WHERE RegistroDiarioCajaId = ?`,
            [GRUPO_POR_METODO[m], detalle, nuevos[m], fila.rdc_id]
          );
        } else {
          await conn.query(
            `INSERT INTO registrodiariocaja (
               CajaId, RegistroDiarioCajaFecha, TipoGastoId, TipoGastoGrupoId,
               RegistroDiarioCajaDetalle, RegistroDiarioCajaMonto, UsuarioId
             ) VALUES (?, ?, 2, ?, ?, ?, ?)`,
            [origen.caja_id, origen.fecha, GRUPO_POR_METODO[m], detalle, nuevos[m], origen.usuario_id]
          );
        }
      }
      for (const r of libres) {
        await conn.query(`DELETE FROM registrodiariocaja WHERE RegistroDiarioCajaId = ?`, [r.rdc_id]);
      }

      // Crédito que pasa a cobrado: baja la fila de cuenta corriente (grupo 11),
      // sube lo entregado y se ajusta el crédito (Venta.registrarPagosEnCaja):
      // sin saldo se borra; con saldo, el pago 1 es lo entregado.
      if (pasaACobrado > 0) {
        await descontarDeFilas(conn, credito.filas, pasaACobrado);
        await conn.query(`UPDATE venta SET VentaEntrega = VentaEntrega + ? WHERE VentaId = ?`, [
          pasaACobrado,
          id,
        ]);
        const [vc] = await conn.query(
          `SELECT VentaCreditoId AS vc_id FROM ventacredito WHERE VentaId = ? ORDER BY VentaCreditoId FOR UPDATE`,
          [id]
        );
        const vcIds = vc.map((x) => x.vc_id);
        if (!esCredito) {
          if (vcIds.length) {
            await conn.query(`DELETE FROM ventacreditopago WHERE VentaCreditoId = ANY(?::int[])`, [vcIds]);
            await conn.query(`DELETE FROM ventacredito WHERE VentaCreditoId = ANY(?::int[])`, [vcIds]);
          }
        } else {
          const entrega = total;
          let vcId = vcIds[0];
          if (vcId == null) {
            const [ins] = await conn.query(
              `INSERT INTO ventacredito (VentaId, VentaCreditoPagoCant) VALUES (?, 1)`,
              [id]
            );
            vcId = ins.insertId;
          }
          const [upd] = await conn.query(
            `UPDATE ventacreditopago SET VentaCreditoPagoMonto = ?
              WHERE VentaCreditoId = ? AND VentaCreditoPagoId = 1`,
            [entrega, vcId]
          );
          if (!upd.affectedRows) {
            await conn.query(
              `INSERT INTO ventacreditopago (
                 VentaCreditoId, VentaCreditoPagoId, VentaCreditoPagoFecha, VentaCreditoPagoMonto
               ) VALUES (?, 1, ?, ?)`,
              [vcId, origen.fecha, entrega]
            );
            await conn.query(
              `UPDATE ventacredito SET VentaCreditoPagoCant = 1 WHERE VentaCreditoId = ?`,
              [vcId]
            );
          }
        }
      }

      // VentaTipo con la misma prioridad que la confirmación (CR > TR > PO > CO).
      if (!esCredito) {
        const tipo = nuevos.transferencia > 0 ? "TR" : nuevos.pos > 0 ? "PO" : "CO";
        await conn.query(`UPDATE venta SET VentaTipo = ? WHERE VentaId = ?`, [tipo, id]);
      }

      // El historial guarda el saldo a crédito solo cuando cambió.
      const antesLog = pasaACobrado > 0 ? { ...antes, cuenta_corriente: ccAntes } : antes;
      const despuesLog = pasaACobrado > 0 ? { ...nuevos, cuenta_corriente: ccDespues } : nuevos;
      const usr = usuarioId == null ? null : String(usuarioId).trim() || null;
      const obs = typeof data.observacion === "string" ? data.observacion.trim() || null : null;
      await conn.query(
        `INSERT INTO venta_pago_correccion (venta_id, reparto_id, usuario_id, antes, despues, observacion)
         VALUES (?, ?, ?, ?::jsonb, ?::jsonb, ?)`,
        [id, Number(repartoId), usr, JSON.stringify(antesLog), JSON.stringify(despuesLog), obs]
      );
      return { venta_id: id, ...nuevos, total, cuenta_corriente: ccDespues };
    }),

  // Líneas de la venta (con lo ya devuelto), forma de pago y devoluciones
  // anteriores, para armar la devolución.
  getDevolucion: async (empresaId, repartoId, ventaId) => {
    const pe = db.promise();
    const [rep] = await pe.query(
      `SELECT estado FROM reparto WHERE id = ? AND empresa_id = ?`,
      [Number(repartoId), Number(empresaId)]
    );
    if (!rep.length) throw negocio(404, "Reparto no encontrado");
    if (rep[0].estado === "ANULADO") throw negocio(409, "El reparto está ANULADO");
    const id = await validarVentaDelReparto(pe, repartoId, ventaId);
    const [ven] = await pe.query(
      `SELECT Total AS venta_total, VentaEntrega AS entrega, VentaTipo AS venta_tipo
         FROM venta WHERE VentaId = ?`,
      [id]
    );
    const [pagos] = await pe.query(PAGOS_ENVIO_SQL, [id]);
    const esCredito = ven[0]?.venta_tipo === "CR";
    return {
      venta_id: id,
      reparto_estado: rep[0].estado,
      venta_total: Number(ven[0]?.venta_total ?? 0),
      es_credito: esCredito,
      pagos: {
        ...sumarPorMetodo(pagos),
        cuenta_corriente: esCredito
          ? Math.max(0, Number(ven[0].venta_total) - Number(ven[0].entrega))
          : 0,
      },
      lineas: await lineasDeVenta(pe, id),
      devoluciones: await devolucionesDeVenta(pe, id),
    };
  },

  // Registra lo que el cliente devolvió de una venta del reparto (EN_RUTA o
  // RECIBIDO): repone stock en venta.AlmacenId, descuenta el monto de la forma
  // de pago elegida y del total de la venta, y deja el registro.
  registrarDevolucion: async (empresaId, repartoId, ventaId, usuarioId, data = {}) =>
    enTransaccion(async (conn) => {
      const pedidos = Array.isArray(data.productos) ? data.productos : null;
      if (!pedidos || !pedidos.length) throw negocio(400, "Indique al menos un producto devuelto");
      const porLinea = new Map();
      for (const p of pedidos) {
        const linea = Number(p?.linea);
        const cantidad = Number(p?.cantidad);
        if (!Number.isInteger(linea) || linea <= 0) throw negocio(400, "Línea de la venta inválida");
        if (!Number.isInteger(cantidad) || cantidad <= 0) throw negocio(400, "Cantidad devuelta inválida");
        if (porLinea.has(linea)) throw negocio(400, "Producto repetido en la devolución");
        porLinea.set(linea, cantidad);
      }
      const metodo = String(data.metodo ?? "");
      if (!METODOS_DEVOLUCION.includes(metodo)) throw negocio(400, "Forma de pago a descontar inválida");
      const obs = typeof data.observacion === "string" ? data.observacion.trim() : "";
      if (!obs) throw negocio(400, "Escriba el motivo de la devolución");
      if (obs.length > 250) throw negocio(400, "El motivo no puede superar 250 caracteres");

      const r = await lockReparto(conn, empresaId, repartoId, ["EN_RUTA", "RECIBIDO"]);
      const id = await validarVentaDelReparto(conn, r.id, ventaId, { lock: true });
      const [ven] = await conn.query(
        `SELECT Total AS venta_total, VentaEntrega AS entrega, VentaTipo AS venta_tipo, AlmacenId AS almacen_id
           FROM venta WHERE VentaId = ? FOR UPDATE`,
        [id]
      );
      if (!ven.length) throw negocio(404, `Venta #${id} no encontrada`);
      const v = ven[0];
      const esCredito = v.venta_tipo === "CR";
      if (v.almacen_id == null) throw negocio(409, `La venta #${id} no tiene depósito de origen`);

      const lineas = await lineasDeVenta(conn, id);
      const items = [];
      for (const [linea, cantidad] of porLinea) {
        const l = lineas.find((x) => x.linea === linea);
        if (!l) throw negocio(400, `La línea ${linea} no es de la venta #${id}`);
        const disponible = l.cantidad - l.devuelta;
        if (cantidad > disponible) {
          throw negocio(
            400,
            `De ${l.producto_nombre ?? `producto ${l.producto_id}`} se pueden devolver como máximo ${disponible}`
          );
        }
        const montoLinea = montoDevolucion(l, cantidad);
        if (montoLinea < 0) {
          throw negocio(400, `La línea de ${l.producto_nombre ?? `producto ${l.producto_id}`} tiene total negativo: no se puede devolver`);
        }
        items.push({ l, cantidad, monto: montoLinea });
      }
      const monto = items.reduce((a, x) => a + x.monto, 0);

      // Plata: sale de la forma de pago elegida y del total de la venta.
      if (metodo === "cuenta_corriente") {
        if (!esCredito) throw negocio(400, "La venta no es a crédito: elija otra forma de pago");
        const pendiente = Number(v.venta_total) - Number(v.entrega);
        if (!Number.isFinite(pendiente) || monto > pendiente) {
          throw negocio(
            400,
            `La venta debe Gs. ${miles(Math.max(0, pendiente || 0))} en cuenta corriente; no alcanza para descontar Gs. ${miles(monto)}`
          );
        }
        const [filas] = await conn.query(`${CUENTA_CORRIENTE_SQL} FOR UPDATE`, [id]);
        await descontarDeFilas(conn, filas, monto);
        await conn.query(`UPDATE venta SET Total = Total - ? WHERE VentaId = ?`, [monto, id]);
      } else {
        const [rows] = await conn.query(`${PAGOS_ENVIO_SQL} FOR UPDATE`, [id]);
        const filas = rows.filter((x) => Number(x.grupo) === GRUPO_POR_METODO[metodo]);
        const hay = filas.reduce((a, x) => a + Number(x.monto), 0);
        if (monto > hay) {
          throw negocio(
            400,
            `La venta tiene Gs. ${miles(hay)} en ${NOMBRE_METODO[metodo]}; no alcanza para descontar Gs. ${miles(monto)}`
          );
        }
        await descontarDeFilas(conn, filas, monto);
        await conn.query(
          `UPDATE venta SET Total = Total - ?, VentaEntrega = VentaEntrega - ? WHERE VentaId = ?`,
          [monto, monto, id]
        );
        // Crédito: lo entregado al vender es el pago 1 de la cuenta corriente
        // (Venta.registrarPagosEnCaja); baja igual para que los reportes de
        // cobros no cuenten lo devuelto.
        if (esCredito && monto > 0) {
          await conn.query(
            `UPDATE ventacreditopago
                SET VentaCreditoPagoMonto = GREATEST(VentaCreditoPagoMonto - ?, 0)
              WHERE VentaCreditoPagoId = 1
                AND VentaCreditoId IN (SELECT VentaCreditoId FROM ventacredito WHERE VentaId = ?)`,
            [monto, id]
          );
        }
        // VentaTipo con la misma prioridad que la confirmación (CR > TR > PO > CO).
        if (!esCredito) {
          const quedan = sumarPorMetodo(rows);
          quedan[metodo] -= monto;
          const tipo = quedan.transferencia > 0 ? "TR" : quedan.pos > 0 ? "PO" : "CO";
          await conn.query(`UPDATE venta SET VentaTipo = ? WHERE VentaId = ?`, [tipo, id]);
        }
      }

      // Stock: vuelve al depósito de donde salió la venta.
      for (const x of items) {
        await reponerStock(conn, x.l.producto_id, x.l.unidad, x.cantidad, Number(v.almacen_id));
      }

      const usr = usuarioId == null ? null : String(usuarioId).trim() || null;
      const [ins] = await conn.query(
        `INSERT INTO venta_devolucion (venta_id, reparto_id, usuario_id, metodo, monto, almacen_id, observacion)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [id, r.id, usr, metodo, monto, Number(v.almacen_id), obs]
      );
      const devolucionId = Number(ins[0].id);
      for (const x of items) {
        await conn.query(
          `INSERT INTO venta_devolucion_producto
             (devolucion_id, venta_producto_id, producto_id, unidad, cantidad, monto)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [devolucionId, x.l.linea, x.l.producto_id, x.l.unidad, x.cantidad, x.monto]
        );
      }
      return { devolucion_id: devolucionId, venta_id: id, monto, metodo };
    }),
};

module.exports = Reparto;
