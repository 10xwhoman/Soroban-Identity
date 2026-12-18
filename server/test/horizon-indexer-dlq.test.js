import assert from 'node:assert/strict';
import test from 'node:test';
import { HorizonIndexer, normalizeEvent } from '../src/horizon-indexer.js';
import {
  InMemoryDeadLetterQueue,
  MAX_EVENT_ATTEMPTS,
  createSqsDeadLetterPublisher,
  deadLetterPublisherFromEnv,
  regionFromQueueUrl,
} from '../src/indexer-dlq.js';

const silent = { info() {}, warn() {}, error() {} };
const ev = (id) => normalizeEvent({ id, contractId: 'C1', ledger: 1 });

function indexer({ failIds = new Set(), dlq = new InMemoryDeadLetterQueue(), ...opts } = {}) {
  const stored = [];
  const db = {
    async query(sql, params) {
      if (failIds.has(params[0])) throw new Error(`boom ${params[0]}`);
      stored.push(params[0]);
      return { rows: [] };
    },
  };
  const ix = new HorizonIndexer({
    db,
    contractIds: ['C1'],
    deadLetterPublisher: dlq,
    logger: silent,
    ...opts,
  });
  return { ix, dlq, stored, failIds };
}

test('event failing 3 times is dead-lettered and no longer blocks the batch', async () => {
  const alerts = [];
  const { ix, dlq, stored } = indexer({ failIds: new Set(['bad']) });
  ix.onDeadLetter = (m) => alerts.push(m);

  // Attempts 1 and 2 rethrow so the page is retried with backoff.
  await assert.rejects(() => ix.upsertEvents([ev('bad'), ev('good')]), /boom bad/);
  await assert.rejects(() => ix.upsertEvents([ev('bad'), ev('good')]), /boom bad/);

  // Third failure: moved to DLQ, good event in the same batch is stored.
  const count = await ix.upsertEvents([ev('bad'), ev('good')]);
  assert.equal(count, 1);
  assert.ok(stored.includes('good'));

  assert.equal(MAX_EVENT_ATTEMPTS, 3);
  const messages = dlq.list();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].eventId, 'bad');
  assert.equal(messages[0].contractId, 'C1');
  assert.equal(messages[0].attempts, 3);
  assert.match(messages[0].error, /boom bad/);
  assert.equal(messages[0].event.id, 'bad', 'raw event kept for inspection/replay');
  assert.equal(alerts.length, 1, 'alert hook fired');
  assert.equal(alerts[0].eventId, 'bad');

  // Later polls skip the dead-lettered event instead of re-queueing it.
  assert.equal(await ix.upsertEvents([ev('bad'), ev('good2')]), 1);
  assert.equal(dlq.list().length, 1);
});

test('without a DLQ publisher a poison event is kept for retry, never dropped', async () => {
  const { ix } = indexer({ failIds: new Set(['bad']), dlq: null });
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(() => ix.upsertEvents([ev('bad')]), /boom bad/);
  }
  assert.equal(ix.eventAttempts.get('bad'), 4);
  assert.equal(ix.deadLetteredEventIds.size, 0);
});

test('DLQ publish failure preserves the event for a later retry', async () => {
  const failingDlq = {
    async publish() {
      throw new Error('sqs unavailable');
    },
  };
  const { ix } = indexer({ failIds: new Set(['bad']), dlq: failingDlq });
  await assert.rejects(() => ix.upsertEvents([ev('bad')]), /boom bad/);
  await assert.rejects(() => ix.upsertEvents([ev('bad')]), /boom bad/);
  await assert.rejects(() => ix.upsertEvents([ev('bad')]), /sqs unavailable/);
  assert.equal(ix.deadLetteredEventIds.size, 0);
});

test('replayDeadLetter re-processes the raw event and clears tracking', async () => {
  const failIds = new Set(['bad']);
  const { ix, dlq, stored } = indexer({ failIds });
  await assert.rejects(() => ix.upsertEvents([ev('bad')]));
  await assert.rejects(() => ix.upsertEvents([ev('bad')]));
  await ix.upsertEvents([ev('bad')]);
  assert.equal(dlq.list().length, 1);

  failIds.delete('bad'); // underlying problem fixed
  const { replayed, remaining } = await dlq.replayAll((m) => ix.replayDeadLetter(m));
  assert.equal(replayed, 1);
  assert.equal(remaining, 0);
  assert.ok(stored.includes('bad'));
  assert.equal(ix.deadLetteredEventIds.size, 0);
  assert.equal(ix.eventAttempts.size, 0);
});

test('SQS publisher signs SendMessage and posts the dead-letter body', async () => {
  const calls = [];
  const publisher = createSqsDeadLetterPublisher({
    queueUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/indexer-dlq',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => '{"MessageId":"msg-1"}' };
    },
    now: () => new Date('2026-12-18T12:00:00Z'),
  });

  const { messageId } = await publisher.publish({
    eventId: 'bad',
    contractId: 'C1',
    attempts: 3,
    error: 'boom',
    event: { id: 'bad' },
  });

  assert.equal(messageId, 'msg-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://sqs.eu-west-1.amazonaws.com/');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['x-amz-target'], 'AmazonSQS.SendMessage');
  assert.match(
    calls[0].init.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261218\/eu-west-1\/sqs\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/
  );
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.QueueUrl, 'https://sqs.eu-west-1.amazonaws.com/123456789012/indexer-dlq');
  assert.equal(JSON.parse(body.MessageBody).eventId, 'bad');
  assert.equal(body.MessageAttributes.attempts.StringValue, '3');
});

test('SQS publisher surfaces send failures', async () => {
  const publisher = createSqsDeadLetterPublisher({
    queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/indexer-dlq',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    fetchImpl: async () => ({ ok: false, status: 403, text: async () => 'AccessDenied' }),
  });
  await assert.rejects(() => publisher.publish({ eventId: 'x' }), /SQS SendMessage failed \(403\)/);
});

test('region parsing and env factory', () => {
  assert.equal(
    regionFromQueueUrl('https://sqs.ap-south-1.amazonaws.com/123/q'),
    'ap-south-1'
  );
  assert.equal(regionFromQueueUrl('not a url'), null);
  assert.equal(deadLetterPublisherFromEnv({}), null);
  const publisher = deadLetterPublisherFromEnv({
    INDEXER_DLQ_SQS_URL: 'https://sqs.us-east-1.amazonaws.com/123/indexer-dlq',
    AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'secret',
  });
  assert.equal(typeof publisher.publish, 'function');
});
