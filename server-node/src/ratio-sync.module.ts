import { Module } from '@nestjs/common';

import { AuthModule } from './auth.module';
import { RatioSyncController } from './controller/ratio-sync';
import { RatioSyncService } from './service/ratio-sync';

/**
 * The ratio-synchronisation console slice. `AuthModule` exports the session and
 * access-token services that `RootAuthGuard` resolves; `DbModule` is global and
 * provides the database client.
 */
@Module({
  imports: [AuthModule],
  controllers: [RatioSyncController],
  providers: [RatioSyncService],
})
export class RatioSyncModule {}
