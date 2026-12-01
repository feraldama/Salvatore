-- ============================================================
-- MIGRACIÓN 040: Devolución parcial de una venta de envío al entregarla
-- ============================================================
-- Caso: el chofer entrega un pedido y el cliente devuelve parte de un
-- producto (p. ej. 2 de las 10 cajas). Desde la recepción del reparto (o el
-- detalle del reparto ya recibido) se registra qué volvió:
--   * el stock vuelve al depósito de la venta (venta.AlmacenId);
--   * el monto (prorrateado del total de la línea) se descuenta de una forma
--     de pago de la venta (movimiento de caja de los grupos 7-10, o la cuenta
--     corriente si es a crédito) y del total de la venta, así el chofer trae
--     menos plata y el "Cobrado hoy" lo refleja.
-- Las líneas de ventaproducto NO se modifican: la venta original queda como
-- se vendió y lo devuelto queda acá.
--
-- Idempotente: se puede correr varias veces sin romper.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS venta_devolucion (
  id           SERIAL      PRIMARY KEY,
  venta_id     INTEGER     NOT NULL REFERENCES venta(ventaid) ON DELETE CASCADE,
  reparto_id   INTEGER     REFERENCES reparto(id) ON DELETE SET NULL,
  usuario_id   VARCHAR(50),
  creado_en    TIMESTAMP   NOT NULL DEFAULT now(),
  -- efectivo | pos | voucher | transferencia | cuenta_corriente
  metodo       VARCHAR(20) NOT NULL,
  monto        BIGINT      NOT NULL CHECK (monto >= 0),
  almacen_id   INTEGER,
  observacion  TEXT        NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_venta_devolucion_venta
  ON venta_devolucion(venta_id);

CREATE TABLE IF NOT EXISTS venta_devolucion_producto (
  id                SERIAL     PRIMARY KEY,
  devolucion_id     INTEGER    NOT NULL REFERENCES venta_devolucion(id) ON DELETE CASCADE,
  -- Línea de la venta devuelta (ventaproducto.VentaProductoId de esa venta).
  venta_producto_id SMALLINT   NOT NULL,
  producto_id       INTEGER    NOT NULL,
  unidad            VARCHAR(1) NOT NULL CHECK (unidad IN ('C', 'U')),
  cantidad          INTEGER    NOT NULL CHECK (cantidad > 0),
  monto             BIGINT     NOT NULL CHECK (monto >= 0)
);

CREATE INDEX IF NOT EXISTS idx_venta_devolucion_producto_dev
  ON venta_devolucion_producto(devolucion_id);

COMMIT;

-- ============================================================
-- VERIFICACIÓN
-- SELECT d.*, p.* FROM venta_devolucion d
--   JOIN venta_devolucion_producto p ON p.devolucion_id = d.id
--  ORDER BY d.creado_en DESC LIMIT 20;
-- ============================================================
