'use strict';

function databaseOptions(env, direct = false) {
  const max = Number(env.DATABASE_POOL_MAX || 10);
  if (!Number.isInteger(max) || max < 2) throw Error('DATABASE_POOL_MAX must be an integer >= 2');
  const config = {
    connectionString: env.DATABASE_URL,
    max: direct ? 2 : max,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000
  };
  if (!env.DATABASE_URL) return config;
  let url;
  try { url = new URL(env.DATABASE_URL); }
  catch { throw Error('Invalid DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Expected PostgreSQL DATABASE_URL');
  const neon = url.hostname.endsWith('.neon.tech');
  if (neon && direct) url.hostname = url.hostname.replace(/-pooler\./, '.');
  if (neon || env.NODE_ENV === 'production') {
    // pg parses sslmode after reading the connection options. Use one TLS configuration.
    url.searchParams.set('sslmode', 'verify-full');
    config.connectionString = url.toString();
    config.enableChannelBinding = neon || url.searchParams.get('channel_binding') === 'require';
  }
  return config;
}

function checkEnvironment(env) {
  const required = ['DATABASE_URL'];
  if (env.NODE_ENV === 'production') required.push('WEBHOOK_SECRET', 'WEBHOOK_URL');
  if (env.BACKUP_ENABLED === 'true') {
    required.push('S3_ENDPOINT','S3_BUCKET','S3_ACCESS_KEY','S3_SECRET_KEY','BACKUP_ENCRYPTION_KEY');
  }
  const missing = required.filter(key => !env[key]?.trim());
  if (missing.length) throw Error('Missing configuration: ' + missing.join(', '));
  if (env.NODE_ENV === 'production') {
    let origin;
    try { origin = new URL(env.WEBHOOK_URL); }
    catch { throw Error('Invalid WEBHOOK_URL'); }
    if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search ||
        origin.hash || origin.username || origin.password) throw Error('WEBHOOK_URL must be an HTTPS origin');
    if (['default-webhook-secret','dev-secret-change-in-production'].includes(env.WEBHOOK_SECRET)) {
      throw Error('Replace the development WEBHOOK_SECRET');
    }
    env.WEBHOOK_URL = origin.origin;
  }
  if (env.BACKUP_ENABLED === 'true' && !/^[a-f0-9]{64}$/i.test(env.BACKUP_ENCRYPTION_KEY)) {
    throw Error('BACKUP_ENCRYPTION_KEY must have 64 hexadecimal characters');
  }
}

module.exports = {databaseOptions, checkEnvironment};
