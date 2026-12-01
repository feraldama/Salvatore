-- ============================================================
-- MIGRACIÓN 041: El RUTEADOR también corrige la forma de pago
-- ============================================================
-- Decisión del cliente: en la recepción del reparto (tablet, usuario
-- CONTROL) el ruteador corrige la forma de pago de una venta de envío
-- cuando el cliente pagó distinto de lo cargado, sin tener que avisar
-- a un cajero.
--   CORREGIRCOBROENVIO -> leer, editar (migración 038)
-- Se aplica al perfil RUTEADOR de la distribuidora (empresa 1, migración 036).
-- El CAJERO conserva el permiso (migración 039).
--
-- Idempotente: se puede correr varias veces sin romper.
-- ============================================================

BEGIN;

INSERT INTO perfilmenu (PerfilId, MenuId, puedeCrear, puedeEditar, puedeEliminar, puedeLeer)
SELECT p.PerfilId, 'CORREGIRCOBROENVIO', 0, 1, 0, 1
  FROM perfil p
 WHERE p.PerfilDescripcion = 'RUTEADOR'
   AND p.EmpresaId = 1
ON CONFLICT (PerfilId, MenuId) DO UPDATE
   SET puedeEditar = 1,
       puedeLeer   = 1;

COMMIT;

-- ============================================================
-- VERIFICACIÓN
-- SELECT p.PerfilDescripcion, pm.* FROM perfilmenu pm
--   JOIN perfil p ON p.PerfilId = pm.PerfilId
--  WHERE pm.MenuId = 'CORREGIRCOBROENVIO';
-- ============================================================
