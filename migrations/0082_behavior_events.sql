-- Durable behavior events for taste inference.
--
-- These tables are an append-only log of *meaningful* actions. Routine playback
-- heartbeats are NOT stored here: they remain coalesced in the Redis
-- write-behind buffer and only update `user_state.watch_state`. A playback
-- session is finalized into a single lifecycle event, and explicit preference
-- changes / discovery interactions are recorded as they happen.
--
-- Keep raw facts with stable ids and timestamps. Higher-level interpretations
-- (interest scores, series caps, long/short horizons) belong to the taste
-- profiler and must not be baked into this log.

CREATE TABLE IF NOT EXISTS user_state.watch_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid REFERENCES identity.accounts(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES identity.profiles(id) ON DELETE CASCADE,
  item_id uuid REFERENCES content_items(id) ON DELETE SET NULL,
  title_item_id uuid REFERENCES content_items(id) ON DELETE SET NULL,
  media_type text NOT NULL,
  season_number integer,
  episode_number integer,
  event_type text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  position_seconds numeric,
  duration_seconds numeric,
  progress_bps integer,
  session_id text,
  client_event_id text,
  source_kind text,
  source_provider text,
  source_key text,
  rank integer,
  view_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotency: a retried client event must never append twice.
CREATE UNIQUE INDEX IF NOT EXISTS watch_events_client_event_idx
  ON user_state.watch_events (profile_id, client_event_id)
  WHERE client_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS watch_events_profile_history_idx
  ON user_state.watch_events (profile_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS watch_events_profile_session_idx
  ON user_state.watch_events (profile_id, session_id)
  WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS watch_events_profile_title_idx
  ON user_state.watch_events (profile_id, title_item_id, occurred_at DESC)
  WHERE title_item_id IS NOT NULL;

-- Discovery funnel: impressions, rail/list opens, search submissions and
-- result selections, and title-detail opens with their referrer. Stored
-- separately from playback state and queryable by view/query/source.
CREATE TABLE IF NOT EXISTS user_state.interaction_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid REFERENCES identity.accounts(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES identity.profiles(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  surface text,
  view_id text,
  query_id text,
  source_kind text,
  source_key text,
  item_id uuid REFERENCES content_items(id) ON DELETE SET NULL,
  rank integer,
  client_event_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS interaction_events_client_event_idx
  ON user_state.interaction_events (profile_id, client_event_id)
  WHERE client_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS interaction_events_profile_history_idx
  ON user_state.interaction_events (profile_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS interaction_events_profile_view_idx
  ON user_state.interaction_events (profile_id, view_id)
  WHERE view_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS interaction_events_profile_query_idx
  ON user_state.interaction_events (profile_id, query_id)
  WHERE query_id IS NOT NULL;
