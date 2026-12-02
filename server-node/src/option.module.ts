import { Module } from '@nestjs/common';

import { AuthModule } from './auth.module';
import { RelayModule } from './relay/relay.module';
import { OptionController } from './controller/option';
import { PerformanceController } from './controller/performance';
import { SystemInfoController } from './controller/system-info';
import { OptionAdminService } from './service/option-admin';
import { OptionSyncService } from './service/option-sync';

@Module({
  // `RelayModule` owns the plugin runtime and task-plugin pricing views that the
  // model-pricing snapshot and its issues read.
  imports: [AuthModule, RelayModule],
  controllers: [OptionController, PerformanceController, SystemInfoController],
  providers: [OptionAdminService, OptionSyncService],
})
export class OptionModule {}
