# Devolución parcial en la recepción del reparto
Objetivo: registrar productos que el cliente devuelve al recibir un envío: repone stock y descuenta la plata, ligado a venta y reparto.
Rama: feat/repartos-devolucion-parcial · Entrega: ask-on-risk · Tests: sin runner; verificación funcional con script sobre copia local de la BD (nunca la base real).

## Specs
- S1. Pedido del usuario (verbatim): "me dice que un cliente descontó un producto al recibir las mercaderias, o sea que devolvió un producto y hay que descontar la plata y volver el stock".
- S2. Opción elegida (verbatim): "Devolución en recepción": "En «Llegan (recepción)», por cada venta se marca qué producto y cuántos devolvió el cliente. Repone el stock en el depósito, descuenta el monto de lo que el chofer tiene que traer (y del «Cobrado hoy») y queda registrada ligada a la venta y al reparto. La venta original no se modifica. Es desarrollo nuevo con migración."
- S3. Stock: vuelve a `venta.AlmacenId`, en la unidad de la línea (C: suma cajas; U: `sumarUnidades`). No se puede devolver más de lo vendido menos lo ya devuelto.
- S4. Monto: prorrateado desde `VentaProductoPrecioTotal` (cantidad devuelta / cantidad de la línea, redondeado). Se descuenta de una forma de pago elegida (efectivo/POS/voucher/transferencia: baja la fila de caja grupo 7-10 y `VentaEntrega`; cuenta corriente en ventas CR: baja la fila grupo 11 si existe, limitado a la deuda pendiente). `venta.Total` baja en el mismo monto (suposición técnica: mantiene Total = pagos y la deuda de crédito correcta). Las líneas de `ventaproducto` NO se modifican ("la venta original no se modifica").
- S5. Disponible con el reparto EN_RUTA (pantalla de recepción) o RECIBIDO (detalle del reparto en oficina), solo para ventas entregadas en ese reparto. Permiso: CONTROLREPARTOS o CORREGIRCOBROENVIO (editar). Motivo obligatorio.
- S6. El cobrado (tarjeta de recepción, "Cobrado hoy", detalle) refleja el monto descontado; queda historial de devoluciones por venta.

## Tasks
- [x] T1 [S3-S6] API: migración 040 (tablas venta_devolucion + venta_devolucion_producto), modelo + rutas GET/POST /repartos/:id/ventas/:ventaId/devolucion; bloqueos en deshacerSalida y no_entregadas; getById suma devoluciones/devuelto por venta. Ruta: inline. Riesgo: item 1 (modifica venta.Total y filas de caja existentes) → verificador independiente.
- [x] T2 [S2, S5, S6] Client: DevolucionModal.tsx usado en recepción (ControlRepartosPage) y en detalle del reparto (RepartosPage), servicio y manual (subsección en punto 10). Ruta: inline. tsc + eslint OK.
- [x] T3 [S1-S6] Verificación funcional sobre copia local de la BD + verificador independiente: S1-S6 PASS, sin bloqueos.

## Log
- L1 (01/12/2026) Pedido original: "me dice que un cliente descontó un producto al recibir las mercaderias, o sea que devolvió un producto y hay que descontar la plata y volver el stock"
- L2 (01/12/2026) Usuario eligió "Devolución en recepción (Recomendado)".
- L3 Mapa (explorer): caja ligada a venta por "N°: <id>" en el detalle (VARCHAR 50); envío no toca CajaMonto; rendicionDia suma filas grupo 7-10; corregirPagosEnvio es el patrón a reusar; borrar venta está bloqueado en repartos EN_RUTA/RECIBIDO; reportes sobre ventaproducto seguirán mostrando cantidades originales.
- L4 (01/12/2026) Verificación funcional en salvatore_devtest (copia de salvatore; reparto ARMADO #196 puesto EN_RUTA en la copia): prueba.js 24/24 PASS (validaciones, prorrateo, Total/VentaEntrega/efectivo, stock producto+depósito, ventaproducto intacto, Cobrado del día, detalle, historial, línea completa suma exacto, bloqueos recepción/deshacer); credito.js 5/5 PASS (cuenta corriente: baja Total y fila 11, no VentaEntrega, rechaza > deuda); unidad.js: 12c+4u + 6u = 13c+0u en producto y depósito. Migración re-ejecutada: idempotente.
- L5 Bug encontrado y corregido en la prueba: db.js renombra el alias `total` (columna venta.Total) a `Total` → deuda NaN y el chequeo de deuda pasaba siempre. Alias cambiado a `venta_total` + rechazo si la deuda no es finita.
- L6 Pendiente: prueba en navegador (falta usuario para Playwright).
- L7 (01/12/2026) Verificador independiente: S1-S6 PASS, sin bloqueos. Notas aplicadas: crédito con devolución desde contado baja también ventacreditopago pago 1 (credito_efectivo.js 4/4 PASS: 579000 -> 525500, VentaEntrega = pago 1, deuda igual, sigue CR); línea con total negativo -> mensaje claro; nombre de producto escapado en el Swal. Notas aceptadas sin cambio: una devolución descuenta de una sola forma de pago; posible deadlock entre devoluciones simultáneas (Postgres aborta una, se reintenta); carrera teórica con cobro de crédito. Regresión en copia limpia: prueba.js y credito.js TODO OK. Migración 040 aplicada en la base local (migrar.sh).
- L8 (01/12/2026) Usuario: "cuando termine subilo al servidor".
