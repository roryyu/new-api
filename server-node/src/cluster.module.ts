import { Global, Module } from '@nestjs/common';

import { EmailService } from './service/email';
import { NodeSyncService } from './service/node-sync';
import { NotificationService } from './service/notification';
import { SystemInstanceService } from './service/system-instance';
import { UserCacheService } from './service/user-cache';
import { WebSocketManagerService } from './service/websocket-manager';

@Global()
@Module({
  providers: [NodeSyncService, SystemInstanceService, WebSocketManagerService, EmailService, NotificationService, UserCacheService],
  exports: [NodeSyncService, SystemInstanceService, WebSocketManagerService, EmailService, NotificationService, UserCacheService],
})
export class ClusterModule {}
