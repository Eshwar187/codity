import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import pg from 'pg';
import dns from 'dns';

dns.setDefaultResultOrder('verbatim');

dotenv.config();

const { Client } = pg;

const runSetup = async () => {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('❌ DATABASE_URL is not set in your .env file.');
    process.exit(1);
  }

  console.log('⏳ Connecting to Supabase database to apply schema...');
  const isSupabase = connectionString.includes('supabase') || connectionString.includes('.co');
  
  const client = new Client({
    connectionString,
    ssl: isSupabase ? { rejectUnauthorized: false } : false
  });

  try {
    await client.connect();
    console.log('✅ Connected to database. Reading schema.sql...');
    
    const schemaPath = path.resolve('schema.sql');
    const sql = fs.readFileSync(schemaPath, 'utf8');
    
    console.log('⏳ Executing schema.sql statements...');
    await client.query(sql);
    
    console.log('🎉 Database schema applied successfully!');
  } catch (err) {
    console.error('❌ Database setup failed:', err.message);
    process.exit(1);
  } finally {
    await client.end();
  }
};

runSetup();
