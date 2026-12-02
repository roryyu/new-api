/**
 * `misc.module.ts` — the public console routes of `router/api-router.go`'s
 * status/setup/notice group plus the authz catalog of `router/authz-router.go`.
 */

import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';

import { AuthModule } from './auth.module';
import { DbModule } from './db/db.module';
import { MiscController } from './controller/misc';
import { PermissionCatalogController } from './controller/permission-catalog';
import { SetupController } from './controller/setup';
import { loadEnv } from './config/env';
import { createJsonAnonymousRequestBodyParser } from './middleware/request-body';

@Module({
  imports: [DbModule, AuthModule],
  controllers: [MiscController, SetupController, PermissionCatalogController],
})
export class MiscModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // `apiRouter.POST("/setup", anonymousRequestBodyLimit, controller.PostSetup)`.
    const env = loadEnv();
    const limit = env.relay.anonymousRequestBodyLimitKb;
    consumer
      .apply(
        createJsonAnonymousRequestBodyParser(
          limit > 0 ? `${limit}kb` : Number.POSITIVE_INFINITY,
        ),
      )
      .forRoutes({ path: 'api/setup', method: RequestMethod.POST });
  }
}
