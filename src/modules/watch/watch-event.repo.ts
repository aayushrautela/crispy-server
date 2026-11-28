import type { DbClient } from '../../lib/db.js';
import { requireDbIsoString } from '../../lib/time.js';

export type WatchEventRecord = {
  id: string;
  profileId: string;
  itemId: string | null;
  titleItemId: string | null;
  mediaType: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  eventType: string;
  occurredAt: string;
  positionSeconds: number | null;
  durationSeconds: number | null;
  progressBps: number | null;
  sessionId: string | null;
  clientEventId: string | null;
  sourceKind: string | null;
  sourceProvider: string | null;
  sourceKey: string | null;
  rank: number | null;
  viewId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type InteractionEventRecord = {
  id: string;
  profileId: string;
  eventType: string;
  occurredAt: string;
  surface: string | null;
  viewId: string | null;
  queryId: string | null;
  sourceKind: string | null;
  sourceKey: string | null;
  itemId: string | null;
  rank: number | null;
  clientEventId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
};

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function mapWatchEvent(row: Record<string, unknown>): WatchEventRecord {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    itemId: nullableText(row.item_id),
    titleItemId: nullableText(row.title_item_id),
    mediaType: String(row.media_type),
    seasonNumber: nullableNumber(row.season_number),
    episodeNumber: nullableNumber(row.episode_number),
    eventType: String(row.event_type),
    occurredAt: requireDbIsoString(row.occurred_at as Date | string, 'watch_events.occurred_at'),
    positionSeconds: nullableNumber(row.position_seconds),
    durationSeconds: nullableNumber(row.duration_seconds),
    progressBps: nullableNumber(row.progress_bps),
    sessionId: nullableText(row.session_id),
    clientEventId: nullableText(row.client_event_id),
    sourceKind: nullableText(row.source_kind),
    sourceProvider: nullableText(row.source_provider),
    sourceKey: nullableText(row.source_key),
    rank: nullableNumber(row.rank),
    viewId: nullableText(row.view_id),
    payload: (row.payload as Record<string, unknown> | undefined) ?? {},
    createdAt: requireDbIsoString(row.created_at as Date | string, 'watch_events.created_at'),
  };
}

function mapInteractionEvent(row: Record<string, unknown>): InteractionEventRecord {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    eventType: String(row.event_type),
    occurredAt: requireDbIsoString(row.occurred_at as Date | string, 'interaction_events.occurred_at'),
    surface: nullableText(row.surface),
    viewId: nullableText(row.view_id),
    queryId: nullableText(row.query_id),
    sourceKind: nullableText(row.source_kind),
    sourceKey: nullableText(row.source_key),
    itemId: nullableText(row.item_id),
    rank: nullableNumber(row.rank),
    clientEventId: nullableText(row.client_event_id),
    payload: (row.payload as Record<string, unknown> | undefined) ?? {},
    createdAt: requireDbIsoString(row.created_at as Date | string, 'interaction_events.created_at'),
  };
}

const WATCH_EVENT_COLUMNS = `
  id, profile_id, item_id, title_item_id, media_type, season_number, episode_number,
  event_type, occurred_at, position_seconds, duration_seconds, progress_bps,
  session_id, client_event_id, source_kind, source_provider, source_key, rank, view_id,
  payload, created_at
`;

const INTERACTION_EVENT_COLUMNS = `
  id, profile_id, event_type, occurred_at, surface, view_id, query_id, source_kind,
  source_key, item_id, rank, client_event_id, payload, created_at
`;

export type AppendWatchEventParams = {
  accountId?: string | null;
  profileId: string;
  itemId?: string | null;
  titleItemId?: string | null;
  mediaType: string;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  eventType: string;
  occurredAt: string;
  positionSeconds?: number | null;
  durationSeconds?: number | null;
  progressBps?: number | null;
  sessionId?: string | null;
  clientEventId?: string | null;
  sourceKind?: string | null;
  sourceProvider?: string | null;
  sourceKey?: string | null;
  rank?: number | null;
  viewId?: string | null;
  payload?: Record<string, unknown>;
};

export type AppendInteractionEventParams = {
  accountId?: string | null;
  profileId: string;
  eventType: string;
  occurredAt: string;
  surface?: string | null;
  viewId?: string | null;
  queryId?: string | null;
  sourceKind?: string | null;
  sourceKey?: string | null;
  itemId?: string | null;
  rank?: number | null;
  clientEventId?: string | null;
  payload?: Record<string, unknown>;
};

/**
 * Append-only behavior event repository. Both append methods are idempotent on
 * (profile_id, client_event_id) so a retried event is stored once. Returns the
 * inserted row, or null when an identical event was already recorded.
 */
export class WatchEventRepository {
  async appendWatchEvent(client: DbClient, params: AppendWatchEventParams): Promise<WatchEventRecord | null> {
    const result = await client.query(
      `
        INSERT INTO user_state.watch_events (
          account_id, profile_id, item_id, title_item_id, media_type,
          season_number, episode_number, event_type, occurred_at,
          position_seconds, duration_seconds, progress_bps,
          session_id, client_event_id, source_kind, source_provider, source_key,
          rank, view_id, payload
        )
        VALUES (
          $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
          $6, $7, $8, $9::timestamptz,
          $10, $11, $12,
          $13, $14, $15, $16, $17,
          $18, $19, $20::jsonb
        )
        ON CONFLICT (profile_id, client_event_id) WHERE client_event_id IS NOT NULL DO NOTHING
        RETURNING ${WATCH_EVENT_COLUMNS}
      `,
      [
        params.accountId ?? null,
        params.profileId,
        params.itemId ?? null,
        params.titleItemId ?? null,
        params.mediaType,
        params.seasonNumber ?? null,
        params.episodeNumber ?? null,
        params.eventType,
        params.occurredAt,
        params.positionSeconds ?? null,
        params.durationSeconds ?? null,
        params.progressBps ?? null,
        params.sessionId ?? null,
        params.clientEventId ?? null,
        params.sourceKind ?? null,
        params.sourceProvider ?? null,
        params.sourceKey ?? null,
        params.rank ?? null,
        params.viewId ?? null,
        JSON.stringify(params.payload ?? {}),
      ],
    );
    const row = result.rows[0];
    return row ? mapWatchEvent(row) : null;
  }

  async appendInteractionEvent(
    client: DbClient,
    params: AppendInteractionEventParams,
  ): Promise<InteractionEventRecord | null> {
    const result = await client.query(
      `
        INSERT INTO user_state.interaction_events (
          account_id, profile_id, event_type, occurred_at, surface, view_id,
          query_id, source_kind, source_key, item_id, rank, client_event_id, payload
        )
        VALUES (
          $1::uuid, $2::uuid, $3, $4::timestamptz, $5, $6,
          $7, $8, $9, $10::uuid, $11, $12, $13::jsonb
        )
        ON CONFLICT (profile_id, client_event_id) WHERE client_event_id IS NOT NULL DO NOTHING
        RETURNING ${INTERACTION_EVENT_COLUMNS}
      `,
      [
        params.accountId ?? null,
        params.profileId,
        params.eventType,
        params.occurredAt,
        params.surface ?? null,
        params.viewId ?? null,
        params.queryId ?? null,
        params.sourceKind ?? null,
        params.sourceKey ?? null,
        params.itemId ?? null,
        params.rank ?? null,
        params.clientEventId ?? null,
        JSON.stringify(params.payload ?? {}),
      ],
    );
    const row = result.rows[0];
    return row ? mapInteractionEvent(row) : null;
  }

  /** Bounded, profile-scoped read for the future taste engine. */
  async listWatchEvents(
    client: DbClient,
    profileId: string,
    limit: number,
    beforeOccurredAt?: string | null,
  ): Promise<WatchEventRecord[]> {
    const params: unknown[] = [profileId, limit];
    let cursor = '';
    if (beforeOccurredAt) {
      params.push(beforeOccurredAt);
      cursor = ` AND occurred_at < $3::timestamptz`;
    }
    const result = await client.query(
      `SELECT ${WATCH_EVENT_COLUMNS} FROM user_state.watch_events
        WHERE profile_id = $1::uuid${cursor}
        ORDER BY occurred_at DESC, id DESC
        LIMIT $2`,
      params,
    );
    return result.rows.map((row) => mapWatchEvent(row));
  }

  async listInteractionEvents(
    client: DbClient,
    profileId: string,
    limit: number,
    beforeOccurredAt?: string | null,
  ): Promise<InteractionEventRecord[]> {
    const params: unknown[] = [profileId, limit];
    let cursor = '';
    if (beforeOccurredAt) {
      params.push(beforeOccurredAt);
      cursor = ` AND occurred_at < $3::timestamptz`;
    }
    const result = await client.query(
      `SELECT ${INTERACTION_EVENT_COLUMNS} FROM user_state.interaction_events
        WHERE profile_id = $1::uuid${cursor}
        ORDER BY occurred_at DESC, id DESC
        LIMIT $2`,
      params,
    );
    return result.rows.map((row) => mapInteractionEvent(row));
  }
}
