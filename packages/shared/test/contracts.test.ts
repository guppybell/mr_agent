// Contract test for wave 0 shared additions (docs/BACKEND-REMAINING.md items 0.3 and 0.5).
// Names and values here are the spine other packages code against; change them only with the plan.
import { describe, expect, it } from 'vitest';
import {
  ENV,
  NOTIFY,
  QUEUES,
  type EngineEvent,
  type MetaWebhookJob,
} from '../src/index';

describe('queues (0.3)', () => {
  it('has the meta-webhook queue', () => {
    expect(QUEUES.metaWebhook).toBe('meta-webhook');
  });

  it('MetaWebhookJob carries the account and the stored event id', () => {
    const job: MetaWebhookJob = { accountId: 'acc', eventId: 'evt' };
    expect(job.accountId).toBe('acc');
    expect(job.eventId).toBe('evt');
  });
});

describe('config (0.3)', () => {
  it('lists the Meta and internal service variables', () => {
    expect(Object.keys(ENV)).toEqual(
      expect.arrayContaining(['META_VERIFY_TOKEN', 'META_APP_ID', 'DOC_PARSER_URL', 'EMBEDDINGS_URL']),
    );
  });

  it('has the ui NOTIFY channel next to inbox and outbox', () => {
    expect(NOTIFY.inbox).toBe('inbox');
    expect(NOTIFY.outbox).toBe('outbox');
    expect(NOTIFY.ui).toBe('ui');
  });
});

describe('engine events (0.5)', () => {
  it('has caught_up with no payload', () => {
    const e: EngineEvent = { type: 'caught_up' };
    expect(e.type).toBe('caught_up');
  });

  it('has chats with jid, name and kind for the privacy picker', () => {
    const e: EngineEvent = {
      type: 'chats',
      chats: [
        { jid: '1@g.us', name: 'Team', kind: 'group' },
        { jid: '2@s.whatsapp.net', name: null, kind: 'dm' },
      ],
    };
    if (e.type !== 'chats') throw new Error('narrowing failed');
    expect(e.chats).toHaveLength(2);
    expect(e.chats[0]).toEqual({ jid: '1@g.us', name: 'Team', kind: 'group' });
    expect(e.chats[1].name).toBeNull();
  });
});
