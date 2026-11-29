Objective: make the ruteador's tablet flow (salida por vehículo) easier: load summary, backlog cleanup, move sales between vehicles, grouping/search, cobro summary at reception.
Branch: feat/repartos-tablet · Delivery: ask-on-risk · Test runner: `node api/scripts/verificar_repartos.js` (rolled-back transaction) + `pnpm exec tsc -b` and eslint in client.

## Specs

- **S0 — Salida directa por vehículo (done).** "quiere ver los vehiculos como pestañas y que ya aparezcan las ventas asignadas a ese vehiculo, y el ruteador solo selecciona ya las ventas que van a salir en ese viaje, por que al vender ya se asignan los vehiculos a cada venta". Decisions: tablet del ruteador; sale directo (one step → EN_RUTA); filtro de fechas.
- **S1 — Resumen de carga y hoja de carga.** While marking sales, show live the products to load and crates per type of the marked sales; after confirming, offer to print the hoja de carga (reuse `imprimirHojaDeCarga`).
- **S2 — Cerrar pendientes viejos.** "ahora para desarrollo la fecha de corte vaoms a dejar 27/11/2026, luego en producción veoms que fecha dejamos". Envío sales PENDIENTE without reparto with VentaFecha before the cut date → ENTREGADO. Cut date is a parameter (not a migration), dry-run by default. After that the tablet shows all pending (no 7-day default) and highlights late ones.
- **S3 — Mover venta a otro vehículo** from the tablet tab (reuses `PATCH /venta/envios/:ventaId/vehiculo`).
- **S4 — Agrupar por cliente** with one tap to mark all sales of a client.
- **S5 — Buscador** by cliente or N° de venta inside the tab.
- **S6 — Choferes**: warn in the tab when the vehicle has no active chofer assigned in Flota (data fix is the client's).
- **S7 — Rendición de cobros en la recepción**: per delivered sale show how it was paid; show the cash the chofer has to hand in; correcting the payment method from there for users with CORREGIRCOBROENVIO (existing correction, same rules).
- **S8 — Deshacer salida.** "haz el 1, 2 y 3" → (1) undo a mistaken salida from the tablet within ~15 minutes and before reception: reparto ANULADO, its sales back to PENDIENTE in their vehicle.
- **S9 — Aviso de reparto en ruta.** (2) warn in the vehicle tab (and in the confirmation) when that vehicle has an EN_RUTA reparto not yet received; warn only, do not block.
- **S10 — Recargar si falla la salida.** (3) when salida is rejected, reload the list right away so unavailable sales get unmarked.

## Tasks

- [x] T0 — S0 salida directa · inline · 67231dc
- [x] T1 — S2 script de cierre + tablet sin filtro por defecto, atrasadas resaltadas · inline · 88d384d
- [x] T2 — S1 resumen de carga (endpoint) + imprimir hoja de carga tras salir · inline · a35e4e2
- [x] T3 — S3,S4,S5,S6 tablet: mover de vehículo, agrupar, buscar, aviso chofer · inline · a35e4e2 (same component as T2, one commit)
- [x] T4 — S7 cobros en la recepción · inline · a5b9125
- [x] T5 — manual actualizado · inline · c35e2ab
- [x] T6 — S8,S9,S10 deshacer salida, aviso en ruta, recarga al fallar + manual · inline · commit "feat(repartos): deshacer salida, aviso de vehículo en ruta…"

## Log

- L1 (2026-11-29, user): "haz todos, ahora para desarrollo la fecha de corte vaoms a dejar 27/11/2026, luego en producción veoms que fecha dejamos" (refers to the 7 proposed improvements: resumen de carga/hoja de carga, cerrar pendientes viejos, mover de vehículo, agrupar por cliente, buscador, choferes, rendición de cobros).
- L2: route decision — all inline (one coherent tablet page + small backend; no writer trigger). Cut date interpreted as: sales dated before 27/11/2026 are closed; 27/11 onward stay pending. S7 ruteador perfil does not get CORREGIRCOBROENVIO automatically (business decision for the client; one checkbox in Perfiles).
- L3 (2026-11-29, evidence): `node scripts/verificar_repartos.js` 36 OK / 0 FALLA (new: salida directa x2, permisos /carga y /salida-directa, cierre por fecha de corte, resumen de carga, cobro por venta en el detalle). Client `tsc -b` + eslint clean. End-to-end on a disposable copy of today's dump (dropped after): grouping (5 multi-sale clients), Para cargar, search "Sin resultados", Mover to another vehicle, salida + hoja de carga popup, recepción cobro + rendición, correction refreshes rendición keeping crate count. Dev DB `salvatore`: cut applied, 3035 envíos closed (sales before 2026-11-27); 113 remain pending.
- L4: pending for production — choose cut date and run `node scripts/cerrar_envios_pendientes.js <aaaa-mm-dd>` (simulate) then `--aplicar` on the server; decide whether RUTEADOR gets CORREGIRCOBROENVIO. Push/PR not done (user decision).
- L5 (2026-11-29, user): "analiza lo desarrollado y propon mejoras si corresponde" → 6 proposals; then "haz el 1, 2 y 3".
- L6 (evidence): undo window 15 min enforced server-side (`salida_en > now() - 15 min`), also for office-armado repartos (they end ANULADO; office re-arms). venta_envio.chofer_id reset to NULL (only salida sets it). Item 3 was partly already in place (saving→false re-ran cargar); now reloads before showing the error and drops the redundant "Actualice la lista". RED: 4 FALLA without model/route change; GREEN 38 OK. tsc + eslint clean. E2E on disposable copy (dropped): rejected salida unmarks the gone sale; warning in tab and confirmation; Deshacer salida → reparto ANULADO, venta PENDIENTE without chofer; button hidden at 20 min.
