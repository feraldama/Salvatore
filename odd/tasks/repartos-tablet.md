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

## Tasks

- [x] T0 — S0 salida directa · inline · 67231dc
- [ ] T1 — S2 script de cierre + tablet sin filtro por defecto, atrasadas resaltadas · inline
- [ ] T2 — S1 resumen de carga (endpoint) + imprimir hoja de carga tras salir · inline
- [ ] T3 — S3,S4,S5,S6 tablet: mover de vehículo, agrupar, buscar, aviso chofer · inline
- [ ] T4 — S7 cobros en la recepción · inline
- [ ] T5 — manual actualizado · inline

## Log

- L1 (2026-11-29, user): "haz todos, ahora para desarrollo la fecha de corte vaoms a dejar 27/11/2026, luego en producción veoms que fecha dejamos" (refers to the 7 proposed improvements: resumen de carga/hoja de carga, cerrar pendientes viejos, mover de vehículo, agrupar por cliente, buscador, choferes, rendición de cobros).
- L2: route decision — all inline (one coherent tablet page + small backend; no writer trigger). Cut date interpreted as: sales dated before 27/11/2026 are closed; 27/11 onward stay pending. S7 ruteador perfil does not get CORREGIRCOBROENVIO automatically (business decision for the client; one checkbox in Perfiles).
