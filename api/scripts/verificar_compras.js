// Tests for compras: changing the proveedor of a finished compra (model and
// API permission).
//
//   node scripts/verificar_compras.js
//
// NO RISK TO THE DATA: everything runs inside ONE transaction that is rolled
// back at the end. It creates a synthetic compra, uses it and discards it.
// Exits with code 1 if any test fails.
require("dotenv").config();
const assert = require("assert");
const db = require("../config/db");

(async () => {
  const outer = await db.promise().getConnection();
  await outer.query("BEGIN");

  // Every database access goes through the outer connection (promise API and
  // the callback API of the older models), so nothing escapes the rollback.
  const pe = db.promise();
  pe.query = (s, p) => outer.query(s, p);
  db.query = (sql, paramsOrCb, maybeCb) => {
    const cb = typeof paramsOrCb === "function" ? paramsOrCb : maybeCb;
    const params = typeof paramsOrCb === "function" ? [] : paramsOrCb || [];
    outer.query(sql, params).then(
      ([r]) => cb && cb(null, r),
      (err) => cb && cb(err)
    );
  };

  const Compra = require("../models/compra.model");
  const PerfilMenu = require("../models/perfilmenu.model");
  const compraRoutes = require("../routes/compra.routes");

  const q = async (s, p) => (await outer.query(s, p))[0];
  let ok = 0;
  let fallos = 0;
  const t = async (name, fn) => {
    try {
      await fn();
      ok++;
      console.log("  OK    ", name);
    } catch (e) {
      fallos++;
      console.log("  FALLA ", name, "\n        ", e.message);
    }
  };
  const expectErr = async (p, status, re) => {
    try {
      await p;
    } catch (e) {
      assert.strictEqual(e.status, status, JSON.stringify(e) + " " + (e.stack || ""));
      if (re) assert.match(e.message, re);
      return e;
    }
    assert.fail("esperaba error " + status);
  };
  const fakeRes = () => {
    const res = {
      statusCode: 200,
      status(s) {
        res.statusCode = s;
        return res;
      },
      json() {
        return res;
      },
    };
    return res;
  };
  // Runs the route-level middlewares of /api/compras (not the final handler)
  // and tells whether they let the request through.
  const pasaPermiso = async (method, path, user) => {
    const layer = compraRoutes.stack.find(
      (l) => l.route && l.route.path === path && l.route.methods[method]
    );
    assert(layer, `ruta ${method} ${path} no existe`);
    const res = fakeRes();
    for (const mw of layer.route.stack.slice(0, -1)) {
      let siguio = false;
      await mw.handle({ user, params: {} }, res, () => {
        siguio = true;
      });
      if (!siguio) return { pasa: false, status: res.statusCode };
    }
    return { pasa: true, status: res.statusCode };
  };

  try {
    const EMP = 1;
    const provs = await q("SELECT ProveedorId AS id, ProveedorNombre AS nombre FROM proveedor ORDER BY ProveedorId LIMIT 2");
    assert(provs.length === 2, "hacen falta 2 proveedores");
    const [pA, pB] = provs;
    const usu = (await q("SELECT usuarioid AS id FROM usuario LIMIT 1"))[0].id;
    const prod = (await q("SELECT ProductoId AS id FROM producto WHERE EmpresaId=? LIMIT 1", [EMP]))[0].id;
    const alm = (await q("SELECT AlmacenId AS id FROM almacen LIMIT 1"))[0].id;
    const compraId = (
      await q(
        `INSERT INTO compra (CompraFecha, ProveedorId, UsuarioId, CompraFactura, CompraTipo, CompraPagoCompleto, CompraEntrega, EmpresaId)
         VALUES (now(), ?, ?, 987654, 'CR', 'N', 3000, ?)
         RETURNING compraid AS id`,
        [pA.id, usu, EMP]
      )
    )[0].id;
    await q(
      `INSERT INTO compraproducto (CompraId, CompraProductoId, ProductoId, CompraProductoCantidad, CompraProductoCantidadUnidad, CompraProductoBonificacion, CompraProductoPrecio, AlmacenOrigenId)
       VALUES (?, 1, ?, 2, 'U', 0, 5000, ?)`,
      [compraId, prod, alm]
    );

    await t("cambiar proveedor: valida proveedor y compra", async () => {
      await expectErr(Compra.cambiarProveedor(compraId, null, EMP), 400, /proveedor/i);
      await expectErr(Compra.cambiarProveedor(compraId, 999999999, EMP), 400, /Proveedor inexistente/);
      await expectErr(Compra.cambiarProveedor(compraId, pB.id, 2), 404);
      await expectErr(Compra.cambiarProveedor(999999999, pB.id, EMP), 404);
      const c = await q("SELECT ProveedorId AS p FROM compra WHERE CompraId=?", [compraId]);
      assert.strictEqual(c[0].p, pA.id);
    });

    await t("cambiar proveedor: cambia solo el proveedor (productos, total y pagos quedan igual)", async () => {
      const r = await Compra.cambiarProveedor(compraId, pB.id, EMP);
      assert.strictEqual(r.ProveedorId, pB.id);
      assert.strictEqual(r.ProveedorNombre, pB.nombre);
      assert.strictEqual(Number(r.Total), 10000);
      const c = await q("SELECT ProveedorId AS p, CompraEntrega AS e, CompraFactura AS f, CompraTipo AS t FROM compra WHERE CompraId=?", [compraId]);
      assert.deepStrictEqual([c[0].p, Number(c[0].e), Number(c[0].f), c[0].t.trim()], [pB.id, 3000, 987654, "CR"]);
      const n = await q("SELECT COUNT(*)::int AS n FROM compraproducto WHERE CompraId=?", [compraId]);
      assert.strictEqual(n[0].n, 1);
    });

    const permisosOriginal = PerfilMenu.getPermisosByUsuarioId;
    const PERMISOS = {
      editor: { COMPRAS: { crear: false, editar: true, eliminar: false, leer: true } },
      lector: { COMPRAS: { crear: false, editar: false, eliminar: false, leer: true } },
    };
    PerfilMenu.getPermisosByUsuarioId = async (id) => PERMISOS[String(id).trim()] || {};
    try {
      await t("cambiar proveedor: solo con permiso de editar compras", async () => {
        const path = "/:id/proveedor";
        assert.strictEqual((await pasaPermiso("patch", path, { id: "editor", isAdmin: "N" })).pasa, true);
        assert.strictEqual((await pasaPermiso("patch", path, { id: "nada", isAdmin: "S" })).pasa, true);
        assert.strictEqual((await pasaPermiso("patch", path, { id: "lector", isAdmin: "N" })).status, 403);
        assert.strictEqual((await pasaPermiso("patch", path, undefined)).status, 401);
      });
    } finally {
      PerfilMenu.getPermisosByUsuarioId = permisosOriginal;
    }
  } catch (e) {
    fallos++;
    console.error("ERROR:", e);
  } finally {
    await outer.query("ROLLBACK");
    outer.release();
    console.log(`\n${ok} OK, ${fallos} FALLA(S) — transacción revertida, no quedó nada escrito`);
    process.exitCode = fallos ? 1 : 0;
    setTimeout(() => process.exit(), 100);
  }
})();
