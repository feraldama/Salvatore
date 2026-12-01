// Cierra (pasa a RECIBIDO) los repartos que quedaron EN_RUTA desde antes de
// que el cliente empezara a usar la recepción. Solo toca los repartos cuya
// fecha es ANTERIOR a la fecha de corte; los del día del corte en adelante
// siguen en ruta.
//
//   node scripts/cerrar_repartos_en_ruta.js 2026-12-01            simula
//   node scripts/cerrar_repartos_en_ruta.js 2026-12-01 --aplicar  cierra
//   ... --empresa 1                                               solo esa empresa
//
// Cada reparto se cierra con la misma recepción de la tablet
// (Reparto.confirmarRecepcion): cajas recibidas = cajas que salieron (sin
// diferencia), todas sus ventas ENTREGADO, y una observación que deja
// constancia del cierre administrativo. recepcion_por queda NULL.
// Usa la base de api/.env (DB_NAME).
require("dotenv").config();
const db = require("../config/db");
const Reparto = require("../models/reparto.model");

const fmt = (iso) => String(iso).slice(0, 10).split("-").reverse().join("/");

(async () => {
  const args = process.argv.slice(2);
  const antes = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
  const aplicar = args.includes("--aplicar");
  const iEmp = args.indexOf("--empresa");
  const empresaId = iEmp >= 0 ? Number(args[iEmp + 1]) : undefined;
  if (!antes) {
    console.error("Uso: node scripts/cerrar_repartos_en_ruta.js aaaa-mm-dd [--aplicar] [--empresa N]");
    process.exit(2);
  }
  try {
    const params = [antes];
    let filtro = "";
    if (empresaId != null) {
      filtro = " AND r.empresa_id = ?";
      params.push(empresaId);
    }
    const [repartos] = await db.promise().query(
      `SELECT r.id, r.empresa_id, r.fecha::text AS fecha, r.salida_en::text AS salida_en,
              fv.chapa, TRIM(r.chofer_id) AS chofer_id,
              (SELECT COUNT(*)::int FROM venta_envio e WHERE e.reparto_id = r.id) AS ventas
         FROM reparto r
         JOIN flota_vehiculo fv ON fv.id = r.vehiculo_id
        WHERE r.estado = 'EN_RUTA' AND r.fecha < ?::date${filtro}
        ORDER BY r.fecha, r.id`,
      params
    );
    console.log(
      `Base: ${process.env.DB_NAME} · repartos EN RUTA anteriores al ${fmt(antes)}${empresaId ? ` · empresa ${empresaId}` : ""}`
    );
    for (const r of repartos) {
      console.log(
        `  #${String(r.id).padEnd(5)} ${fmt(r.fecha)}  ${String(r.chapa).padEnd(10)} ${String(r.ventas).padStart(3)} venta(s)  salió ${String(r.salida_en ?? "").slice(0, 16)}`
      );
    }
    if (!aplicar) {
      console.log(`Se cerrarían ${repartos.length} reparto(s). Agregue --aplicar para hacerlo.`);
      return;
    }

    const observacion = `Cierre administrativo: reparto anterior al inicio de uso de la recepción (${fmt(antes)})`;
    let ok = 0;
    for (const r of repartos) {
      try {
        const [cajas] = await db.promise().query(
          `SELECT tipo_caja, cajas_salida FROM reparto_caja WHERE reparto_id = ?`,
          [r.id]
        );
        await Reparto.confirmarRecepcion(r.empresa_id, r.id, null, {
          cajas: cajas.map((c) => ({ tipo_caja: c.tipo_caja, cajas_recibidas: Number(c.cajas_salida) })),
          observacion,
          no_entregadas: [],
        });
        ok++;
        console.log(`  cerrado #${r.id}`);
      } catch (e) {
        console.error(`  ERROR en #${r.id}: ${e.message || e}`);
        process.exitCode = 1;
      }
    }
    console.log(`Cerrados: ${ok} de ${repartos.length} reparto(s).`);
  } catch (e) {
    console.error("ERROR:", e.message || e);
    process.exitCode = 1;
  } finally {
    db.end?.();
    setTimeout(() => process.exit(), 100);
  }
})();
