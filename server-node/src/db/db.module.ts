/**
 * The data layer as a Nest module.
 *
 * Global because every ported controller reads the same two clients, and the
 * connection pool is a property of the process rather than of a feature. A
 * feature that imported this module itself would still share the instance — Nest
 * caches providers per container — but exporting it from one global module is
 * what keeps `PrismaClient` out of the feature tree as something to re-create.
 */

import { Global, Module } from '@nestjs/common';

import { DatabaseService } from './database';

@Global()
@Module({
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DbModule {}
