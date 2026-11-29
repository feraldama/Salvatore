// Cierra (pasa a ENTREGADO) las ventas de envío que quedaron PENDIENTE desde
// antes de que existieran los repartos. Solo toca las que no están en ningún
// reparto y cuya fecha de venta es ANTERIOR a la fecha de corte; las del día
// del corte en adelante siguen pendientes.
//
//   node scripts/cerrar_envios_pendientes.js 2026-11-27            simula
//   node scripts/cerrar_envios_pendientes.js 2026-11-27 --aplicar  cierra
//   ... --empresa 1                                                solo esa empresa
//
// Usa la base de api/.env (DB_NAME). Las cerradas quedan con entregado_en
// NULL, para distinguirlas de las entregadas por una recepción.
require("dotenv").config();
const db = require("../config/db");
const Reparto = require("../models/reparto.model");

(async () => {
  const args = process.argv.slice(2);
  const antes = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
  const aplicar = args.includes("--aplicar");
  const iEmp = args.indexOf("--empresa");
  const empresaId = iEmp >= 0 ? Number(args[iEmp + 1]) : undefined;
  if (!antes) {
    console.error("Uso: node scripts/cerrar_envios_pendientes.js aaaa-mm-dd [--aplicar] [--empresa N]");
    process.exit(2);
  }
  try {
    const r = await Reparto.cerrarPendientesViejos({ antes, empresaId, aplicar });
    console.log(`Base: ${process.env.DB_NAME} · ventas anteriores al ${antes}${empresaId ? ` · empresa ${empresaId}` : ""}`);
    for (const x of r.porVehiculo) {
      console.log(`  ${x.chapa.padEnd(10)} ${String(x.cantidad).padStart(6)}  (${x.desde} a ${x.hasta})`);
    }
    console.log(
      r.aplicado
        ? `Cerradas: ${r.cantidad} venta(s) de envío.`
        : `Se cerrarían ${r.cantidad} venta(s) de envío. Agregue --aplicar para hacerlo.`
    );
    process.exitCode = 0;
  } catch (e) {
    console.error("ERROR:", e.message || e);
    process.exitCode = 1;
  } finally {
    db.end?.();
    setTimeout(() => process.exit(), 100);
  }
})();
