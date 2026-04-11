const express = require('express');
const router = express.Router();
const { get, all, run } = require('../db/database');
const { authMiddleware, requireRol } = require('../middleware/auth');

// ─── SUCURSALES ─────────────────────────────────────────────────────────────
router.get('/sucursales', authMiddleware, (req, res) => res.json(all('SELECT * FROM sucursales WHERE activa=1')));
router.post('/sucursales', authMiddleware, requireRol('administrador'), (req, res) => {
  const { nombre, direccion, telefono, email, rtn } = req.body;
  run('INSERT INTO sucursales (nombre,direccion,telefono,email,rtn) VALUES (?,?,?,?,?)', [nombre, direccion, telefono, email, rtn]);
  const s = get('SELECT last_insert_rowid() as id');
  run('INSERT INTO contadores (sucursal_id,next_invoice) VALUES (?,1)', [s.id]);
  run('INSERT INTO configuracion (sucursal_id,empresa_nombre,serie_factura) VALUES (?,?,?)', [s.id, nombre, `002-001-0${s.id}`]);
  res.json({ ok: true });
});
router.put('/sucursales/:id', authMiddleware, requireRol('administrador'), (req, res) => {
  const { nombre, direccion, telefono, email, rtn, activa } = req.body;
  run('UPDATE sucursales SET nombre=?,direccion=?,telefono=?,email=?,rtn=?,activa=? WHERE id=?', [nombre, direccion, telefono, email, rtn, activa, req.params.id]);
  res.json({ ok: true });
});

// ─── CATEGORÍAS ─────────────────────────────────────────────────────────────
router.get('/categorias', authMiddleware, (req, res) => res.json(all('SELECT * FROM categorias ORDER BY nombre')));
router.post('/categorias', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  run('INSERT INTO categorias (nombre,descripcion) VALUES (?,?)', [req.body.nombre, req.body.descripcion]);
  res.json({ ok: true });
});
router.put('/categorias/:id', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  run('UPDATE categorias SET nombre=?,descripcion=? WHERE id=?', [req.body.nombre, req.body.descripcion, req.params.id]);
  res.json({ ok: true });
});
router.delete('/categorias/:id', authMiddleware, requireRol('administrador'), (req, res) => {
  run('DELETE FROM categorias WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// ─── PRODUCTOS ─────────────────────────────────────────────────────────────
router.get('/productos', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const rows = all(`
    SELECT p.*, c.nombre as categoria_nombre,
      COALESCE(ss.stock, p.stock_actual) as stock
    FROM productos p
    LEFT JOIN categorias c ON p.categoria_id=c.id
    LEFT JOIN stock_sucursal ss ON ss.producto_id=p.id AND ss.sucursal_id=?
    WHERE p.activo=1 ORDER BY p.nombre`, [sucursal_id]);
  res.json(rows);
});
router.get('/productos/barcode/:code', authMiddleware, (req, res) => {
  const p = get('SELECT * FROM productos WHERE codigo_barras=? AND activo=1', [req.params.code]);
  if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
  res.json(p);
});
router.post('/productos', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  try {
    const { codigo, codigo_barras, nombre, descripcion, categoria_id, precio_compra, precio_venta, stock_actual, stock_minimo, unidad, gravado } = req.body;
    run('INSERT INTO productos (codigo,codigo_barras,nombre,descripcion,categoria_id,precio_compra,precio_venta,stock_actual,stock_minimo,unidad,gravado) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [codigo, codigo_barras, nombre, descripcion, categoria_id, precio_compra||0, precio_venta, stock_actual||0, stock_minimo||0, unidad||'unidad', gravado!==false?1:0]);
    const p = get('SELECT last_insert_rowid() as id');
    // Crear stock en todas las sucursales
    const sucursales = all('SELECT id FROM sucursales WHERE activa=1');
    sucursales.forEach(s => run('INSERT OR IGNORE INTO stock_sucursal (producto_id,sucursal_id,stock) VALUES (?,?,?)', [p.id, s.id, stock_actual||0]));
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.put('/productos/:id', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const { codigo, codigo_barras, nombre, descripcion, categoria_id, precio_compra, precio_venta, stock_minimo, unidad, gravado, activo } = req.body;
  run('UPDATE productos SET codigo=?,codigo_barras=?,nombre=?,descripcion=?,categoria_id=?,precio_compra=?,precio_venta=?,stock_minimo=?,unidad=?,gravado=?,activo=? WHERE id=?',
    [codigo, codigo_barras, nombre, descripcion, categoria_id, precio_compra||0, precio_venta, stock_minimo||0, unidad||'unidad', gravado!==false?1:0, activo!==false?1:0, req.params.id]);
  res.json({ ok: true });
});
router.delete('/productos/:id', authMiddleware, requireRol('administrador'), (req, res) => {
  run('UPDATE productos SET activo=0 WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// Ajuste de stock (Kardex)
router.post('/productos/:id/ajuste', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const { tipo, cantidad, motivo } = req.body;
  const sucursal_id = req.user.sucursal_id || 1;
  const prod = get('SELECT * FROM productos WHERE id=?', [req.params.id]);
  if (!prod) return res.status(404).json({ error: 'Producto no encontrado' });
  let ss = get('SELECT * FROM stock_sucursal WHERE producto_id=? AND sucursal_id=?', [req.params.id, sucursal_id]);
  if (!ss) {
    run('INSERT INTO stock_sucursal (producto_id,sucursal_id,stock) VALUES (?,?,0)', [req.params.id, sucursal_id]);
    ss = { stock: 0 };
  }
  const saldo_anterior = ss.stock || 0;
  const saldo_nuevo = tipo === 'entrada' ? saldo_anterior + parseFloat(cantidad) : Math.max(0, saldo_anterior - parseFloat(cantidad));
  run('UPDATE stock_sucursal SET stock=? WHERE producto_id=? AND sucursal_id=?', [saldo_nuevo, req.params.id, sucursal_id]);
  run('INSERT INTO kardex (producto_id,sucursal_id,tipo,cantidad,saldo_anterior,saldo_nuevo,usuario_id,notas) VALUES (?,?,?,?,?,?,?,?)',
    [req.params.id, sucursal_id, 'ajuste', parseFloat(cantidad) * (tipo === 'salida' ? -1 : 1), saldo_anterior, saldo_nuevo, req.user.id, motivo]);
  res.json({ ok: true, stock: saldo_nuevo });
});

// ─── CLIENTES ───────────────────────────────────────────────────────────────
router.get('/clientes', authMiddleware, (req, res) => res.json(all('SELECT * FROM clientes WHERE activo=1 ORDER BY nombre')));
router.post('/clientes', authMiddleware, requireRol('administrador','supervisor','cajero'), (req, res) => {
  const { nombre, rtn, direccion, telefono, email, limite_credito } = req.body;
  run('INSERT INTO clientes (nombre,rtn,direccion,telefono,email,limite_credito) VALUES (?,?,?,?,?,?)', [nombre, rtn, direccion, telefono, email, limite_credito||0]);
  res.json({ ok: true });
});
router.put('/clientes/:id', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const { nombre, rtn, direccion, telefono, email, limite_credito, activo } = req.body;
  run('UPDATE clientes SET nombre=?,rtn=?,direccion=?,telefono=?,email=?,limite_credito=?,activo=? WHERE id=?', [nombre, rtn, direccion, telefono, email, limite_credito||0, activo!==false?1:0, req.params.id]);
  res.json({ ok: true });
});
router.delete('/clientes/:id', authMiddleware, requireRol('administrador'), (req, res) => {
  run('UPDATE clientes SET activo=0 WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// ─── PROVEEDORES ────────────────────────────────────────────────────────────
router.get('/proveedores', authMiddleware, (req, res) => res.json(all('SELECT * FROM proveedores WHERE activo=1 ORDER BY nombre')));
router.post('/proveedores', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const { nombre, rtn, contacto, telefono, email, direccion, limite_credito } = req.body;
  run('INSERT INTO proveedores (nombre,rtn,contacto,telefono,email,direccion,limite_credito) VALUES (?,?,?,?,?,?,?)', [nombre, rtn, contacto, telefono, email, direccion, limite_credito||0]);
  res.json({ ok: true });
});
router.put('/proveedores/:id', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const { nombre, rtn, contacto, telefono, email, direccion, limite_credito, activo } = req.body;
  run('UPDATE proveedores SET nombre=?,rtn=?,contacto=?,telefono=?,email=?,direccion=?,limite_credito=?,activo=? WHERE id=?', [nombre, rtn, contacto, telefono, email, direccion, limite_credito||0, activo!==false?1:0, req.params.id]);
  res.json({ ok: true });
});
router.delete('/proveedores/:id', authMiddleware, requireRol('administrador'), (req, res) => {
  run('UPDATE proveedores SET activo=0 WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// ─── CONFIGURACIÓN ──────────────────────────────────────────────────────────
router.get('/config', authMiddleware, (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const cfg = get('SELECT * FROM configuracion WHERE sucursal_id=?', [sucursal_id]);
  res.json(cfg || {});
});
router.put('/config', authMiddleware, requireRol('administrador','supervisor'), (req, res) => {
  const sucursal_id = req.user.sucursal_id || 1;
  const { empresa_nombre, empresa_rtn, empresa_direccion, empresa_telefono, empresa_email, empresa_logo, cai, rango_inicio, rango_fin, fecha_limite_emision, serie_factura } = req.body;
  const exists = get('SELECT id FROM configuracion WHERE sucursal_id=?', [sucursal_id]);
  if (exists) {
    run('UPDATE configuracion SET empresa_nombre=?,empresa_rtn=?,empresa_direccion=?,empresa_telefono=?,empresa_email=?,empresa_logo=?,cai=?,rango_inicio=?,rango_fin=?,fecha_limite_emision=?,serie_factura=? WHERE sucursal_id=?',
      [empresa_nombre, empresa_rtn, empresa_direccion, empresa_telefono, empresa_email, empresa_logo, cai, rango_inicio, rango_fin, fecha_limite_emision, serie_factura, sucursal_id]);
  } else {
    run('INSERT INTO configuracion (sucursal_id,empresa_nombre,empresa_rtn,empresa_direccion,empresa_telefono,empresa_email,empresa_logo,cai,rango_inicio,rango_fin,fecha_limite_emision,serie_factura) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [sucursal_id, empresa_nombre, empresa_rtn, empresa_direccion, empresa_telefono, empresa_email, empresa_logo, cai, rango_inicio, rango_fin, fecha_limite_emision, serie_factura]);
  }
  res.json({ ok: true });
});

module.exports = router;
