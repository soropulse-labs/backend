# Operations (MVP development)

## Processes and storage

PostgreSQL 16 stores control-plane records, ingestion checkpoints, events, delivery jobs, attempts, receipts, replay plans, and coverage incidents. The API (`pnpm start:api`), ingestion worker (`pnpm start:ingest`), and delivery worker (`pnpm start:deliver`) are separate, continuously running Node processes. Run `pnpm db:migrate` as a controlled step before starting them. The example consumer (`pnpm start:consumer`) uses the separate `soropulse_consumer` database and `consumer` credentials created by `docker/postgres/init.sql` on first PostgreSQL volume creation. Existing volumes do not rerun that initialization script.

Configure `.env` from `.env.example`. `DATABASE_URL` points at the backend database; `CONSUMER_DATABASE_URL` points at the isolated consumer database. Docker Compose overrides both with container hostnames. Never expose PostgreSQL to the public network. Back up both databases together if preserving demo processing evidence; test restore procedures before relying on them. All stored timestamps use PostgreSQL `timestamptz` and API ISO 8601 UTC output.

The consumer also requires `CONSUMER_ID`, `CONSUMER_RECEIPT_CREDENTIAL`, `CONSUMER_SIGNING_KEY_ID`, `CONSUMER_SIGNING_SECRET`, `CONSUMER_CONTRACT_ID`, `API_URL`, and `DEMO_API_KEY`. Create a consumer and endpoint through the authenticated API, record their one-time returned secrets securely, then set these variables. The consumer accepts only its configured contract and network epoch. To use it as the webhook destination in local development, set `DEV_AUTH_ENABLED=true` and the exact `DEV_ALLOWED_ENDPOINTS=http://127.0.0.1:3002/webhook`; verify the endpoint before creating a subscription. In containers the consumer's `API_URL` is `http://api:3001` and its database hostname is `postgres`.

## Ingestion and recovery

Use a dedicated, migrated local PostgreSQL database with no active ingestion streams or pending deliveries. Keep other workers stopped during the run. Configure `STELLAR_RPC_URL` for a Stellar testnet provider and set the testnet passphrase in `.env`. Use the provider's `getHealth` response to find its retained ledger range, then pick a start ledger in that range with a known `ticket` event from the selected contract within the next 100 ledgers. The default start ledger, 4,990,371, is historical and may have expired. Set `LIVE_SMOKE_CONTRACT_ID` to a current testnet deployment when the default contract is no longer suitable.

```sh
pnpm db:migrate
read -r -p 'Retained testnet start ledger: ' LIVE_SMOKE_START_LEDGER
export LIVE_SMOKE_START_LEDGER
LIVE_SMOKE_REPORT_PATH=./smoke-evidence.json pnpm --silent smoke:testnet
```

The smoke command reads one ledger window and uses a temporary local receiver. For each captured RPC event it verifies one database delivery, one signed receiver observation with the same event and delivery IDs, and a recorded HTTP 202 for the acknowledged attempt. A correlation failure exits nonzero without emitting a report. The one-to-one check applies to this temporary run. Production webhooks can retry.

The version 1 JSON is an intentional stdout format change. Consumers of `captured_events`, `signed_deliveries`, or `acknowledged_attempts` should read `events` and its per-event verification fields. `LIVE_SMOKE_REPORT_PATH` optionally saves the same JSON before temporary rows are deleted. Use a new path because the command refuses to overwrite an existing file. The report allows only the schema version, provenance, start ledger, and the event fields shown below. It excludes internal IDs, payloads, URLs, headers, signatures, credentials, and raw errors. HTTP 202 records transport acknowledgement. Processing receipt evidence is `unconfirmed` because this receiver performs signature verification only.

Fixture for the output format, with synthetic event values:

```json
{
  "schema_version": 1,
  "provenance": "fixture",
  "start_ledger": 100,
  "events": [
    {
      "network": "testnet",
      "contract_id": "CAUKWP7TRYYXAF2C5NDAZEAQVWCUMXX76KBPK64MQBZHU7EUJ5JVPHGG",
      "transaction_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "ledger": 101,
      "rpc_event_id": "0000000000000000001-0000000000",
      "signature_verification": "verified",
      "http_status": 202,
      "processing_receipt": "unconfirmed"
    }
  ]
}
```

Subscription creation requires an explicit starting ledger. The worker never claims history before that point. It uses `getHealth.oldestLedger` and `latestLedger` rather than a fixed retention assumption. When a checkpoint precedes provider retention, it records a `retention_gap` and halts advancement. A checkpoint far beyond the provider's latest ledger records a `suspected_reset`; that alone is not proof of a reset. Confirm the network and contract deployment independently, register a new epoch and subscription, and document any unavailable range. Do not move a checkpoint forward silently. After a temporary RPC outage, the existing checkpoint remains and the worker retries. Database transactions encompass captured events, initial jobs, and checkpoint advancement; outbound RPC and webhook HTTP calls occur outside database transactions. Retention gaps and suspected resets set the stream's `halted` flag and expose `halt_reason` through the subscriptions API, preventing repeated polling and duplicate incidents. Recovery is an operator action: confirm provider/network evidence, create a new epoch or corrected subscription starting at a retained ledger, and preserve the halted stream's incident record. A transient provider timeout does not halt the stream.

The delivery worker uses PostgreSQL leases and attempt records. It retries transient failures up to eight total attempts with bounded backoff; permanent failures and exhaustion become dead letters. An HTTP 2xx acknowledges transport only. A receiver can commit work and lose the response, so consumers need stable event deduplication. The example consumer stores an inbox before HTTP acknowledgement and writes tickets and receipt outbox entries in one transaction. Keep its deduplication records at least as long as the supported replay horizon.

## Deployment status

The [Render Blueprint](../render.yaml) declares two PostgreSQL instances, API, always-running ingestion and delivery workers, and the isolated demo consumer. This configuration is **prepared, not deployed or provider-validated**. Render's [Blueprint specification](https://render.com/docs/blueprint-spec) supports background workers, `fromDatabase` credentials, and `preDeployCommand`; the API service uses that command for migrations. Import the Blueprint from the intended repository branch, review all service and database costs, and set its `sync: false` values. `ENCRYPTION_KEY` must be exactly 64 hex characters; retain it across deploys or old webhook secrets cannot decrypt. `NETWORK_EPOCH` and `START_LEDGER` must reflect the current testnet deployment and provider retention. Set the GitHub OAuth callback to the API's `/v1/auth/github/callback`; set `PUBLIC_BASE_URL` to that API origin and `FRONTEND_ORIGIN` to the exact frontend origin. The consumer ID and one-time receipt/signing credentials must come from authorized API registration after the API is reachable, then be entered into the consumer service. Verify and subscribe the consumer endpoint through the API. Set up monitoring and backups before external use.

No hosted backend deployment has passed. The Compose setup is intended for local development and self-hosting experiments. Production hosting needs a persistent PostgreSQL instance, an API service, two always-running worker services, managed credentials, HTTPS, monitoring, backups, and a controlled migration job. Do not configure a sleeping web service or request-only function for ingestion or delivery. See [build status](BUILD_STATUS.md) for current verified checks and remaining work.
