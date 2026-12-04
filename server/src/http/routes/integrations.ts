import { ConnectionsService } from '#src/services/connections.service';
import { IntegrationsService } from '#src/services/integrations.service';
import { Cause, Effect } from 'effect';
import { effectRoutes } from '#src/http/effect';
import { SettingsService } from '#src/services/settings.service';
import { authenticated } from '#src/http/routes/accounts';
import type { HttpRuntime as Runtime, RuntimeEnv } from '#src/http/runtime';
import type { Hono } from 'hono';

export function integrationRoutes(app: Hono<RuntimeEnv>, runtime: Runtime) {
  const appRoutes = effectRoutes(app, runtime);
  appRoutes.post('/api/d-lock-service/device/authenticate', (c) =>
    Effect.gen(function* () {
      const connectionsService = yield* ConnectionsService;

      const integrationsService = yield* IntegrationsService;

      const settingsService = yield* SettingsService;

      const rider = authenticated(c);

      const enabled = (yield* settingsService.resolveRiderSettings(
        runtime.config.riderDefaults,
        yield* settingsService.read(rider.player_id),
      )).devices.zwiftClick.enabled;

      if (!enabled) {
        return c.body(null, 204);
      }

      const { credentials, unreadable } = yield* connectionsService.inspect(rider.player_id, 'zwift');
      const fallbackRefreshToken = runtime.config.integrations.zwift.refreshToken.trim();
      const fallbackClientId = runtime.config.integrations.zwift.clientId.trim();
      const authCredentials: readonly [string, string] | null =
        credentials ??
        (fallbackRefreshToken
          ? [fallbackClientId ? `refresh_token:${fallbackClientId}` : 'refresh_token', fallbackRefreshToken]
          : null);

      if (!authCredentials) {
        runtime.world.lifecycle.log.warn(
          'click.auth_skipped',
          'Zwift Click authentication skipped because no Zwift credentials are configured',
          { playerId: rider.player_id, unreadable },
        );

        return c.body(null, 204);
      }

      const body = new Uint8Array(yield* Effect.promise(() => c.req.arrayBuffer()));

      // Any failure of the official service means "no device": the client carries on without it.
      return yield* integrationsService.authenticateDevice(rider.player_id, authCredentials, body).pipe(
        Effect.map((result) =>
          result.status === 200
            ? new Response(Buffer.from(result.body), {
                status: 200,
                headers: { 'Content-Type': result.contentType },
              })
            : c.body(null, 204),
        ),
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          runtime.world.lifecycle.log.warn('click.auth_failed', 'Zwift Click authentication failed', {
            playerId: rider.player_id,
            challengeBytes: body.length,
            error: error instanceof Error ? error : String(error),
          });

          return Effect.succeed(c.body(null, 204));
        }),
      );
    }),
  );
}
