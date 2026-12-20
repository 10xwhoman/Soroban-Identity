import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { appendNotificationLog } from '../notification-log.js';

const EVENT_NAMES = new Map([
  ['issued', 'credential.issued'],
  ['issue', 'credential.issued'],
  ['revoked', 'credential.revoked'],
  ['revoke', 'credential.revoked'],
  ['suspended', 'credential.suspended'],
  ['renewed', 'credential.renewed'],
  ['created', 'did.created'],
  ['updated', 'did.updated'],
  ['deact', 'did.deactivated'],
  ['deactivated', 'did.deactivated'],
]);

function subscriberPath(config) {
  return config.notificationSubscribersPath || path.join(config.dataDir, 'notification-subscribers.json');
}

async function readSubscribers(config) {
  try {
    const parsed = JSON.parse(await fs.readFile(subscriberPath(config), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function writeSubscribers(config, subscribers) {
  await fs.mkdir(path.dirname(subscriberPath(config)), { recursive: true });
  await fs.writeFile(subscriberPath(config), JSON.stringify(subscribers, null, 2), 'utf8');
}

function eventName(event) {
  const topics = Array.isArray(event?.topics) ? event.topics : [];
  const raw = topics.find((topic) => typeof topic === 'string')?.toLowerCase();
  return EVENT_NAMES.get(raw) || (event?.type ? `contract.${event.type}` : null);
}

export class IndexerNotificationService {
  constructor(config, { webhookService = null, emailSender = null, logger = console } = {}) {
    this.config = config;
    this.webhookService = webhookService;
    this.emailSender = emailSender;
    this.logger = logger;
    this.delivered = new Set();
  }

  async subscribe({ channel, target, events = ['*'], metadata = {} }) {
    if (!['email', 'webhook'].includes(channel)) throw new Error('channel must be email or webhook');
    if (!target || typeof target !== 'string') throw new Error('subscriber target is required');
    const subscribers = await readSubscribers(this.config);
    const record = {
      id: `sub_${crypto.randomUUID()}`,
      channel,
      target,
      events: Array.isArray(events) && events.length ? events : ['*'],
      metadata,
      active: true,
      createdAt: new Date().toISOString(),
    };
    subscribers.push(record);
    await writeSubscribers(this.config, subscribers);
    return record;
  }

  async unsubscribe(id) {
    const subscribers = await readSubscribers(this.config);
    const next = subscribers.filter((subscriber) => subscriber.id !== id);
    if (next.length === subscribers.length) return false;
    await writeSubscribers(this.config, next);
    return true;
  }

  async listSubscribers() {
    return readSubscribers(this.config);
  }

  async handleEvent(event) {
    const name = eventName(event);
    if (!name || !event?.id) return { eventId: event?.id ?? null, delivered: 0, skipped: true };
    if (this.delivered.has(event.id)) return { eventId: event.id, delivered: 0, duplicate: true };
    this.delivered.add(event.id);
    const payload = { eventId: event.id, event: name, ledger: event.ledger, contractId: event.contract_id, data: event.value };
    const subscribers = await readSubscribers(this.config);
    let delivered = 0;
    for (const subscriber of subscribers) {
      if (!subscriber.active || (!subscriber.events.includes('*') && !subscriber.events.includes(name))) continue;
      try {
        if (subscriber.channel === 'webhook' && this.webhookService) {
          await this.webhookService.trigger(name, payload);
        } else if (subscriber.channel === 'email' && this.emailSender) {
          await this.emailSender({ to: subscriber.target, event: name, payload, metadata: subscriber.metadata });
        } else {
          await appendNotificationLog(this.config, { eventId: event.id, channel: subscriber.channel, target: subscriber.target, status: 'skipped', error: 'channel_not_configured' });
          continue;
        }
        delivered += 1;
        await appendNotificationLog(this.config, { eventId: event.id, channel: subscriber.channel, target: subscriber.target, status: 'delivered' });
      } catch (error) {
        await appendNotificationLog(this.config, { eventId: event.id, channel: subscriber.channel, target: subscriber.target, status: 'failed', error: error.message });
        this.logger.warn?.({ error: error.message, subscriberId: subscriber.id, eventId: event.id }, 'Indexer notification failed');
      }
    }
    return { eventId: event.id, event: name, delivered };
  }
}

export { eventName };
