import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import pg from 'pg';
import { Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import { loadConfig } from '../src/config.js';
import { encrypt } from '../src/crypto.js';
import { verifyWebhook } from '../src/protocol/webhook.js';
import { ingestOnce } from '../src/worker/ingest.js';
import { claimDeliveries, deliverClaim } from '../src/worker/deliver.js';
import { readDeliveryEvidence, SmokeEvidenceError, verifySmokeEvidence,
  type CapturedEvent, type ReceiverObservation } from './smoke-evidence.js';

async function run() {
  const config = loadConfig();
  if (config.NODE_ENV === 'production' || config.NETWORK_PASSPHRASE !== Networks.TESTNET) {
    throw new SmokeEvidenceError('Live smoke requires a non-production Stellar testnet configuration');
  }
  const contractId = process.env.LIVE_SMOKE_CONTRACT_ID ?? 'CAUKWP7TRYYXAF2C5NDAZEAQVWCUMXX76KBPK64MQBZHU7EUJ5JVPHGG';
  if (!StrKey.isValidContract(contractId)) throw new SmokeEvidenceError('Invalid LIVE_SMOKE_CONTRACT_ID');
  const startLedger = Number(process.env.LIVE_SMOKE_START_LEDGER ?? '4990371');
  if (!Number.isSafeInteger(startLedger) || startLedger <= 0) throw new SmokeEvidenceError('Invalid LIVE_SMOKE_START_LEDGER');
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  const marker = randomUUID();
  const secret = `smoke_${randomUUID()}_${randomUUID()}`;
  const keyId = randomUUID();
  const seen: ReceiverObservation[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const payload = JSON.parse(body.toString('utf8')) as { event_id?: unknown; delivery_id?: unknown } | null;
      if (typeof payload?.event_id !== 'string' || typeof payload.delivery_id !== 'string') {
        response.writeHead(400).end();
        return;
      }
      const valid = verifyWebhook({ secret, timestamp: String(request.headers['soropulse-timestamp']),
        deliveryId: String(request.headers['soropulse-id']), signature: String(request.headers['soropulse-signature']),
        body, bodyDeliveryId: payload.delivery_id });
      if (!valid) { response.writeHead(401).end(); return; }
      seen.push({ eventId: payload.event_id, deliveryId: payload.delivery_id });
      response.writeHead(202).end();
    } catch {
      response.writeHead(400).end();
    }
  });
  let userId: string | undefined;
  let projectId: string | undefined;
  let environmentId: string | undefined;
  let endpointId: string | undefined;
  let subscriptionId: string | undefined;

  async function cleanup() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (subscriptionId) {
        await client.query('DELETE FROM ingestion_streams WHERE subscription_id=$1', [subscriptionId]);
        await client.query('DELETE FROM coverage_incidents WHERE subscription_id=$1', [subscriptionId]);
        await client.query(`DELETE FROM delivery_attempts WHERE delivery_id IN
          (SELECT id FROM deliveries WHERE subscription_id=$1)`, [subscriptionId]);
        await client.query('DELETE FROM deliveries WHERE subscription_id=$1', [subscriptionId]);
        await client.query('DELETE FROM captured_events WHERE environment_id=$1', [environmentId]);
        await client.query('DELETE FROM subscriptions WHERE id=$1', [subscriptionId]);
      }
      if (endpointId) await client.query('DELETE FROM endpoints WHERE id=$1', [endpointId]);
      if (environmentId) await client.query('DELETE FROM environments WHERE id=$1', [environmentId]);
      if (projectId) await client.query('DELETE FROM projects WHERE id=$1', [projectId]);
      if (userId) await client.query('DELETE FROM users WHERE id=$1', [userId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  try {
    const busy = await pool.query<{ busy: boolean }>(`SELECT EXISTS (
      SELECT FROM deliveries WHERE status IN ('queued','retry_scheduled','in_flight')
      UNION ALL
      SELECT FROM ingestion_streams s JOIN subscriptions sub ON sub.id=s.subscription_id
        JOIN environments e ON e.id=sub.environment_id WHERE sub.active AND e.active AND NOT s.halted
    ) AS busy`);
    if (busy.rows[0]?.busy) throw new SmokeEvidenceError('Use an isolated database without pending deliveries or active ingestion streams');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new SmokeEvidenceError('Smoke receiver failed to bind');
    const endpointUrl = `http://127.0.0.1:${address.port}/webhook`;
    userId = (await pool.query<{ id: string }>('INSERT INTO users(github_id,login) VALUES ($1,$2) RETURNING id',
      [`smoke:${marker}`, 'smoke'])).rows[0]!.id;
    projectId = (await pool.query<{ id: string }>('INSERT INTO projects(owner_id,name) VALUES ($1,$2) RETURNING id',
      [userId, `smoke-${marker}`])).rows[0]!.id;
    environmentId = (await pool.query<{ id: string }>(`INSERT INTO environments(project_id,name,epoch,rpc_url,network_passphrase)
      VALUES ($1,'testnet',$2,$3,$4) RETURNING id`, [projectId, `smoke-${marker}`, config.STELLAR_RPC_URL, config.NETWORK_PASSPHRASE])).rows[0]!.id;
    endpointId = (await pool.query<{ id: string }>('INSERT INTO endpoints(environment_id,name) VALUES ($1,$2) RETURNING id',
      [environmentId, `smoke-${marker}`])).rows[0]!.id;
    const versionId = (await pool.query<{ id: string }>(`INSERT INTO endpoint_versions(endpoint_id,version,url,signing_secret_cipher,signing_key_id,verified_at)
      VALUES ($1,1,$2,$3,$4,now()) RETURNING id`, [endpointId, endpointUrl, encrypt(secret, config.ENCRYPTION_KEY), keyId])).rows[0]!.id;
    await pool.query('UPDATE endpoints SET active_version_id=$2 WHERE id=$1', [endpointId, versionId]);
    const topic0 = xdr.ScVal.scvSymbol('ticket').toXDR('base64');
    subscriptionId = (await pool.query<{ id: string }>(`INSERT INTO subscriptions(environment_id,endpoint_id,contract_id,topic0_xdr,decoder,start_ledger)
      VALUES ($1,$2,$3,$4,'soropulse.ticket.v1',$5) RETURNING id`,
    [environmentId, endpointId, contractId, topic0, startLedger])).rows[0]!.id;
    await pool.query('INSERT INTO ingestion_streams(subscription_id,next_ledger) VALUES ($1,$2)', [subscriptionId, startLedger]);
    const captured = await ingestOnce(pool);
    if (captured !== 'captured') {
      throw new SmokeEvidenceError(`Ingestion returned ${captured}; check the provider's retained testnet window`);
    }
    const events = await pool.query<CapturedEvent>(`
      SELECT id,network,contract_id,rpc_event_id,tx_hash,ledger FROM captured_events
      WHERE environment_id=$1 ORDER BY ledger,rpc_event_id`, [environmentId]);
    for (let sent = 0; sent < events.rows.length;) {
      const jobs = await claimDeliveries(pool, 10);
      if (!jobs.length) break;
      for (const job of jobs) {
        await deliverClaim(pool, job, { ENCRYPTION_KEY: config.ENCRYPTION_KEY, NODE_ENV: 'test', DEV_ALLOWED_ENDPOINTS: endpointUrl });
      }
      sent += jobs.length;
    }
    const deliveries = await readDeliveryEvidence(pool, subscriptionId);
    const report = `${JSON.stringify({
      schema_version: 1,
      provenance: 'live Stellar testnet RPC and local backend smoke',
      start_ledger: startLedger,
      events: verifySmokeEvidence(events.rows, deliveries, seen),
    }, null, 2)}\n`;
    const path = process.env.LIVE_SMOKE_REPORT_PATH;
    if (path) {
      try { await writeFile(path, report, { flag: 'wx', mode: 0o600 }); }
      catch { throw new SmokeEvidenceError('Could not save evidence; set LIVE_SMOKE_REPORT_PATH to a new file in a writable directory'); }
    }
    return report;
  } finally {
    try {
      if (userId) await cleanup();
    } catch {
      process.stderr.write(`Smoke cleanup failed; look for temporary records with marker ${marker} in the local database\n`);
      process.exitCode = 1;
    } finally {
      try { await pool.end(); }
      finally {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }
}

try {
  const report = await run();
  if (!process.exitCode) await new Promise<void>((resolve, reject) => {
    process.stdout.write(report, (error) => error ? reject(error) : resolve());
  });
} catch (error) {
  process.stderr.write(`${error instanceof SmokeEvidenceError ? error.message :
    'Smoke failed during configuration, database, RPC, delivery, or report output; check the local setup'}\n`);
  process.exitCode = 1;
}
