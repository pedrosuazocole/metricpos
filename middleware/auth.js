const jwt = require('jsonwebtoken');
const JWT_SECRET = process.env.JWT_SECRET || 'metricpos-secret-2026-honduras';

function authMiddleware(req, res, next) {
  const token = req.headers['authorization']?.split(' ')[1] || req.cookies?.token;
  if (!token) return res.status(401).json({ error: 'No autorizado' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Token inválido o expirado' });
  }
}

function requireRol(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.rol)) return res.status(403).json({ error: 'Sin permisos suficientes' });
    next();
  };
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, nombre: user.nombre, rol: user.rol, sucursal_id: user.sucursal_id },
    JWT_SECRET,
    { expiresIn: '12h' }
  );
}

module.exports = { authMiddleware, requireRol, signToken };
