const express = require('express');
const router = express.Router();
const { get, all, run } = require('../db/database');
const { authMiddleware, requireRol } = require('../middleware/auth');

// ═══════════════════════════════════════════════════════════════════════════
// VENTAS / FACTURAS
// ═══════════════════════════════════════════════════════════════════════════
router.get('/facturas', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { desde, hasta, cliente_id } = req.query;
  let sql = `SELECT f.*,c.nombre as cliente_nombre,u.nombre as cajero FROM facturas f 
    LEFT JOIN clientes c ON f.cliente_id=c.id LEFT JOIN usuarios u ON f.usuario_id=u.id
    WHERE f.sucursal_id=?`;
  const params = [sucursal_id];
  if (desde) { sql += ` AND date(f.fecha)>=?`; params.push(desde); }
  if (hasta) { sql += ` AND date(f.fecha)<=?`; params.push(hasta); }
  if (cliente_id) { sql += ` AND f.cliente_id=?`; params.push(cliente_id); }
  sql += ` ORDER BY f.fecha DESC LIMIT 500`;
  const facturas = all(sql, params);
  facturas.forEach(f => { f.detalle = all('SELECT fd.*,p.nombre,p.codigo FROM factura_detalle fd JOIN productos p ON fd.producto_id=p.id WHERE fd.factura_id=?', [f.id]); });
  res.json(facturas);
});

router.get('/facturas/:id', authMiddleware, (req, res) => {
  const f = get('SELECT f.*,c.nombre as cliente_nombre,c.rtn as cliente_rtn,c.direccion as cliente_direccion FROM facturas f LEFT JOIN clientes c ON f.cliente_id=c.id WHERE f.id=?', [req.params.id]);
  if (!f) return res.status(404).json({ error: 'Factura no encontrada' });
  f.detalle = all('SELECT fd.*,p.nombre,p.codigo FROM factura_detalle fd JOIN productos p ON fd.producto_id=p.id WHERE fd.factura_id=?', [f.id]);
  res.json(f);
});

router.post('/facturas', authMiddleware, (req, res) => {
  try {
    const sucursal_id = req.user.sucursal_id || 1;
    const { cliente_id, items, subtotal, descuento, importe_gravado, importe_exento, importe_exonerado, isv15, isv18, total, exonerado, orden_compra_exenta, constancia_registro, identificativo_sag } = req.body;
    
    const cfg = get('SELECT * FROM configuracion WHERE sucursal_id=?', [sucursal_id]);
    const cont = get('SELECT next_invoice FROM contadores WHERE sucursal_id=?', [sucursal_id]);
    const num = String(cont?.next_invoice || 1).padStart(8, '0');
    const numero_factura = `${cfg?.serie_factura || '002-001-01'}-${num}`;

    run(`INSERT INTO facturas (numero_factura,sucursal_id,cliente_id,usuario_id,subtotal,descuento,importe_gravado,importe_exento,importe_exonerado,isv15,isv18,total,exonerado,orden_compra_exenta,constancia_registro,identificativo_sag)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [numero_factura, sucursal_id, cliente_id||1, req.user.id, subtotal, descuento, importe_gravado, importe_exento, importe_exonerado||0, isv15, isv18||0, total, exonerado?1:0, orden_compra_exenta, constancia_registro, identificativo_sag]);

    const fid = get('SELECT last_insert_rowid() as id').id;
    run('UPDATE contadores SET next_invoice=next_invoice+1 WHERE sucursal_id=?', [sucursal_id]);

    // Insertar detalle y descontar stock
    items.forEach(item => {
      run('INSERT INTO factura_detalle (factura_id,producto_id,cantidad,precio_unitario,subtotal) VALUES (?,?,?,?,?)',
        [fid, item.id, item.cantidad, item.precio, item.precio * item.cantidad]);
      
      // Kardex
      let ss = get('SELECT stock FROM stock_sucursal WHERE producto_id=? AND sucursal_id=?', [item.id, sucursal_id]);
      if (!ss) { run('INSERT OR IGNORE INTO stock_sucursal (producto_id,sucursal_id,stock) VALUES (?,?,0)', [item.id, sucursal_id]); ss = { stock: 0 }; }
      const nuevo_stock = Math.max(0, (ss.stock || 0) - item.cantidad);
      run('UPDATE stock_sucursal SET stock=? WHERE producto_id=? AND sucursal_id=?', [nuevo_stock, item.id, sucursal_id]);
      run('INSERT INTO kardex (producto_id,sucursal_id,tipo,referencia_tipo,referencia_id,cantidad,costo_unitario,saldo_anterior,saldo_nuevo,usuario_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [item.id, sucursal_id, 'venta', 'factura', fid, -item.cantidad, item.precio, ss.stock||0, nuevo_stock, req.user.id]);
    });

    const factura = get('SELECT f.*,c.nombre as cliente_nombre,c.rtn as cliente_rtn,c.direccion as cliente_direccion FROM facturas f LEFT JOIN clientes c ON f.cliente_id=c.id WHERE f.id=?', [fid]);
    factura.detalle = all('SELECT fd.*,p.nombre,p.codigo FROM factura_detalle fd JOIN productos p ON fd.producto_id=p.id WHERE fd.factura_id=?', [fid]);
    factura.config = cfg;
    res.json({ ok: true, factura });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.put('/facturas/:id/anular', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  run('UPDATE facturas SET estado=? WHERE id=?', ['anulada', req.params.id]);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════════════════
// COMPRAS
// ═══════════════════════════════════════════════════════════════════════════
router.get('/compras', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const compras = all('SELECT c.*,p.nombre as proveedor_nombre,u.nombre as usuario FROM compras c JOIN proveedores p ON c.proveedor_id=p.id JOIN usuarios u ON c.usuario_id=u.id WHERE c.sucursal_id=? ORDER BY c.fecha DESC', [sucursal_id]);
  compras.forEach(c => { c.detalle = all('SELECT cd.*,pr.nombre,pr.codigo FROM compra_detalle cd JOIN productos pr ON cd.producto_id=pr.id WHERE cd.compra_id=?', [c.id]); });
  res.json(compras);
});

router.post('/compras', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  try {
    const sucursal_id = req.user.sucursal_id || 1;
    const { proveedor_id, items, subtotal, isv, total, notas, crear_cxp, fecha_vencimiento_cxp } = req.body;
    
    const ts = Date.now();
    const numero_compra = `COMP-${sucursal_id}-${ts}`;
    run('INSERT INTO compras (numero_compra,sucursal_id,proveedor_id,usuario_id,subtotal,isv,total,notas) VALUES (?,?,?,?,?,?,?,?)',
      [numero_compra, sucursal_id, proveedor_id, req.user.id, subtotal, isv||0, total, notas]);
    const cid = get('SELECT last_insert_rowid() as id').id;

    items.forEach(item => {
      run('INSERT INTO compra_detalle (compra_id,producto_id,cantidad,precio_compra,subtotal) VALUES (?,?,?,?,?)',
        [cid, item.producto_id, item.cantidad, item.precio_compra, item.cantidad * item.precio_compra]);
      // Actualizar stock
      let ss = get('SELECT stock FROM stock_sucursal WHERE producto_id=? AND sucursal_id=?', [item.producto_id, sucursal_id]);
      if (!ss) { run('INSERT OR IGNORE INTO stock_sucursal (producto_id,sucursal_id,stock) VALUES (?,?,0)', [item.producto_id, sucursal_id]); ss = { stock: 0 }; }
      const nuevo_stock = (ss.stock || 0) + item.cantidad;
      run('UPDATE stock_sucursal SET stock=? WHERE producto_id=? AND sucursal_id=?', [nuevo_stock, item.producto_id, sucursal_id]);
      run('UPDATE productos SET precio_compra=? WHERE id=?', [item.precio_compra, item.producto_id]);
      run('INSERT INTO kardex (producto_id,sucursal_id,tipo,referencia_tipo,referencia_id,cantidad,costo_unitario,saldo_anterior,saldo_nuevo,usuario_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [item.producto_id, sucursal_id, 'compra', 'compra', cid, item.cantidad, item.precio_compra, ss.stock||0, nuevo_stock, req.user.id]);
    });

    // Crear CxP automáticamente si se solicita
    if (crear_cxp && fecha_vencimiento_cxp) {
      run('INSERT INTO cxp (proveedor_id,sucursal_id,compra_id,referencia,fecha_vencimiento,monto,saldo) VALUES (?,?,?,?,?,?,?)',
        [proveedor_id, sucursal_id, cid, numero_compra, fecha_vencimiento_cxp, total, total]);
      run('UPDATE proveedores SET saldo_pendiente=saldo_pendiente+? WHERE id=?', [total, proveedor_id]);
    }

    res.json({ ok: true, numero_compra });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// DEVOLUCIONES
// ═══════════════════════════════════════════════════════════════════════════
router.get('/devoluciones', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  res.json(all('SELECT d.*,f.numero_factura,u.nombre as usuario FROM devoluciones d JOIN facturas f ON d.factura_id=f.id JOIN usuarios u ON d.usuario_id=u.id WHERE d.sucursal_id=? ORDER BY d.fecha DESC', [sucursal_id]));
});

router.post('/devoluciones', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  try {
    const sucursal_id = req.user.sucursal_id || 1;
    const { factura_id, items, motivo, total, tipo } = req.body;
    const ts = Date.now();
    const numero_devolucion = `DEV-${sucursal_id}-${ts}`;
    run('INSERT INTO devoluciones (numero_devolucion,factura_id,sucursal_id,usuario_id,motivo,total,tipo) VALUES (?,?,?,?,?,?,?)',
      [numero_devolucion, factura_id, sucursal_id, req.user.id, motivo, total, tipo||'cliente']);
    const did = get('SELECT last_insert_rowid() as id').id;
    
    items.forEach(item => {
      run('INSERT INTO devolucion_detalle (devolucion_id,producto_id,cantidad,precio_unitario,subtotal) VALUES (?,?,?,?,?)',
        [did, item.producto_id, item.cantidad, item.precio_unitario, item.cantidad * item.precio_unitario]);
      // Retornar al stock
      let ss = get('SELECT stock FROM stock_sucursal WHERE producto_id=? AND sucursal_id=?', [item.producto_id, sucursal_id]);
      if (!ss) { run('INSERT OR IGNORE INTO stock_sucursal (producto_id,sucursal_id,stock) VALUES (?,?,0)', [item.producto_id, sucursal_id]); ss = { stock: 0 }; }
      const nuevo_stock = (ss.stock || 0) + item.cantidad;
      run('UPDATE stock_sucursal SET stock=? WHERE producto_id=? AND sucursal_id=?', [nuevo_stock, item.producto_id, sucursal_id]);
      run('INSERT INTO kardex (producto_id,sucursal_id,tipo,referencia_tipo,referencia_id,cantidad,saldo_anterior,saldo_nuevo,usuario_id,notas) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [item.producto_id, sucursal_id, 'devolucion', 'devolucion', did, item.cantidad, ss.stock||0, nuevo_stock, req.user.id, motivo]);
    });
    run('UPDATE facturas SET estado=? WHERE id=?', ['devuelta', factura_id]);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// KARDEX
// ═══════════════════════════════════════════════════════════════════════════
router.get('/kardex', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { producto_id, desde, hasta } = req.query;
  let sql = `SELECT k.*,p.nombre as producto,p.codigo FROM kardex k JOIN productos p ON k.producto_id=p.id WHERE k.sucursal_id=?`;
  const params = [sucursal_id];
  if (producto_id) { sql += ' AND k.producto_id=?'; params.push(producto_id); }
  if (desde) { sql += ' AND date(k.fecha)>=?'; params.push(desde); }
  if (hasta) { sql += ' AND date(k.fecha)<=?'; params.push(hasta); }
  sql += ' ORDER BY k.fecha DESC LIMIT 1000';
  res.json(all(sql, params));
});

// ═══════════════════════════════════════════════════════════════════════════
// CUENTAS POR COBRAR
// ═══════════════════════════════════════════════════════════════════════════
router.get('/cxc', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const rows = all('SELECT cx.*,c.nombre as cliente_nombre FROM cxc cx JOIN clientes c ON cx.cliente_id=c.id WHERE cx.sucursal_id=? ORDER BY cx.fecha_vencimiento ASC', [sucursal_id]);
  rows.forEach(r => { r.pagos = all('SELECT * FROM cxc_pagos WHERE cxc_id=?', [r.id]); });
  res.json(rows);
});
router.post('/cxc', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { cliente_id, referencia, fecha_vencimiento, monto, notas } = req.body;
  run('INSERT INTO cxc (cliente_id,sucursal_id,referencia,fecha_vencimiento,monto,saldo,notas) VALUES (?,?,?,?,?,?,?)',
    [cliente_id, sucursal_id, referencia, fecha_vencimiento, monto, monto, notas]);
  run('UPDATE clientes SET saldo_pendiente=saldo_pendiente+? WHERE id=?', [monto, cliente_id]);
  res.json({ ok: true });
});
router.post('/cxc/:id/pago', authMiddleware, (req, res) => {
  const { monto, metodo, notas } = req.body;
  const cx = get('SELECT * FROM cxc WHERE id=?', [req.params.id]);
  if (!cx) return res.status(404).json({ error: 'Cuenta no encontrada' });
  const nuevo_saldo = Math.max(0, cx.saldo - monto);
  const estado = nuevo_saldo === 0 ? 'pagado' : 'parcial';
  run('UPDATE cxc SET saldo=?,estado=? WHERE id=?', [nuevo_saldo, estado, req.params.id]);
  run('INSERT INTO cxc_pagos (cxc_id,monto,metodo,notas,usuario_id) VALUES (?,?,?,?,?)', [req.params.id, monto, metodo||'efectivo', notas, req.user.id]);
  run('UPDATE clientes SET saldo_pendiente=MAX(0,saldo_pendiente-?) WHERE id=?', [monto, cx.cliente_id]);
  res.json({ ok: true, nuevo_saldo });
});
router.delete('/cxc/:id', authMiddleware, requireRol('administrador'), (req, res) => {
  run('DELETE FROM cxc WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════════════════
// CUENTAS POR PAGAR
// ═══════════════════════════════════════════════════════════════════════════
router.get('/cxp', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const rows = all('SELECT cx.*,p.nombre as proveedor_nombre FROM cxp cx JOIN proveedores p ON cx.proveedor_id=p.id WHERE cx.sucursal_id=? ORDER BY cx.fecha_vencimiento ASC', [sucursal_id]);
  rows.forEach(r => { r.pagos = all('SELECT * FROM cxp_pagos WHERE cxp_id=?', [r.id]); });
  res.json(rows);
});
router.post('/cxp', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { proveedor_id, referencia, fecha_vencimiento, monto, notas } = req.body;
  run('INSERT INTO cxp (proveedor_id,sucursal_id,referencia,fecha_vencimiento,monto,saldo,notas) VALUES (?,?,?,?,?,?,?)',
    [proveedor_id, sucursal_id, referencia, fecha_vencimiento, monto, monto, notas]);
  run('UPDATE proveedores SET saldo_pendiente=saldo_pendiente+? WHERE id=?', [monto, proveedor_id]);
  res.json({ ok: true });
});
router.post('/cxp/:id/pago', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const { monto, metodo, notas } = req.body;
  const cx = get('SELECT * FROM cxp WHERE id=?', [req.params.id]);
  if (!cx) return res.status(404).json({ error: 'Cuenta no encontrada' });
  const nuevo_saldo = Math.max(0, cx.saldo - monto);
  const estado = nuevo_saldo === 0 ? 'pagado' : 'parcial';
  run('UPDATE cxp SET saldo=?,estado=? WHERE id=?', [nuevo_saldo, estado, req.params.id]);
  run('INSERT INTO cxp_pagos (cxp_id,monto,metodo,notas,usuario_id) VALUES (?,?,?,?,?)', [req.params.id, monto, metodo||'efectivo', notas, req.user.id]);
  run('UPDATE proveedores SET saldo_pendiente=MAX(0,saldo_pendiente-?) WHERE id=?', [monto, cx.proveedor_id]);
  res.json({ ok: true, nuevo_saldo });
});
router.delete('/cxp/:id', authMiddleware, requireRol('administrador'), (req, res) => {
  run('DELETE FROM cxp WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════════════════
// REPORTES
// ═══════════════════════════════════════════════════════════════════════════
router.get('/reportes/ventas', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { desde, hasta } = req.query;
  const params = [sucursal_id];
  let filter = '';
  if (desde) { filter += ' AND date(f.fecha)>=?'; params.push(desde); }
  if (hasta) { filter += ' AND date(f.fecha)<=?'; params.push(hasta); }
  const ventas = all(`SELECT f.*,c.nombre as cliente_nombre,c.rtn as cliente_rtn FROM facturas f LEFT JOIN clientes c ON f.cliente_id=c.id WHERE f.sucursal_id=? AND f.estado='emitida'${filter} ORDER BY f.fecha DESC`, params);
  res.json(ventas);
});

router.get('/reportes/ventas-categoria', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { desde, hasta } = req.query;
  const params = [sucursal_id];
  let filter = '';
  if (desde) { filter += ' AND date(f.fecha)>=?'; params.push(desde); }
  if (hasta) { filter += ' AND date(f.fecha)<=?'; params.push(hasta); }
  const rows = all(`SELECT COALESCE(cat.nombre,'Sin categoría') as categoria,SUM(fd.cantidad) as unidades,SUM(fd.subtotal) as total
    FROM factura_detalle fd JOIN facturas f ON fd.factura_id=f.id JOIN productos p ON fd.producto_id=p.id LEFT JOIN categorias cat ON p.categoria_id=cat.id
    WHERE f.sucursal_id=? AND f.estado='emitida'${filter} GROUP BY cat.nombre ORDER BY total DESC`, params);
  res.json(rows);
});

router.get('/reportes/ventas-mes', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const rows = all(`SELECT strftime('%Y-%m',fecha) as mes,COUNT(*) as num_ventas,SUM(isv15) as isv,SUM(total) as total
    FROM facturas WHERE sucursal_id=? AND estado='emitida' GROUP BY mes ORDER BY mes`, [sucursal_id]);
  res.json(rows);
});

router.get('/reportes/articulo-dia', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { desde, hasta } = req.query;
  const params = [sucursal_id];
  let filter = '';
  if (desde) { filter += ' AND date(f.fecha)>=?'; params.push(desde); }
  if (hasta) { filter += ' AND date(f.fecha)<=?'; params.push(hasta); }
  const rows = all(`SELECT date(f.fecha) as dia,p.codigo,p.nombre,COALESCE(cat.nombre,'') as categoria,SUM(fd.cantidad) as cantidad,SUM(fd.subtotal) as total
    FROM factura_detalle fd JOIN facturas f ON fd.factura_id=f.id JOIN productos p ON fd.producto_id=p.id LEFT JOIN categorias cat ON p.categoria_id=cat.id
    WHERE f.sucursal_id=? AND f.estado='emitida'${filter} GROUP BY dia,p.id ORDER BY dia,p.nombre`, params);
  res.json(rows);
});

router.get('/reportes/inventario', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const rows = all(`SELECT p.*,COALESCE(ss.stock,p.stock_actual) as stock,cat.nombre as categoria_nombre
    FROM productos p LEFT JOIN stock_sucursal ss ON ss.producto_id=p.id AND ss.sucursal_id=?
    LEFT JOIN categorias cat ON p.categoria_id=cat.id WHERE p.activo=1 ORDER BY p.nombre`, [sucursal_id]);
  res.json(rows);
});

// ═══════════════════════════════════════════════════════════════════════════
// SINCRONIZACIÓN ENTRE SUCURSALES
// ═══════════════════════════════════════════════════════════════════════════
router.get('/sync/export', authMiddleware, requireRol('administrador'), (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const data = {
    timestamp: new Date().toISOString(),
    sucursal_id,
    productos: all('SELECT * FROM productos WHERE activo=1'),
    stock: all('SELECT * FROM stock_sucursal WHERE sucursal_id=?', [sucursal_id]),
    clientes: all('SELECT * FROM clientes WHERE activo=1'),
    proveedores: all('SELECT * FROM proveedores WHERE activo=1'),
    categorias: all('SELECT * FROM categorias'),
    facturas: all('SELECT * FROM facturas WHERE sucursal_id=? AND fecha > datetime("now","-30 days")', [sucursal_id]),
    kardex: all('SELECT * FROM kardex WHERE sucursal_id=? AND fecha > datetime("now","-30 days")', [sucursal_id]),
  };
  res.json(data);
});

router.post('/sync/import', authMiddleware, requireRol('administrador'), (req, res) => {
  try {
    const { productos, clientes, proveedores, categorias, stock, sucursal_id } = req.body;
    // Sincronizar catálogos maestros
    if (productos) productos.forEach(p => {
      const ex = get('SELECT id FROM productos WHERE codigo=?', [p.codigo]);
      if (!ex) run('INSERT OR IGNORE INTO productos (codigo,codigo_barras,nombre,descripcion,categoria_id,precio_compra,precio_venta,stock_minimo,unidad,gravado,activo) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [p.codigo, p.codigo_barras, p.nombre, p.descripcion, p.categoria_id, p.precio_compra, p.precio_venta, p.stock_minimo, p.unidad, p.gravado, p.activo]);
    });
    if (categorias) categorias.forEach(c => run('INSERT OR IGNORE INTO categorias (id,nombre) VALUES (?,?)', [c.id, c.nombre]));
    if (clientes) clientes.forEach(c => run('INSERT OR IGNORE INTO clientes (id,nombre,rtn,telefono,email) VALUES (?,?,?,?,?)', [c.id, c.nombre, c.rtn, c.telefono, c.email]));
    if (proveedores) proveedores.forEach(p => run('INSERT OR IGNORE INTO proveedores (id,nombre,rtn,telefono) VALUES (?,?,?,?)', [p.id, p.nombre, p.rtn, p.telefono]));
    if (stock) stock.forEach(s => run('INSERT OR REPLACE INTO stock_sucursal (producto_id,sucursal_id,stock) VALUES (?,?,?)', [s.producto_id, s.sucursal_id || sucursal_id, s.stock]));
    res.json({ ok: true, msg: 'Sincronización completada' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
