import type pg from 'pg';

export interface CapturedEvent {
  id: string;
  network: string;
  contract_id: string;
  tx_hash: string;
  ledger: string;
  rpc_event_id: string;
}

export interface DeliveryEvidence {
  delivery_id: string;
  event_id: string;
  rpc_event_id: string;
  http_status: number | null;
}

export interface ReceiverObservation {
  eventId: string;
  deliveryId: string;
}

export class SmokeEvidenceError extends Error {}

export async function readDeliveryEvidence(pool: pg.Pool, subscriptionId: string): Promise<DeliveryEvidence[]> {
  const result = await pool.query<DeliveryEvidence>(`
    SELECT d.id AS delivery_id, d.event_id, e.rpc_event_id, a.http_status
    FROM deliveries d
    JOIN captured_events e ON e.id=d.event_id
    LEFT JOIN delivery_attempts a ON a.delivery_id=d.id AND a.attempt_number=d.attempt_count
      AND d.status='acknowledged' AND d.acknowledged_at IS NOT NULL AND a.failure_class IS NULL
    WHERE d.subscription_id=$1`, [subscriptionId]);
  return result.rows;
}

// Observations are recorded only after exact-body signature verification succeeds.
export function verifySmokeEvidence(
  events: readonly CapturedEvent[],
  deliveries: readonly DeliveryEvidence[],
  observations: readonly ReceiverObservation[],
) {
  if (!events.length) throw new SmokeEvidenceError('No retained ticket events found in the smoke ledger window');
  const captured = new Map(events.map((event) => [event.rpc_event_id, event]));
  if (captured.size !== events.length) throw new SmokeEvidenceError('Duplicate captured RPC event ID in the smoke window');

  const byEvent = new Map<string, DeliveryEvidence>();
  const byDelivery = new Map<string, DeliveryEvidence>();
  for (const delivery of deliveries) {
    const event = captured.get(delivery.rpc_event_id);
    if (!event || event.id !== delivery.event_id) {
      throw new SmokeEvidenceError(`Delivery ${delivery.delivery_id} references an event outside the smoke capture`);
    }
    if (byEvent.has(event.rpc_event_id) || byDelivery.has(delivery.delivery_id)) {
      throw new SmokeEvidenceError(`Duplicate database delivery for RPC event ${event.rpc_event_id}`);
    }
    byEvent.set(event.rpc_event_id, delivery);
    byDelivery.set(delivery.delivery_id, delivery);
  }

  const observed = new Set<string>();
  for (const observation of observations) {
    const delivery = byDelivery.get(observation.deliveryId);
    if (!delivery) throw new SmokeEvidenceError('Unexpected signed observation for an unknown delivery ID');
    if (delivery.rpc_event_id !== observation.eventId) {
      throw new SmokeEvidenceError(`Signed observation has a mismatched RPC event ID for delivery ${delivery.delivery_id}; expected ${delivery.rpc_event_id}`);
    }
    if (observed.has(delivery.delivery_id)) {
      throw new SmokeEvidenceError(`Duplicate signed observation for RPC event ${delivery.rpc_event_id} and delivery ${delivery.delivery_id}`);
    }
    observed.add(delivery.delivery_id);
  }

  return events.map((event) => {
    const delivery = byEvent.get(event.rpc_event_id);
    if (!delivery) throw new SmokeEvidenceError(`Missing database delivery for RPC event ${event.rpc_event_id}`);
    if (!observed.has(delivery.delivery_id)) {
      throw new SmokeEvidenceError(`Missing signed observation for RPC event ${event.rpc_event_id} and delivery ${delivery.delivery_id}`);
    }
    if (delivery.http_status !== 202) {
      throw new SmokeEvidenceError(`Expected recorded HTTP 202 for delivery ${delivery.delivery_id}; found ${delivery.http_status ?? 'no acknowledged attempt'}`);
    }
    return {
      network: event.network,
      contract_id: event.contract_id,
      transaction_hash: event.tx_hash,
      ledger: Number(event.ledger),
      rpc_event_id: event.rpc_event_id,
      signature_verification: 'verified',
      http_status: delivery.http_status,
      processing_receipt: 'unconfirmed',
    };
  });
}
