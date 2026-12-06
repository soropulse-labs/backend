import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifySmokeEvidence } from '../scripts/smoke-evidence.js';

const a = fixtureEvent('0');
const b = fixtureEvent('1');

function fixtureEvent(suffix: string) {
  return {
    id: `internal-${suffix}`, rpc_event_id: `0021433518894649344-000000000${suffix}`,
    network: 'testnet', contract_id: 'CAUKWP7TRYYXAF2C5NDAZEAQVWCUMXX76KBPK64MQBZHU7EUJ5JVPHGG',
    tx_hash: 'a'.repeat(64), ledger: '4990380', decoded: { private: 'fixture' },
  };
}

const deliveryA = { delivery_id: 'delivery-a', event_id: a.id, rpc_event_id: a.rpc_event_id, http_status: 202 };
const deliveryB = { delivery_id: 'delivery-b', event_id: b.id, rpc_event_id: b.rpc_event_id, http_status: 202 };
const observationA = { eventId: a.rpc_event_id, deliveryId: deliveryA.delivery_id };
const observationB = { eventId: b.rpc_event_id, deliveryId: deliveryB.delivery_id };

test('correlates reordered events, deliveries and observations and allowlists public fields', () => {
  const result = verifySmokeEvidence([a, b], [deliveryB, deliveryA], [observationB, observationA]);
  assert.deepEqual(result, [a, b].map((event) => ({
    network: 'testnet', contract_id: event.contract_id, transaction_hash: event.tx_hash,
    ledger: 4990380, rpc_event_id: event.rpc_event_id, signature_verification: 'verified',
    http_status: 202, processing_receipt: 'unconfirmed',
  })));
});

test('rejects duplicate A and missing B even when totals match', () => {
  assert.throws(() => verifySmokeEvidence([a, b], [deliveryA, deliveryB], [observationA, observationA]),
    /Duplicate signed observation.*delivery-a/);
});

test('rejects signed observations with swapped delivery IDs', () => {
  assert.throws(() => verifySmokeEvidence([a, b], [deliveryA, deliveryB], [
    { ...observationA, deliveryId: observationB.deliveryId },
    { ...observationB, deliveryId: observationA.deliveryId },
  ]), /mismatched RPC event ID.*delivery-b/);
});

test('rejects missing delivery, missing observation, unexpected observation and missing acknowledgement', () => {
  assert.throws(() => verifySmokeEvidence([a, b], [deliveryA], [observationA]), /Missing database delivery/);
  assert.throws(() => verifySmokeEvidence([a, b], [deliveryA, deliveryB], [observationA]), /Missing signed observation/);
  assert.throws(() => verifySmokeEvidence([a], [deliveryA], [observationB]), /Unexpected signed observation/);
  assert.throws(() => verifySmokeEvidence([a], [{ ...deliveryA, http_status: null }], [observationA]),
    /no acknowledged attempt/);
  assert.throws(() => verifySmokeEvidence([a], [{ ...deliveryA, event_id: b.id }], [observationA]),
    /references an event outside the smoke capture/);
});

test('HTTP acknowledgement leaves processing-receipt evidence unconfirmed', () => {
  const [entry] = verifySmokeEvidence([a], [deliveryA], [observationA]);
  assert.equal(entry?.http_status, 202);
  assert.equal(entry.processing_receipt, 'unconfirmed');
});
