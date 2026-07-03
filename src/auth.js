import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { pool } from './db.js';

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET || 'codity-jwt-secret-key-123!';

// JWT Authentication helpers
export const hashPassword = async (password) => {
  return await bcrypt.hash(password, 10);
};

export const comparePassword = async (password, hash) => {
  return await bcrypt.compare(password, hash);
};

export const generateToken = (payload) => {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '24h' });
};

export const verifyToken = (token) => {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return null;
  }
};

// API Key generation and verification
export const generateApiKey = () => {
  const rawKey = 'sk_' + crypto.randomBytes(24).toString('hex');
  const hashedKey = crypto.createHash('sha256').update(rawKey).digest('hex');
  return { rawKey, hashedKey };
};

export const hashApiKey = (rawKey) => {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
};

// Express Middleware: User Authentication (JWT)
export const authenticateUser = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing JWT authorization token' } });
  }

  const token = authHeader.split(' ')[1];
  const decoded = verifyToken(token);
  if (!decoded) {
    return res.status(401).json({ error: { code: 'INVALID_TOKEN', message: 'Token is invalid or expired' } });
  }

  req.user = decoded; // Contains id, org_id, email, role
  next();
};

// Express Middleware: Service/Worker Authentication (API Key or JWT)
export const authenticateService = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing authorization header' } });
  }

  const tokenOrKey = authHeader.split(' ')[1];

  // Try decoding as JWT first
  const decoded = verifyToken(tokenOrKey);
  if (decoded) {
    req.user = decoded;
    return next();
  }

  // If not a valid JWT, check if it's a project API key
  const hashedKey = hashApiKey(tokenOrKey);
  try {
    const result = await pool.query(
      'SELECT id, org_id, name FROM projects WHERE api_key_hash = $1',
      [hashedKey]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid API Key or Token' } });
    }

    req.project = result.rows[0]; // Contains project ID and Org ID
    next();
  } catch (err) {
    console.error('Service auth error:', err);
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Authentication process failed' } });
  }
};
