/**
 * Module wiring for the metadata admin controllers (models, vendors, groups,
 * prefill groups, custom OAuth providers).
 */

import { Module } from '@nestjs/common';

import { AuthModule } from './auth.module';
import { CustomOAuthProviderController } from './controller/custom-oauth-provider';
import { GroupMetaController } from './controller/group-meta';
import { ModelMetaController } from './controller/model-meta';
import { VendorMetaController } from './controller/vendor-meta';
import { AdminAuthGuard, RootAuthGuard } from './middleware/dashboard-auth.guard';

@Module({
  imports: [AuthModule],
  controllers: [
    ModelMetaController,
    VendorMetaController,
    GroupMetaController,
    CustomOAuthProviderController,
  ],
  providers: [AdminAuthGuard, RootAuthGuard],
})
export class MetaModule {}
