import { createHash, createHmac } from 'node:crypto';

/**
 * Dead-letter queue for indexer events that keep failing processing.
 *
 * Issue #1491: "Events that fail indexer processing 3 times are moved to a
 * DLQ in SQS for manual inspection and replay."
 *
 * The repo has no AWS SDK dependency, so the SQS publisher below speaks the
 * SQS JSON API directly over HTTPS, signed with AWS Signature Version 4
 * using only node:crypto. Configure it with:
 *
 *   INDEXER_DLQ_SQS_URL        e.g. https://sqs.us-east-1.amazonaws.com/123456789012/indexer-dlq
 *   AWS_REGION                 optional; parsed from the queue URL if unset
 *   AWS_ACCESS_KEY_ID          required for SQS publishing
 *   AWS_SECRET_ACCESS_KEY      required for SQS publishing
 *   AWS_SESSION_TOKEN          optional, for temporary credentials
 *
 * Manual inspection is done in the AWS SQS console; replay is either the
 * console's DLQ redrive or HorizonIndexer.replayDeadLetter() with the
 * message body. For local development/tests, InMemoryDeadLetterQueue
 * provides the same publish/list/replay surface without AWS.
 */

export const MAX_EVENT_ATTEMPTS = 3;

const sha256Hex = (data) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest();

function signingKey(secretAccessKey, dateStamp, region, service) {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/** Parse the AWS region out of an SQS queue URL, or return null. */
export function regionFromQueueUrl(queueUrl) {
  try {
    const host = new URL(queueUrl).hostname; // sqs.<region>.amazonaws.com
    const parts = host.split('.');
    return parts[0] === 'sqs' && parts.length > 2 ? parts[1] : null;
  } catch {
    return null;
  }
}

/**
 * Create a publisher that sends dead-letter messages to an SQS queue.
 *
 * @param {object} options
 * @param {string} options.queueUrl
 * @param {string} [options.region]
 * @param {string} options.accessKeyId
 * @param {string} options.secretAccessKey
 * @param {string} [options.sessionToken]
 * @param {Function} [options.fetchImpl] - defaults to global fetch (tests inject a stub)
 * @param {Function} [options.now] - defaults to () => new Date()
 * @returns {{ publish(message: object): Promise<{messageId: string|null}> }}
 */
export function createSqsDeadLetterPublisher(options = {}) {
  const {
    queueUrl,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    fetchImpl = globalThis.fetch,
    now = () => new Date(),
  } = options;
  const region = options.region || regionFromQueueUrl(queueUrl);

  if (!queueUrl) throw new Error('SQS dead-letter publisher requires a queueUrl');
  if (!region) throw new Error('SQS dead-letter publisher requires a region (set AWS_REGION)');
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('SQS dead-letter publisher requires AWS credentials');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('SQS dead-letter publisher requires fetch (Node >= 18)');
  }

  const endpoint = `https://sqs.${region}.amazonaws.com/`;

  return {
    async publish(message) {
      const body = JSON.stringify({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(message),
        MessageAttributes: {
          eventId: { DataType: 'String', StringValue: String(message.eventId ?? '') },
          contractId: { DataType: 'String', StringValue: String(message.contractId ?? '') },
          attempts: { DataType: 'Number', StringValue: String(message.attempts ?? '') },
        },
      });

      const date = now();
      const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
      const dateStamp = amzDate.slice(0, 8);

      const headers = {
        'content-type': 'application/x-amz-json-1.0',
        host: new URL(endpoint).hostname,
        'x-amz-date': amzDate,
        'x-amz-target': 'AmazonSQS.SendMessage',
      };
      if (sessionToken) headers['x-amz-security-token'] = sessionToken;

      const signedHeaderNames = Object.keys(headers).sort();
      const canonicalHeaders = signedHeaderNames.map((n) => `${n}:${headers[n]}\n`).join('');
      const canonicalRequest = [
        'POST',
        '/',
        '',
        canonicalHeaders,
        signedHeaderNames.join(';'),
        sha256Hex(body),
      ].join('\n');

      const credentialScope = `${dateStamp}/${region}/sqs/aws4_request`;
      const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest),
      ].join('\n');

      const signature = createHmac(
        'sha256',
        signingKey(secretAccessKey, dateStamp, region, 'sqs')
      )
        .update(stringToSign, 'utf8')
        .digest('hex');

      headers.authorization =
        `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
        `SignedHeaders=${signedHeaderNames.join(';')}, Signature=${signature}`;

      const response = await fetchImpl(endpoint, { method: 'POST', headers, body });
      const text = typeof response.text === 'function' ? await response.text() : '';
      if (!response.ok) {
        throw new Error(
          `SQS SendMessage failed (${response.status}): ${text.slice(0, 300)}`
        );
      }
      let messageId = null;
      try {
        messageId = JSON.parse(text).MessageId ?? null;
      } catch {
        // SQS returned a non-JSON success body; message was still accepted.
      }
      return { messageId };
    },
  };
}

/**
 * In-memory DLQ with the same publish surface, for local development and
 * tests. Supports manual inspection (list) and replay.
 */
export class InMemoryDeadLetterQueue {
  constructor() {
    this.messages = [];
  }

  async publish(message) {
    const stored = { ...message, messageId: `local-${this.messages.length + 1}` };
    this.messages.push(stored);
    return { messageId: stored.messageId };
  }

  list() {
    return [...this.messages];
  }

  /**
   * Replay every queued message through `handler(message)`. Messages the
   * handler accepts are removed; failures stay queued for inspection.
   *
   * @returns {Promise<{replayed: number, remaining: number}>}
   */
  async replayAll(handler) {
    const remaining = [];
    let replayed = 0;
    for (const message of this.messages) {
      try {
        await handler(message);
        replayed += 1;
      } catch {
        remaining.push(message);
      }
    }
    this.messages = remaining;
    return { replayed, remaining: remaining.length };
  }
}

/**
 * Build the dead-letter publisher from environment configuration.
 * Returns null when INDEXER_DLQ_SQS_URL is not set, so the indexer can
 * fail loudly instead of silently dropping poison events.
 */
export function deadLetterPublisherFromEnv(env = process.env) {
  const queueUrl = env.INDEXER_DLQ_SQS_URL;
  if (!queueUrl) return null;
  return createSqsDeadLetterPublisher({
    queueUrl,
    region: env.AWS_REGION || env.AWS_DEFAULT_REGION,
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    sessionToken: env.AWS_SESSION_TOKEN,
  });
}
