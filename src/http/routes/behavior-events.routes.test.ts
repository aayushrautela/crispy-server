import test from 'node:test';
import assert from 'node:assert/strict';
import type { BehaviorEventsRoutesDeps } from './behavior-events.routes.js';
import type { ProfileRecord } from '../../modules/profiles/profile-local.service.js';
import { HttpError } from '../../lib/errors.js';
import { seedTestEnv, buildTestApp } from '../../test-helpers.js';

seedTestEnv();

const TEST_OWNED_PROFILE: ProfileRecord = {
  id: 'profile-1',
  name: 'Member',
  interfaceLanguage: 'en',
  region: null,
  avatarUrl: null,
  isAdmin: false,
  requirePinToAddProfiles: false,
  hasPin: false,
  isKids: false,
  sortOrder: 1,
  createdByUserId: 'user-1',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

function makeOwnershipStub(
  ownedProfileIds: string[] = ['profile-1'],
): NonNullable<BehaviorEventsRoutesDeps['profileService']> {
  return {
    async requireOwnedProfile(_authSubject: string, profileId: string) {
      if (ownedProfileIds.includes(profileId)) return TEST_OWNED_PROFILE;
      throw new HttpError(404, 'Profile not found.');
    },
  } as NonNullable<BehaviorEventsRoutesDeps['profileService']>;
}

const INTERACTION_ROW = {
  id: '00000000000040008000000000000010',
  profile_id: 'profile-1',
  event_type: 'search_result_selected',
  occurred_at: '2026-11-20T10:00:00.000Z',
  surface: 'search',
  view_id: 'view-1',
  query_id: 'query-1',
  source_kind: 'search',
  source_key: 'search-results',
  item_id: '00000000000040008000000000000001',
  rank: 3,
  client_event_id: 'event-1',
  payload: { rank: 3 },
  created_at: '2026-11-20T10:00:00.000Z',
};

test('POST /behavior/interactions records a meaningful interaction event', async (t) => {
  const { db } = await import('../../lib/db.js');
  const captured: { text: string; values: unknown[] }[] = [];
  t.mock.method(db, 'connect', async () => ({
    query: async (text: string, values?: unknown[]) => {
      captured.push({ text, values: values ?? [] });
      return { rows: [INTERACTION_ROW] };
    },
    release() {},
  }));
  const { registerBehaviorEventsRoutes } = await import('./behavior-events.routes.js');
  const app = await buildTestApp((a) =>
    registerBehaviorEventsRoutes(a, { profileService: makeOwnershipStub() }),
  );
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/v1/profiles/profile-1/behavior/interactions',
    headers: { authorization: 'Bearer test' },
    payload: {
      eventType: 'search_result_selected',
      occurredAt: '2026-11-20T10:00:00.000Z',
      surface: 'search',
      viewId: 'view-1',
      queryId: 'query-1',
      sourceKind: 'search',
      sourceKey: 'search-results',
      itemId: '00000000000040008000000000000001',
      rank: 3,
      clientEventId: 'event-1',
      payload: { rank: 3 },
    },
  });

  assert.equal(res.statusCode, 200);
  const body = res.json() as { data: { accepted: boolean; recorded: boolean } };
  assert.equal(body.data.accepted, true);
  assert.equal(body.data.recorded, true);
  const insert = captured.find((c) => c.text.includes('INSERT INTO user_state.interaction_events'));
  assert.ok(insert, 'expected an interaction_events INSERT');
});

test('POST /behavior/interactions rejects a missing eventType', async (t) => {
  const { db } = await import('../../lib/db.js');
  t.mock.method(db, 'connect', async () => ({
    query: async () => ({ rows: [] }),
    release() {},
  }));
  const { registerBehaviorEventsRoutes } = await import('./behavior-events.routes.js');
  const app = await buildTestApp((a) =>
    registerBehaviorEventsRoutes(a, { profileService: makeOwnershipStub() }),
  );
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/v1/profiles/profile-1/behavior/interactions',
    headers: { authorization: 'Bearer test' },
    payload: { surface: 'home' },
  });

  assert.equal(res.statusCode, 400);
});

test('GET /behavior/events returns a bounded profile-scoped export', async (t) => {
  const { db } = await import('../../lib/db.js');
  const captured: string[] = [];
  t.mock.method(db, 'connect', async () => ({
    query: async (text: string) => {
      captured.push(text);
      return { rows: [] };
    },
    release() {},
  }));
  const { registerBehaviorEventsRoutes } = await import('./behavior-events.routes.js');
  const app = await buildTestApp((a) =>
    registerBehaviorEventsRoutes(a, { profileService: makeOwnershipStub() }),
  );
  t.after(() => app.close());

  const res = await app.inject({
    method: 'GET',
    url: '/v1/profiles/profile-1/behavior/events?limit=25',
    headers: { authorization: 'Bearer test' },
  });

  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    data: { watchEvents: unknown[]; interactionEvents: unknown[] };
  };
  assert.deepEqual(body.data.watchEvents, []);
  assert.deepEqual(body.data.interactionEvents, []);
  assert.ok(
    captured.some((text) => text.includes('FROM user_state.watch_events')),
    'expected a watch_events SELECT',
  );
  assert.ok(
    captured.some((text) => text.includes('FROM user_state.interaction_events')),
    'expected an interaction_events SELECT',
  );
});
