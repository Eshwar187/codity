import pg from 'pg';
import dotenv from 'dotenv';
import dns from 'dns';

dns.setDefaultResultOrder('verbatim');

dotenv.config();

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.warn('⚠️ WARNING: DATABASE_URL environment variable is not defined.');
}

// Supabase requires SSL connection. We enable it when using Supabase host names.
const isSupabase = connectionString && (connectionString.includes('supabase') || connectionString.includes('.co'));

export const pool = new Pool({
  connectionString,
  ssl: isSupabase ? { rejectUnauthorized: false } : false,
  max: 20, // Max pool size
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('⚠️ Unexpected error on idle database connection pool client:', err.message);
});

export const query = (text, params) => pool.query(text, params);
