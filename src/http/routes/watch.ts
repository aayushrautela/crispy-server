import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  continueWatchingListRouteSchema,
  historyListRouteSchema,
  nextUpListRouteSchema,
  ratingsListRouteSchema,
  watchContinueWatchingDismissRouteSchema,
  watchEventsRouteSchema,
  watchHistoryItemDeleteRouteSchema,
  type WatchHistoryDeleteQuery,
  watchGenerationsRouteSchema,
  watchItemIdMutationRouteSchema,
  watchItemIdParamsRouteSchema,
  watchMutationRouteSchema,
  watchRatingItemIdMutationRouteSchema,
  watchStateRouteSchema,
  watchStatesRouteSchema,
  watchStreamRouteSchema,
  watchlistListRouteSchema,
  type WatchContinueWatchingDismissParams,
  type WatchEventBody,
  type WatchMutationBody,
  type WatchPaginationQuery,
  type WatchStateBatchBody,
  type WatchStateLookupContract,
} from '../contracts/watch.js';
import { LocalUserWatchService } from '../../modules/integrations/local-user-watch.service.js';
import { EpisodicFollowService } from '../../modules/watch/episodic-follow.service.js';
import { getPlaybackProgressBuffer } from '../../modules/watch/playback-progress-buffer.service.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { withDbClient } from '../../lib/db.js';
import { WatchCardHydrator } from '../../modules/watch/watch-card-hydrator.service.js';
import { MetadataLanguageService } from '../../modules/metadata/metadata-language.service.js';
import { MetadataCardService } from '../../modules/metadata/metadata-card.service.js';
import { toClientMediaCard } from '../../modules/metadata/client-media-card.mapper.js';
import { mutation, success } from '../response.js';
import type { WatchActionOutcome } from '../../modules/watch/watch.types.js';
import { assertPublicItemId, decodePublicItemId, encodePublicItemId } from '../../modules/identity/public-item-id.js';
import { ContentIdentityService } from '../../modules/identity/content-identity.service.js';
import { ContentIdentityRepository } from '../../modules/identity/content-identity.repo.js';
import { requireProfileUnlock } from '../plugins/profile-unlock-guard.js';
import { redis } from '../../lib/redis.js';
import { HttpError } from '../../lib/errors.js';
import { ProfileLocalService } from '../../modules/profiles/profile-local.service.js';
import { WatchEventRepository } from '../../modules/watch/watch-event.repo.js';

// Routine progress reports only update the coalesced resume point in Redis /
// watch_state. Everything else is a meaningful lifecycle event worth keeping
// in the durable log. Unknown event types are recorded, not silently dropped.
const ROUTINE_PLAYBACK_EVENTS = new Set([
  'playback_progress_snapshot',
  'playback_progress',
  'playback_heartbeat',
  'progress',
  'heartbeat',
  'position_update',
]);

function behaviorText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function behaviorInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function behaviorSource(payload: Record<string, unknown> | undefined) {
  const p = payload ?? {};
  return {
    sessionId: behaviorText(p.sessionId),
    sourceKind: behaviorText(p.sourceKind) ?? behaviorText(p.source),
    sourceKey: behaviorText(p.sourceKey) ?? behaviorText(p.railKey) ?? behaviorText(p.listKey),
    rank: behaviorInteger(p.rank ?? p.position),
    viewId: behaviorText(p.viewId),
  };
}

export interface WatchRoutesDeps {
  profilePinService?: {
    hasPin(profileId: string): Promise<boolean>;
  };
  profileService?: Pick<ProfileLocalService, 'requireOwnedProfile'>;
  patWatchReadRateLimitService?: PatWatchReadRateLimitService;
}

export interface PatWatchReadRateLimitDecision {
  allowed: boolean;
  retryAfterSeconds?: number;
  remaining?: number;
  resetAt?: Date;
}

export interface PatWatchReadRateLimitService {
  checkAndConsume(input: { key: string; method: string }): Promise<PatWatchReadRateLimitDecision>;
}

const PAT_WATCH_READS_RATE_LIMIT_PER_MINUTE = 60;

export class InMemoryPatWatchReadRateLimitService implements PatWatchReadRateLimitService {
  private readonly entries = new Map<string, { count: number; resetAt: Date }>();

  constructor(private readonly limitPerMinute: number = PAT_WATCH_READS_RATE_LIMIT_PER_MINUTE) {}

  async checkAndConsume(input: { key: string; method: string }): Promise<PatWatchReadRateLimitDecision> {
    const now = new Date();
    const windowSeconds = 60;
    const bucket = Math.floor(now.getTime() / (windowSeconds * 1000));
    const key = ['pat-watch-read-rate-limit', input.key, input.method.toUpperCase(), bucket].join(':');
    const existing = this.entries.get(key);
    const entry = existing && existing.resetAt > now
      ? { count: existing.count + 1, resetAt: existing.resetAt }
      : { count: 1, resetAt: new Date(now.getTime() + windowSeconds * 1000) };
    this.entries.set(key, entry);

    const remaining = Math.max(this.limitPerMinute - entry.count, 0);
    if (entry.count > this.limitPerMinute) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(Math.ceil((entry.resetAt.getTime() - now.getTime()) / 1000), 1),
        remaining,
        resetAt: entry.resetAt,
      };
    }

    return { allowed: true, remaining, resetAt: entry.resetAt };
  }
}

const defaultPatWatchReadRateLimitService = new InMemoryPatWatchReadRateLimitService();

const MAX_WATCH_STREAMS_PER_PROFILE = 5;
const activeWatchStreams = new Map<string, number>();

function acquireWatchStream(streamKey: string): boolean {
  const current = activeWatchStreams.get(streamKey) ?? 0;
  if (current >= MAX_WATCH_STREAMS_PER_PROFILE) {
    return false;
  }
  activeWatchStreams.set(streamKey, current + 1);
  return true;
}

function releaseWatchStream(streamKey: string): void {
  const current = activeWatchStreams.get(streamKey) ?? 0;
  if (current <= 1) {
    activeWatchStreams.delete(streamKey);
  } else {
    activeWatchStreams.set(streamKey, current - 1);
  }
}

export async function registerWatchRoutes(
  app: FastifyInstance,
  deps: WatchRoutesDeps = {}
): Promise<void> {
  const localUserWatchService = new LocalUserWatchService();
  const watchCardHydrator = new WatchCardHydrator();
  const metadataLanguageService = new MetadataLanguageService();
  const contentIdentityService = new ContentIdentityService();
  const contentIdentityRepo = new ContentIdentityRepository();
  const episodicFollowService = new EpisodicFollowService();
  const watchEventRepo = new WatchEventRepository();
  const { profilePinService } = deps;
  const profileService = deps.profileService ?? new ProfileLocalService();
  const patWatchReadRateLimitService = deps.patWatchReadRateLimitService ?? defaultPatWatchReadRateLimitService;

  async function assertProfileUnlocked(request: FastifyRequest, profileId: string) {
    if (!profilePinService) return;
    await requireProfileUnlock(request, profileId, { profilePinService });
  }

  // Explicit preferences are meaningful events. Recording is best-effort: a
  // logging failure must never block the underlying watch mutation.
  async function recordExplicitAction(input: {
    accountId: string | null | undefined;
    profileId: string;
    eventType: string;
    itemId: string;
    titleItemId?: string;
    mediaType: string;
    occurredAt?: string | null;
    payload?: Record<string, unknown>;
  }): Promise<void> {
    try {
      await withDbClient((client) => watchEventRepo.appendWatchEvent(client, {
        accountId: input.accountId ?? undefined,
        profileId: input.profileId,
        itemId: input.itemId,
        titleItemId: input.titleItemId ?? input.itemId,
        mediaType: input.mediaType,
        eventType: input.eventType,
        occurredAt: input.occurredAt ?? new Date().toISOString(),
        payload: input.payload ?? {},
      }));
    } catch (err) {
      logger.error({ err, profileId: input.profileId, eventType: input.eventType }, 'failed to append explicit watch action event');
    }
  }

  async function assertProfileOwned(authSubject: string | null | undefined, profileId: string): Promise<void> {
    if (!authSubject) {
      throw new HttpError(401, 'Authentication required.');
    }
    await profileService.requireOwnedProfile(authSubject, profileId);
  }

  async function enforcePatWatchReadRateLimit(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const actor = request.auth;
    if (actor?.type !== 'pat' || !actor.tokenId) return;
    const decision = await patWatchReadRateLimitService.checkAndConsume({
      key: `pat:${actor.tokenId}`,
      method: request.method,
    });
    if (!decision.allowed) {
      if (decision.retryAfterSeconds) {
        reply.header('Retry-After', String(decision.retryAfterSeconds));
      }
      if (decision.resetAt) {
        reply.header('X-RateLimit-Reset', decision.resetAt.toISOString());
      }
      if (typeof decision.remaining === 'number') {
        reply.header('X-RateLimit-Remaining', String(decision.remaining));
      }
      throw new HttpError(429, 'Rate limit exceeded.');
    }
    request.log.info({
      method: request.method,
      url: request.url,
      tokenId: actor.tokenId,
      appUserId: actor.appUserId,
    }, 'personal access token used for watch read');
  }

  app.post('/v1/profiles/:profileId/watch/events', { schema: watchEventsRouteSchema }, async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const body = (request.body ?? {}) as WatchEventBody;
    const seasonNumber = typeof body.seasonNumber === 'number' ? Math.trunc(body.seasonNumber) : null;
    const episodeNumber = typeof body.episodeNumber === 'number' ? Math.trunc(body.episodeNumber) : null;
    const { effectiveItemId, titleItemId, effectiveMediaType } = await withDbClient(async (client) => {
      const { publicTitleItemId, mediaType } = await contentIdentityService.resolveTitleItemIdForPlayableItemId(client, body.itemId!);
      const canonicalContentId = await contentIdentityService.canonicalizePlayableItemId(client, body.itemId!, {
        seasonNumber,
        episodeNumber,
      });
      let resolvedMediaType = toPlayableMediaType(mediaType);
      if (resolvedMediaType === 'show' && seasonNumber != null && episodeNumber != null) {
        resolvedMediaType = 'episode';
      }
      return {
        effectiveItemId: encodePublicItemId(canonicalContentId),
        titleItemId: decodePublicItemId(publicTitleItemId),
        effectiveMediaType: resolvedMediaType,
      };
    });
    logger.info(
      {
        profileId,
        bodyItemId: body.itemId,
        bodySeason: body.seasonNumber,
        bodyEpisode: body.episodeNumber,
        resolvedMediaType: effectiveMediaType,
        titleItemId,
        effectiveItemId,
        effectiveMediaType,
        bufferedSeason: seasonNumber,
        bufferedEpisode: episodeNumber,
        eventType: String(body.eventType ?? ''),
      },
      'watch/events received',
    );
    const occurredAt = typeof body.occurredAt === 'string' ? body.occurredAt : new Date().toISOString();
    await getPlaybackProgressBuffer(localUserWatchService).bufferProgress({
      accountId: actor.authSubject!,
      profileId,
      itemId: effectiveItemId,
      titleItemId,
      mediaType: effectiveMediaType,
      positionSeconds: typeof body.positionSeconds === 'number' ? body.positionSeconds : null,
      durationSeconds: typeof body.durationSeconds === 'number' ? body.durationSeconds : null,
      progressBps: null,
      seasonNumber,
      episodeNumber,
      lastActivityAt: occurredAt,
    });
    const eventType = behaviorText(body.eventType);
    if (eventType && !ROUTINE_PLAYBACK_EVENTS.has(eventType.toLowerCase())) {
      try {
        await withDbClient((client) => watchEventRepo.appendWatchEvent(client, {
          accountId: actor.authSubject,
          profileId,
          itemId: decodePublicItemId(effectiveItemId),
          titleItemId,
          mediaType: effectiveMediaType,
          seasonNumber,
          episodeNumber,
          eventType: eventType.toLowerCase(),
          occurredAt,
          positionSeconds: typeof body.positionSeconds === 'number' ? body.positionSeconds : null,
          durationSeconds: typeof body.durationSeconds === 'number' ? body.durationSeconds : null,
          clientEventId: behaviorText(body.clientEventId),
          ...behaviorSource(body.payload as Record<string, unknown> | undefined),
          payload: body.payload ?? {},
        }));
      } catch (err) {
        logger.error({ err, profileId, eventType }, 'failed to append watch lifecycle event');
      }
    }
    return mutation({ accepted: true, mode: 'synchronous' as const });
  });

  app.get('/v1/profiles/:profileId/watch/continue-watching', { schema: continueWatchingListRouteSchema }, async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserActor(request);
    app.requireScopes(request, ['watch:read']);
    await enforcePatWatchReadRateLimit(request, reply);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const query = (request.query ?? {}) as WatchPaginationQuery;
    const limit = Number(query.limit ?? 20);
    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const page = await localUserWatchService.listContinueWatchingPage({
      accountId: actor.authSubject!,
      profileId,
      limit,
      cursor: parseNullableString(query.cursor),
    });
    const enrichedItems = page.items.length
      ? await withDbClient((client) => watchCardHydrator.hydrateByIds(client, page.items, language))
      : [];
    logger.info(
      { profileId, rawCount: page.items.length, enrichedCount: enrichedItems.length, hydration: 'last-layer' },
      'continue-watching query result',
    );
    return success({
      Items: enrichedItems,
      StartIndex: 0,
      TotalRecordCount: enrichedItems.length,
      NextCursor: page.pageInfo.nextCursor,
      HasMore: page.pageInfo.hasMore,
    });
  });

  app.get('/v1/profiles/:profileId/watch/episodic-follow', async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserActor(request);
    app.requireScopes(request, ['watch:read']);
    await enforcePatWatchReadRateLimit(request, reply);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const query = (request.query ?? {}) as WatchPaginationQuery;
    const limit = Number(query.limit ?? 20);
    const generatedAt = new Date().toISOString();
    const internal = await withDbClient(async (client) =>
      episodicFollowService.listForProfile(client, profileId, limit),
    );
    if (!internal.length) {
      return success({
        profileId,
        kind: 'episodic-follow' as const,
        source: 'canonical_watch' as const,
        generatedAt,
        items: [],
        pageInfo: { hasMore: false, nextCursor: null },
      });
    }
    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const metadataCardService = new MetadataCardService();
    // Hydrate at the boundary: internal → MetadataCardView (show) + nextEpisode title
    const showIds = internal.map((item) => assertPublicItemId(item.showItemId));
    const nextEpisodeIds = internal.map((item) => assertPublicItemId(item.nextEpisode.itemId));
    const [showIdentityById, nextEpisodeIdentityById] = await withDbClient(async (client) =>
      Promise.all([
        contentIdentityService.resolveMediaIdentitiesBatched(client, showIds),
        contentIdentityService.resolveMediaIdentitiesBatched(client, nextEpisodeIds),
      ]),
    );
    const showIdentities = internal
      .map((item) => showIdentityById.get(assertPublicItemId(item.showItemId)))
      .filter((identity): identity is NonNullable<typeof identity> => Boolean(identity));
    const nextEpisodeIdentities = internal
      .map((item) => nextEpisodeIdentityById.get(assertPublicItemId(item.nextEpisode.itemId)))
      .filter((identity): identity is NonNullable<typeof identity> => Boolean(identity));
    const [showViews, nextEpisodeViews] = await withDbClient(async (client) =>
      Promise.all([
        metadataCardService.buildCardViewsForIdentities(client, showIdentities, language),
        metadataCardService.buildCardViewsForIdentities(client, nextEpisodeIdentities, language),
      ]),
    );
    const showViewByMediaKey = new Map(showIdentities.map((identity, idx) => [identity.mediaKey, showViews[idx]]));
    const nextEpisodeViewByMediaKey = new Map(
      nextEpisodeIdentities.map((identity, idx) => [identity.mediaKey, nextEpisodeViews[idx]]),
    );
    const items = internal
      .map((item) => {
        const showIdentity = showIdentityById.get(assertPublicItemId(item.showItemId));
        const nextEpisodeIdentity = nextEpisodeIdentityById.get(assertPublicItemId(item.nextEpisode.itemId));
        const showView = showIdentity ? showViewByMediaKey.get(showIdentity.mediaKey) : undefined;
        if (!showView || !showView.title) return null;
        const nextEpisodeView = nextEpisodeIdentity ? nextEpisodeViewByMediaKey.get(nextEpisodeIdentity.mediaKey) : undefined;
        return {
          show: toClientMediaCard(showView, { progress: null }),
          reason: item.reason,
          lastInteractedAt: item.lastInteractedAt,
          nextEpisodeAirDate: item.nextEpisode.airDate,
          nextEpisodeItemId: item.nextEpisode.itemId,
          nextEpisodeSeasonNumber: item.nextEpisode.seasonNumber,
          nextEpisodeEpisodeNumber: item.nextEpisode.episodeNumber,
          nextEpisodeAbsoluteEpisodeNumber: item.nextEpisode.absoluteEpisodeNumber,
          nextEpisode: nextEpisodeView ? toClientMediaCard(nextEpisodeView, { progress: null }) : null,
          metadataRefreshedAt: null,
          payload: { source: 'canonical_watch' as const },
        };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    return success({
      profileId,
      kind: 'episodic-follow' as const,
      source: 'canonical_watch' as const,
      generatedAt,
      items,
      pageInfo: { hasMore: false, nextCursor: null },
    });
  });

  app.get('/v1/profiles/:profileId/watch/next-up', { schema: nextUpListRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const query = (request.query ?? {}) as WatchPaginationQuery;
    const limit = Number(query.limit ?? 20);
    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const page = await localUserWatchService.listNextUpPage({
      accountId: actor.authSubject!,
      profileId,
      limit,
      cursor: parseNullableString(query.cursor),
    });
    const enrichedItems = page.items.length
      ? await withDbClient((client) => watchCardHydrator.hydrateByIds(client, page.items, language))
      : [];
    return success({
      Items: enrichedItems,
      StartIndex: 0,
      TotalRecordCount: enrichedItems.length,
      NextCursor: page.pageInfo.nextCursor,
      HasMore: page.pageInfo.hasMore,
    });
  });

  app.delete('/v1/profiles/:profileId/watch/continue-watching/:id', { schema: watchContinueWatchingDismissRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const params = request.params as Partial<WatchContinueWatchingDismissParams> & { id: string };
    const profileId = getProfileIdFromParams(params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const playableItemId = assertPublicItemId(params.id);
    const resolved = await withDbClient(async (client) => {
      const { publicTitleItemId } = await contentIdentityService.resolveTitleItemIdForPlayableItemId(client, params.id!);
      return { titleItemId: decodePublicItemId(publicTitleItemId) };
    });
    const outcome = await localUserWatchService.dismissContinueWatching({
      accountId: actor.authSubject!,
      profileId,
      titleItemId: resolved.titleItemId,
      playableItemId,
    });
    return watchMutation(outcome);
  });

  app.delete('/v1/profiles/:profileId/watch/history/:id', { schema: watchHistoryItemDeleteRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const params = request.params as { profileId: string; id: string };
    const profileId = getProfileIdFromParams(params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const itemId = assertPublicItemId(params.id);
    const query = (request.query ?? {}) as WatchHistoryDeleteQuery;
    const seasonNumber = parseNullableNumber(query.seasonNumber);
    const episodeNumber = parseNullableNumber(query.episodeNumber);
    const resolvedMediaType = await withDbClient(async (client) => {
      const contentItem = await contentIdentityRepo.findContentItemById(client, itemId);
      return toPlayableMediaType(contentItem?.entityType ?? 'movie');
    });
    const outcome = await localUserWatchService.deleteHistory({
      accountId: actor.authSubject!,
      profileId,
      itemId,
      mediaType: resolvedMediaType,
      seasonNumber,
      episodeNumber,
    });
    return watchMutation(outcome);
  });

  app.get('/v1/profiles/:profileId/watch/history', { schema: historyListRouteSchema }, async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserActor(request);
    app.requireScopes(request, ['watch:read']);
    await enforcePatWatchReadRateLimit(request, reply);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const query = (request.query ?? {}) as WatchPaginationQuery;
    const limit = Number(query.limit ?? 100);
    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const page = await localUserWatchService.listHistoryPage({
      accountId: actor.authSubject!,
      profileId,
      limit,
      cursor: parseNullableString(query.cursor),
      itemId: parseNullableString(query.itemId),
    });
    const enrichedItems = page.items.length
      ? await withDbClient((client) => watchCardHydrator.hydrateByIds(client, page.items, language))
      : [];
    return success({
      Items: enrichedItems,
      StartIndex: 0,
      TotalRecordCount: enrichedItems.length,
      NextCursor: page.pageInfo.nextCursor,
      HasMore: page.pageInfo.hasMore,
    });
  });

  app.get('/v1/profiles/:profileId/watch/generations', { schema: watchGenerationsRouteSchema }, async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserActor(request);
    app.requireScopes(request, ['watch:read']);
    await enforcePatWatchReadRateLimit(request, reply);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const [continueWatching, history, watchlist, ratings, home] = await Promise.all([
      redis.get(`watchgen:${profileId}:continue_watching`),
      redis.get(`watchgen:${profileId}:history`),
      redis.get(`watchgen:${profileId}:watchlist`),
      redis.get(`watchgen:${profileId}:ratings`),
      redis.get(`watchgen:${profileId}:home`),
    ]);
    const toMs = (raw: string | null) => (raw == null ? null : Number(raw));
    return success({
      continue_watching: toMs(continueWatching),
      history: toMs(history),
      watchlist: toMs(watchlist),
      ratings: toMs(ratings),
      home: toMs(home),
    });
  });

  app.get('/v1/profiles/:profileId/watch/watchlist', { schema: watchlistListRouteSchema }, async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserActor(request);
    app.requireScopes(request, ['watch:read']);
    await enforcePatWatchReadRateLimit(request, reply);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const query = (request.query ?? {}) as WatchPaginationQuery;
    const limit = Number(query.limit ?? 50);
    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const page = await localUserWatchService.listWatchlistPage({
      accountId: actor.authSubject!,
      profileId,
      limit,
      cursor: parseNullableString(query.cursor),
    });
    const enrichedItems = page.items.length
      ? await withDbClient((client) => watchCardHydrator.hydrateByIds(client, page.items, language))
      : [];
    return success({
      Items: enrichedItems,
      StartIndex: 0,
      TotalRecordCount: enrichedItems.length,
      NextCursor: page.pageInfo.nextCursor,
      HasMore: page.pageInfo.hasMore,
    });
  });

  app.get('/v1/profiles/:profileId/watch/ratings', { schema: ratingsListRouteSchema }, async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserActor(request);
    app.requireScopes(request, ['watch:read']);
    await enforcePatWatchReadRateLimit(request, reply);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const query = (request.query ?? {}) as WatchPaginationQuery;
    const limit = Number(query.limit ?? 50);
    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const page = await localUserWatchService.listRatingsPage({
      accountId: actor.authSubject!,
      profileId,
      limit,
      cursor: parseNullableString(query.cursor),
    });
    const enrichedItems = page.items.length
      ? await withDbClient((client) => watchCardHydrator.hydrateByIds(client, page.items, language))
      : [];
    return success({
      Items: enrichedItems,
      StartIndex: 0,
      TotalRecordCount: enrichedItems.length,
      NextCursor: page.pageInfo.nextCursor,
      HasMore: page.pageInfo.hasMore,
    });
  });

  app.get('/v1/profiles/:profileId/watch/state', { schema: watchStateRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const query = (request.query ?? {}) as WatchStateLookupContract;
    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const itemId = assertPublicItemId(query.itemId!);
    const refs = await localUserWatchService.getStates({ accountId: actor.authSubject!, profileId, itemIds: [itemId] });
    const enriched = refs.length ? await withDbClient((client) => watchCardHydrator.hydrateByIds(client, refs, language)) : [];
    return success(enriched[0] ?? null);
  });

  app.post('/v1/profiles/:profileId/watch/states', { schema: watchStatesRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const body = (request.body ?? {}) as WatchStateBatchBody;
    const items = Array.isArray(body.items) ? body.items : [];

    const language = await metadataLanguageService.resolveForProfile(profileId, actor.appUserId);
    const itemIds = items.map((item) => assertPublicItemId(item.itemId!));
    const refs = await localUserWatchService.getStates({ accountId: actor.authSubject!, profileId, itemIds });
    const enrichedItems = refs.length ? await withDbClient((client) => watchCardHydrator.hydrateByIds(client, refs, language)) : [];
    return success({ items: enrichedItems });
  });

  app.post('/v1/profiles/:profileId/watch/mark-watched', { schema: watchMutationRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const body = (request.body ?? {}) as WatchMutationBody;
    const playableItemId = assertPublicItemId(body.itemId!);
    const resolvedMediaType = await withDbClient(async (client) => {
      const contentItem = await contentIdentityRepo.findContentItemById(client, playableItemId);
      return toPlayableMediaType(contentItem?.entityType ?? 'movie');
    });
    let effectiveItemId = playableItemId;
    let effectiveMediaType = resolvedMediaType;
    if (effectiveMediaType === 'show' && Number.isInteger(body.seasonNumber) && Number.isInteger(body.episodeNumber)) {
      const episodeContentId = await localUserWatchService.resolveEpisodePlayableItemId(playableItemId, body.seasonNumber as number, body.episodeNumber as number);
      if (episodeContentId) {
        effectiveItemId = encodePublicItemId(episodeContentId);
        effectiveMediaType = 'episode';
      }
    }
    const occurredAt = typeof body.occurredAt === 'string' ? body.occurredAt : undefined;
    const outcome = await localUserWatchService.markWatched({
      accountId: actor.authSubject!,
      profileId,
      itemId: effectiveItemId,
      titleItemId: effectiveItemId,
      mediaType: effectiveMediaType,
      occurredAt,
    });
    if (outcome.accepted) {
      await recordExplicitAction({
        accountId: actor.authSubject,
        profileId,
        eventType: 'mark_watched',
        itemId: decodePublicItemId(effectiveItemId),
        titleItemId: decodePublicItemId(effectiveItemId),
        mediaType: effectiveMediaType,
        occurredAt,
        payload: body.payload ?? {},
      });
    }
    return watchMutation(outcome);
  });

  app.post('/v1/profiles/:profileId/watch/unmark-watched', { schema: watchMutationRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const body = (request.body ?? {}) as WatchMutationBody;
    const playableItemId = assertPublicItemId(body.itemId!);
    const resolvedMediaType = await withDbClient(async (client) => {
      const contentItem = await contentIdentityRepo.findContentItemById(client, playableItemId);
      return toPlayableMediaType(contentItem?.entityType ?? 'movie');
    });
    let effectiveItemId = playableItemId;
    let effectiveMediaType = resolvedMediaType;
    if (effectiveMediaType === 'show' && Number.isInteger(body.seasonNumber) && Number.isInteger(body.episodeNumber)) {
      const episodeContentId = await localUserWatchService.resolveEpisodePlayableItemId(playableItemId, body.seasonNumber as number, body.episodeNumber as number);
      if (episodeContentId) {
        effectiveItemId = encodePublicItemId(episodeContentId);
        effectiveMediaType = 'episode';
      }
    }
    const occurredAt = typeof body.occurredAt === 'string' ? body.occurredAt : undefined;
    const outcome = await localUserWatchService.unmarkWatched({
      accountId: actor.authSubject!,
      profileId,
      itemId: effectiveItemId,
      titleItemId: effectiveItemId,
      mediaType: effectiveMediaType,
      occurredAt,
    });
    if (outcome.accepted) {
      await recordExplicitAction({
        accountId: actor.authSubject,
        profileId,
        eventType: 'unmark_watched',
        itemId: decodePublicItemId(effectiveItemId),
        titleItemId: decodePublicItemId(effectiveItemId),
        mediaType: effectiveMediaType,
        occurredAt,
        payload: body.payload ?? {},
      });
    }
    return watchMutation(outcome);
  });

  app.put('/v1/profiles/:profileId/watch/watchlist/:itemId', { schema: watchItemIdMutationRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const params = request.params as { profileId: string; itemId: string };
    const profileId = getProfileIdFromParams(params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const itemId = assertPublicItemId(params.itemId);
    const resolvedMediaType = await withDbClient(async (client) => {
      const contentItem = await contentIdentityRepo.findContentItemById(client, itemId);
      return toPlayableMediaType(contentItem?.entityType ?? 'movie');
    });
    const { publicTitleItemId } = await withDbClient((client) =>
      contentIdentityService.resolveTitleItemIdForPlayableItemId(client, params.itemId!),
    );
    await localUserWatchService.setListItem({
      accountId: actor.authSubject!,
      profileId,
      itemId,
      titleItemId: decodePublicItemId(publicTitleItemId),
      mediaType: resolvedMediaType,
    });
    await recordExplicitAction({
      accountId: actor.authSubject,
      profileId,
      eventType: 'watchlist_put',
      itemId,
      titleItemId: decodePublicItemId(publicTitleItemId),
      mediaType: resolvedMediaType,
    });
    return mutation({ accepted: true, mode: 'synchronous' as const });
  });

  app.delete('/v1/profiles/:profileId/watch/watchlist/:itemId', { schema: watchItemIdParamsRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const params = request.params as { profileId: string; itemId: string };
    const profileId = getProfileIdFromParams(params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const itemId = assertPublicItemId(params.itemId);
    const resolvedMediaType = await withDbClient(async (client) => {
      const contentItem = await contentIdentityRepo.findContentItemById(client, itemId);
      return toPlayableMediaType(contentItem?.entityType ?? 'movie');
    });
    await localUserWatchService.deleteListItem({
      accountId: actor.authSubject!,
      profileId,
      itemId,
    });
    await recordExplicitAction({
      accountId: actor.authSubject,
      profileId,
      eventType: 'watchlist_remove',
      itemId,
      mediaType: resolvedMediaType,
    });
    return mutation({ accepted: true, mode: 'synchronous' as const });
  });

  app.put('/v1/profiles/:profileId/watch/rating/:itemId', { schema: watchRatingItemIdMutationRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const params = request.params as { profileId: string; itemId: string };
    const profileId = getProfileIdFromParams(params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const body = (request.body ?? {}) as WatchMutationBody;
    const itemId = assertPublicItemId(params.itemId);
    const resolvedMediaType = await withDbClient(async (client) => {
      const contentItem = await contentIdentityRepo.findContentItemById(client, itemId);
      return toPlayableMediaType(contentItem?.entityType ?? 'movie');
    });
    const liked = body.liked ?? null;
    await localUserWatchService.setRating({
      accountId: actor.authSubject!,
      profileId,
      itemId,
      mediaType: resolvedMediaType,
      liked,
    });
    await recordExplicitAction({
      accountId: actor.authSubject,
      profileId,
      eventType: 'rating_put',
      itemId,
      mediaType: resolvedMediaType,
      occurredAt: typeof body.occurredAt === 'string' ? body.occurredAt : undefined,
      payload: { ...(body.payload ?? {}), liked },
    });
    return mutation({ accepted: true, mode: 'synchronous' as const });
  });

  app.delete('/v1/profiles/:profileId/watch/rating/:itemId', { schema: watchItemIdParamsRouteSchema }, async (request) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const params = request.params as { profileId: string; itemId: string };
    const profileId = getProfileIdFromParams(params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const itemId = assertPublicItemId(params.itemId);
    const resolvedMediaType = await withDbClient(async (client) => {
      const contentItem = await contentIdentityRepo.findContentItemById(client, itemId);
      return toPlayableMediaType(contentItem?.entityType ?? 'movie');
    });
    await localUserWatchService.deleteRating({
      accountId: actor.authSubject!,
      profileId,
      itemId,
    });
    await recordExplicitAction({
      accountId: actor.authSubject,
      profileId,
      eventType: 'rating_remove',
      itemId,
      mediaType: resolvedMediaType,
    });
    return mutation({ accepted: true, mode: 'synchronous' as const });
  });

  app.get('/v1/profiles/:profileId/watch/stream', { schema: watchStreamRouteSchema }, async (request, reply) => {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    const accountId = actor.authSubject!;
    const streamKey = `${accountId}:${profileId}`;

    if (!acquireWatchStream(streamKey)) {
      return reply.code(429).send({ error: 'too_many_connections', retry_after_ms: 1000 });
    }

    reply.hijack();
    const raw = reply.raw;
    // @fastify/cors injects CORS headers via an onSend hook, but reply.hijack()
    // bypasses that lifecycle. Reflect the allowed Origin here so cross-origin
    // browser clients (which cannot use EventSource with a bearer header and
    // rely on fetch) are permitted to read the stream.
    const requestOrigin = request.headers.origin;
    const corsOrigin = requestOrigin && env.corsOrigins.includes(requestOrigin) ? requestOrigin : undefined;
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    };
    if (corsOrigin) {
      headers['Access-Control-Allow-Origin'] = corsOrigin;
      headers['Vary'] = 'Origin';
    }
    raw.writeHead(200, headers);
    raw.write('retry: 3000\n\n');

    const channel = `cw:${accountId}`;
    const subscriber = redis.duplicate();
    let closed = false;

    const heartbeat = setInterval(() => {
      if (closed) return;
      raw.write(': ping\n\n');
    }, 30000);

    const finish = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      subscriber.unsubscribe(channel).catch(() => {});
      subscriber.quit().catch(() => {});
      releaseWatchStream(streamKey);
    };

    await subscriber.subscribe(channel);
    subscriber.on('message', (...args: unknown[]) => {
      if (closed) return;
      const message = typeof args[1] === 'string' ? args[1] : '';
      try {
        const parsed = JSON.parse(message) as { profileId?: string; kind?: string; at_ms?: number };
        if (parsed.profileId !== profileId) return;
        const id = String(parsed.at_ms ?? Date.now());
        const data = JSON.stringify({ profileId: parsed.profileId, kind: parsed.kind, at_ms: parsed.at_ms });
        raw.write(`id: ${id}\nevent: watch_changed\ndata: ${data}\n\n`);
      } catch {
        // ignore malformed messages
      }
    });

    request.raw.on('close', finish);
    raw.on('close', finish);
  });
}

function toPlayableMediaType(type: string): 'movie' | 'show' | 'season' | 'episode' {
  if (type === 'movie' || type === 'show' || type === 'season' || type === 'episode') {
    return type;
  }
  return 'movie';
}

function getProfileIdFromParams(params: unknown): string {
  const profileId = typeof (params as { profileId?: unknown } | null)?.profileId === 'string'
    ? (params as { profileId: string }).profileId.trim()
    : '';
  if (!profileId) {
    throw new Error('Profile route is missing profileId param.');
  }
  return profileId;
}

function watchMutation(outcome: WatchActionOutcome) {
  return mutation({
    accepted: outcome.accepted,
    mode: 'synchronous' as const,
    ...(outcome.accepted ? {} : { reason: outcome.reason }),
  });
}

function parseOptionalNumber(value: unknown): number | null | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const parsed = parseOptionalNumber(value);
  return typeof parsed === 'number' ? parsed : null;
}

function parseOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseNullableString(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return parseOptionalString(value);
}
