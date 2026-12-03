/**
 * The root module of the Node port.
 *
 * The engine-level middleware of the original gateway is attached in `configureEngine`,
 * because the access logger has to observe the whole chain. `NoRouterModule`
 * supplies the Gin `NoRoute` chain through the unmatched-route exception; a
 * ported controller registered in this module matches first, exactly as a
 * registered Gin route takes precedence over `NoRoute`.
 */

import { Module } from '@nestjs/common';

import { PanicFilter } from './http/panic.filter';
import { NoRouterModule } from './http/no-route.module';
import { DbModule } from './db/db.module';
import { ClusterModule } from './cluster.module';
import { AuthModule } from './auth.module';
import { DeploymentModule } from './deployment.module';
import { MetaModule } from './meta.module';
import { MiscModule } from './misc.module';
import { OAuthFlowModule } from './oauth-flow.module';
import { OptionModule } from './option.module';
import { PublicInfoModule } from './public-info.module';
import { RatioSyncModule } from './ratio-sync.module';
import { RelayModule } from './relay/relay.module';
import { SubscriptionModule } from './subscription.module';
import { VerificationModule } from './verification.module';
import { TokenModule } from './token.module';
import { TwofaModule } from './twofa.module';
import { UserModule } from './user.module';

// The original implementation registers every settings struct from its package `init`; importing the
// index performs the same registration, so an option row has something to write
// to before the control plane reads it.
import './setting/operation-setting';

@Module({
  // The original gateway opens the databases before it serves, so a DSN that resolves
  // to nothing usable fails the startup rather than the first request.
  // `AuthModule` is the first ported route group: its controllers match before
  // `NoRouterModule`'s wildcard, as a registered Gin route beats `NoRoute`.
  // `UserModule` and `TwofaModule` come after the modules that already own
  // single-segment `/api/user/*` routes, because Express matches in registration
  // order and `/api/user/:id` must not shadow them.
  imports: [DbModule, ClusterModule, AuthModule, RelayModule, PublicInfoModule, MiscModule, OptionModule, MetaModule, DeploymentModule, RatioSyncModule, TokenModule, SubscriptionModule, OAuthFlowModule, UserModule, TwofaModule, VerificationModule, NoRouterModule],
  providers: [{ provide: 'APP_FILTER', useClass: PanicFilter }],
})
export class AppModule {}
