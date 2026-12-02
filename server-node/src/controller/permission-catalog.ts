/**
 * `controller/authz.go` `GetPermissionCatalog` — the permission schema the
 * console's permission editor renders: the resource registry with their
 * actions and display label keys, plus the roles with their baseline grant
 * matrices.
 */

import { Controller, Get, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiSuccess } from '../common/api-response';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { AUTHORIZATION_CATALOG } from '../service/authorization';

/** `authz.ResourceDefinition`'s wire shape — snake_case JSON keys. */
interface ResourceWire {
  resource: string;
  label_key: string;
  actions: Array<{ action: string; label_key: string; description_key: string }>;
}

/** `authz.RoleDescriptor`'s wire shape. */
interface RoleWire {
  key: string;
  name: string;
  built_in: boolean;
  superuser: boolean;
  grants: Record<string, Record<string, boolean>>;
}

/** `authz.roleGrants` — a superuser role holds every action; otherwise the baseline. */
function roleGrants(roleKey: string, superuser: boolean): Record<string, Record<string, boolean>> {
  const grants: Record<string, Record<string, boolean>> = {};
  for (const resource of AUTHORIZATION_CATALOG) {
    const actions: Record<string, boolean> = {};
    for (const action of resource.actions) {
      actions[action.action] = superuser || action.defaultRoles.includes(roleKey);
    }
    grants[resource.resource] = actions;
  }
  return grants;
}

@Controller('api/authz')
@UseGuards(AdminAuthGuard)
export class PermissionCatalogController {
  /** `GET /api/authz/catalog` — mounted under `middleware.AdminAuth()` in Go. */
  @Get('catalog')
  catalog(@Res() res: Response): void {
    const resources: ResourceWire[] = AUTHORIZATION_CATALOG.map((resource) => ({
      resource: resource.resource,
      label_key: resource.labelKey,
      actions: resource.actions.map((action) => ({
        action: action.action,
        label_key: action.labelKey,
        description_key: action.descriptionKey,
      })),
    }));
    const roles: RoleWire[] = [
      { key: 'root', name: 'Root', built_in: true, superuser: true, grants: roleGrants('root', true) },
      { key: 'admin', name: 'Admin', built_in: true, superuser: false, grants: roleGrants('admin', false) },
    ];
    apiSuccess(res, { resources, roles });
  }
}
