import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { logger } from '../../config/logger.js';
import { withDbClient } from '../../lib/db.js';
import { HttpError } from '../../lib/errors.js';
import { ProfileLocalService } from '../../modules/profiles/profile-local.service.js';
import type { ProfilePinService } from '../../modules/profiles/profile-pin.service.js';
import { WatchEventRepository } from '../../modules/watch/watch-event.repo.js';
import { requireProfileUnlock } from '../plugins/profile-unlock-guard.js';
import { success } from '../response.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EXPORT_LIMIT = 200;
const DEFAULT_EXPORT_LIMIT = 50;

/**
 * Routes for discovery/interaction events (impressions, rail/list opens,
 * search journey, detail opens) and a bounded, profile-scoped export for the
 * future taste engine.
 *
 * This file is intentionally NOT covered by the OpenAPI contract mapping, so
 * adding routes here does not trip the contract-drift check (which maps the
 * public-app spec to watch.ts). Event types are passed through as supplied;
 * interpretation (e.g. "was this a like?") belongs to the profiler, not here.
 */
export interface BehaviorEventsRoutesDeps {
  profilePinService?: ProfilePinService;
  profileService?: ProfileLocalService;
}

export async function registerBehaviorEventsRoutes(
  app: FastifyInstance,
  deps: BehaviorEventsRoutesDeps = {},
): Promise<void> {
  const watchEventRepo = new WatchEventRepository();
  const { profilePinService } = deps;
  const profileService = deps.profileService ?? new ProfileLocalService();

  function getProfileIdFromParams(params: unknown): string {
    const raw = (params as { profileId?: unknown } | undefined)?.profileId;
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) throw new Error('Profile route is missing profileId param.');
    return value;
  }

  async function assertProfileOwned(authSubject: string | null | undefined, profileId: string): Promise<void> {
    if (!authSubject) throw new HttpError(401, 'Authentication required.');
    await profileService.requireOwnedProfile(authSubject, profileId);
  }

  async function assertProfileUnlocked(request: FastifyRequest, profileId: string): Promise<void> {
    if (!profilePinService) return;
    await requireProfileUnlock(request, profileId, { profilePinService });
  }

  async function authorize(request: FastifyRequest): Promise<{ accountId: string | null; profileId: string }> {
    await app.requireAuth(request);
    const actor = app.requireUserSessionActor(request);
    const profileId = getProfileIdFromParams(request.params);
    await assertProfileOwned(actor.authSubject, profileId);
    await assertProfileUnlocked(request, profileId);
    return { accountId: actor.authSubject ?? null, profileId };
  }

  function text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  function integer(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
  }

  function uuid(value: unknown): string | null {
    const candidate = text(value);
    return candidate && UUID_RE.test(candidate) ? candidate : null;
  }

  // Discovery/interaction events: impression, rail/list open, rail/list
  // selection, search submit, search result select, detail open (with
  // referrer), and similar. These are deliberately weak signals; a shown or
  // searched title is never treated as a dislike.
  app.post('/v1/profiles/:profileId/behavior/interactions', async (request: FastifyRequest, reply: FastifyReply) => {
    const { accountId, profileId } = await authorize(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const eventType = text(body.eventType);
    if (!eventType) throw new HttpError(400, 'eventType is required.');

    const occurredAt = text(body.occurredAt) ?? new Date().toISOString();
    const payload = (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload))
      ? (body.payload as Record<string, unknown>)
      : {};

    const record = await withDbClient((client) => watchEventRepo.appendInteractionEvent(client, {
      accountId: accountId ?? undefined,
      profileId,
      eventType,
      occurredAt,
      surface: text(body.surface),
      viewId: text(body.viewId),
      queryId: text(body.queryId),
      sourceKind: text(body.sourceKind),
      sourceKey: text(body.sourceKey),
      itemId: uuid(body.itemId) ?? undefined,
      rank: integer(body.rank),
      clientEventId: text(body.clientEventId) ?? undefined,
      payload,
    }));

    logger.info(
      { profileId, eventType, recorded: Boolean(record) },
      'behavior interaction event accepted',
    );
    return success({ accepted: true, recorded: Boolean(record) }, request);
  });

  // Bounded profile-scoped export for the taste engine. Only paginated reads
  // over the two event tables; no direct DB access is exposed.
  app.get('/v1/profiles/:profileId/behavior/events', async (request: FastifyRequest, reply: FastifyReply) => {
    const { profileId } = await authorize(request);
    const query = (request.query ?? {}) as Record<string, unknown>;

    const rawLimit = typeof query.limit === 'number' ? query.limit : DEFAULT_EXPORT_LIMIT;
    const limit = Math.max(1, Math.min(MAX_EXPORT_LIMIT, Math.trunc(rawLimit)));
    const cursor = text(query.beforeOccurredAt);

    const [watchEvents, interactionEvents] = await withDbClient(async (client) => {
      const watches = await watchEventRepo.listWatchEvents(client, profileId, limit, cursor);
      const interactions = await watchEventRepo.listInteractionEvents(client, profileId, limit, cursor);
      return [watches, interactions] as const;
    });

    return success({ watchEvents, interactionEvents }, request);
  });
}
