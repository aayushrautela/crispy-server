import test from 'node:test';
import assert from 'node:assert/strict';
import { seedTestEnv } from '../../test-helpers.js';

seedTestEnv();

const { WatchEventRepository } = await import('./watch-event.repo.js');

const PROFILE_ID = '11111111-1111-1111-1111-111111111111';
const ITEM_ID = '22222222-2222-2222-2222-222222222222';
const OCCURRED_AT = '2024-01-01T00:00:00.000Z';

type CapturedQuery = { text: string; values: unknown[] };

function fakeClient(rows: Record<string, unknown>[]): { client: never; queries: CapturedQuery[] } {
  const queries: CapturedQuery[] = [];
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      queries.push({ text, values });
      return { rows };
    },
  } as never;
  return { client, queries };
}

function watchEventRow(values: unknown[]): Record<string, unknown> {
  return {
    id: 'event-1',
    profile_id: values[1],
    item_id: values[2],
    title_item_id: values[3],
    media_type: values[4],
    season_number: values[5],
    episode_number: values[6],
    event_type: values[7],
    occurred_at: values[8],
    position_seconds: values[9],
    duration_seconds: values[10],
    progress_bps: values[11],
    session_id: values[12],
    client_event_id: values[13],
    source_kind: values[14],
    source_provider: values[15],
    source_key: values[16],
    rank: values[17],
    view_id: values[18],
    payload: JSON.parse(String(values[19] ?? '{}')),
    created_at: OCCURRED_AT,
  };
}

test('appendWatchEvent aligns placeholders and maps the row', async () => {
  const repository = new WatchEventRepository();
  let captured: CapturedQuery | null = null;
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      captured = { text, values };
      return { rows: [watchEventRow(values)] };
    },
  } as never;

  const result = await repository.appendWatchEvent(client, {
    accountId: '33333333-3333-3333-3333-333333333333',
    profileId: PROFILE_ID,
    itemId: ITEM_ID,
    titleItemId: ITEM_ID,
    mediaType: 'episode',
    seasonNumber: 2,
    episodeNumber: 5,
    eventType: 'playback_completed',
    occurredAt: OCCURRED_AT,
    positionSeconds: 100,
    durationSeconds: 120,
    progressBps: 8333,
    sessionId: 'session-1',
    clientEventId: 'client-1',
    sourceKind: 'rail',
    sourceProvider: 'tmdb',
    sourceKey: 'because-you-watched',
    rank: 3,
    viewId: 'view-1',
    payload: { source: 'test' },
  });

  assert.ok(captured);
  const query = captured as CapturedQuery;
  assert.match(query.text, /INSERT INTO user_state\.watch_events/);
  assert.match(query.text, /ON CONFLICT \(profile_id, client_event_id\) WHERE client_event_id IS NOT NULL DO NOTHING/);
  assert.equal(query.values.length, 20);
  assert.equal(query.values[1], PROFILE_ID);
  assert.equal(query.values[7], 'playback_completed');
  assert.equal(query.values[13], 'client-1');
  assert.deepEqual(JSON.parse(String(query.values[19])), { source: 'test' });

  assert.ok(result);
  assert.equal(result.eventType, 'playback_completed');
  assert.equal(result.mediaType, 'episode');
  assert.equal(result.seasonNumber, 2);
  assert.equal(result.episodeNumber, 5);
  assert.equal(result.sessionId, 'session-1');
  assert.equal(result.viewId, 'view-1');
  assert.equal(result.rank, 3);
  assert.deepEqual(result.payload, { source: 'test' });
  assert.equal(result.occurredAt, OCCURRED_AT);
});

test('appendWatchEvent returns null when a duplicate is ignored', async () => {
  const repository = new WatchEventRepository();
  const { client } = fakeClient([]);
  const result = await repository.appendWatchEvent(client, {
    profileId: PROFILE_ID,
    mediaType: 'movie',
    eventType: 'mark_watched',
    occurredAt: OCCURRED_AT,
    clientEventId: 'duplicate',
  });
  assert.equal(result, null);
});

test('appendInteractionEvent aligns placeholders and maps the row', async () => {
  const repository = new WatchEventRepository();
  let captured: CapturedQuery | null = null;
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      captured = { text, values };
      const row = {
        id: 'interaction-1',
        profile_id: values[1],
        event_type: values[2],
        occurred_at: values[3],
        surface: values[4],
        view_id: values[5],
        query_id: values[6],
        source_kind: values[7],
        source_key: values[8],
        item_id: values[9],
        rank: values[10],
        client_event_id: values[11],
        payload: JSON.parse(String(values[12] ?? '{}')),
        created_at: OCCURRED_AT,
      };
      return { rows: [row] };
    },
  } as never;

  const result = await repository.appendInteractionEvent(client, {
    profileId: PROFILE_ID,
    eventType: 'search_result_selected',
    occurredAt: OCCURRED_AT,
    surface: 'search',
    viewId: 'view-9',
    queryId: 'query-9',
    sourceKind: 'search',
    sourceKey: 'search-results',
    itemId: ITEM_ID,
    rank: 4,
    clientEventId: 'interaction-1',
    payload: { query: 'comedy' },
  });

  assert.ok(captured);
  const query = captured as CapturedQuery;
  assert.match(query.text, /INSERT INTO user_state\.interaction_events/);
  assert.match(query.text, /ON CONFLICT \(profile_id, client_event_id\) WHERE client_event_id IS NOT NULL DO NOTHING/);
  assert.equal(query.values.length, 13);
  assert.equal(query.values[2], 'search_result_selected');
  assert.equal(query.values[10], 4);
  assert.deepEqual(JSON.parse(String(query.values[12])), { query: 'comedy' });

  assert.ok(result);
  assert.equal(result.eventType, 'search_result_selected');
  assert.equal(result.surface, 'search');
  assert.equal(result.queryId, 'query-9');
  assert.equal(result.itemId, ITEM_ID);
  assert.equal(result.rank, 4);
  assert.deepEqual(result.payload, { query: 'comedy' });
});

test('list methods scope by profile, cursor, and limit', async () => {
  const repository = new WatchEventRepository();
  const { client, queries } = fakeClient([]);

  await repository.listWatchEvents(client, PROFILE_ID, 25, OCCURRED_AT);
  await repository.listInteractionEvents(client, PROFILE_ID, 10);

  assert.equal(queries.length, 2);
  const listWatch = queries[0]!;
  const listInteraction = queries[1]!;
  assert.match(listWatch.text, /FROM user_state\.watch_events/);
  assert.match(listWatch.text, /occurred_at < \$3::timestamptz/);
  assert.match(listWatch.text, /ORDER BY occurred_at DESC, id DESC/);
  assert.deepEqual(listWatch.values, [PROFILE_ID, 25, OCCURRED_AT]);

  assert.match(listInteraction.text, /FROM user_state\.interaction_events/);
  assert.doesNotMatch(listInteraction.text, /occurred_at < \$3/);
  assert.deepEqual(listInteraction.values, [PROFILE_ID, 10]);
});
