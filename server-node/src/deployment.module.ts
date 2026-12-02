/**
 * The model-deployment route group — `router/api-router.go`'s
 * `/api/deployments` group with `middleware.AdminAuth()`.
 */

import { Module } from '@nestjs/common';

import { AuthModule } from './auth.module';
import { DeploymentController } from './controller/deployment';
import { DeploymentService } from './service/deployment';

@Module({
  imports: [AuthModule],
  controllers: [DeploymentController],
  providers: [DeploymentService],
  exports: [DeploymentService],
})
export class DeploymentModule {}
