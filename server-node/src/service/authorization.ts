import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { ROLE_ADMIN_USER, ROLE_ROOT_USER } from '../common/constants';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { sysError, sysLog } from '../common/sys-log';
import { logText } from '../common/log-text';
import { NodeSyncService, SYNC_TOPIC_AUTHZ } from './node-sync';

export interface Permission {
  resource: string;
  action: string;
}

export interface ActionDefinition {
  action: string;
  labelKey: string;
  descriptionKey: string;
  defaultRoles: string[];
}

export interface ResourceDefinition {
  resource: string;
  labelKey: string;
  actions: ActionDefinition[];
}

export const CHANNEL_READ: Permission = { resource: 'channel', action: 'read' };
export const CHANNEL_OPERATE: Permission = { resource: 'channel', action: 'operate' };
export const CHANNEL_WRITE: Permission = { resource: 'channel', action: 'write' };
export const CHANNEL_SENSITIVE_WRITE: Permission = { resource: 'channel', action: 'sensitive_write' };
export const CHANNEL_SECRET_VIEW: Permission = { resource: 'channel', action: 'secret_view' };
export const AUDIT_READ: Permission = { resource: 'audit', action: 'read' };
export const TASK_PLUGIN_BIND: Permission = { resource: 'task_plugin', action: 'bind' };

export const AUTHORIZATION_CATALOG: ResourceDefinition[] = [
  {
    resource: 'channel',
    labelKey: 'Channel Management',
    actions: [
      {
        action: 'read',
        labelKey: 'Read channels',
        descriptionKey: 'View channel lists and details without secrets.',
        defaultRoles: ['admin'],
      },
      {
        action: 'operate',
        labelKey: 'Operate channels',
        descriptionKey: 'Test channels, refresh balances, and enable/disable individual, batch, or tagged channels.',
        defaultRoles: ['admin'],
      },
      {
        action: 'write',
        labelKey: 'Edit channel routing',
        descriptionKey: 'Edit non-sensitive settings such as models, groups, and routing rules.',
        defaultRoles: ['admin'],
      },
      {
        action: 'sensitive_write',
        labelKey: 'Edit sensitive channel settings',
        descriptionKey: 'Create channels or edit keys, base URLs, and overrides.',
        defaultRoles: [],
      },
      {
        action: 'secret_view',
        labelKey: 'View channel secrets',
        descriptionKey: 'Reserved for viewing complete channel keys after secure verification.',
        defaultRoles: [],
      },
    ],
  },
  {
    resource: 'audit',
    labelKey: 'Audit Logs',
    actions: [{
      action: 'read',
      labelKey: 'Audit Logs',
      descriptionKey: 'View audit records from user and admin roles. Root records are always excluded.',
      defaultRoles: [],
    }],
  },
  {
    resource: 'task_plugin',
    labelKey: 'Task Plugin',
    actions: [{
      action: 'bind',
      labelKey: 'Bind task plugins',
      descriptionKey: 'List registered task plugins and bind them when creating or editing task plugin channels.',
      defaultRoles: [],
    }],
  },
];

const BUILT_IN_ROLES = [
  { key: 'root', name: 'Root', description: 'Built-in root authorization role', sort: 0 },
  { key: 'admin', name: 'Admin', description: 'Built-in admin authorization role', sort: 10 },
];

type PolicyEffect = 'allow' | 'deny';

@Injectable()
export class AuthorizationService implements OnModuleInit, OnModuleDestroy {
  private readonly env = loadEnv();
  private policies = new Map<string, PolicyEffect>();
  private initialized = false;
  private syncTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.nodeSync.register(SYNC_TOPIC_AUTHZ, () => this.reloadPolicy());
    if (this.env.server.isMasterNode) {
      await this.seedBuiltInRoles();
      await this.database.main.casbinRule.deleteMany({
        where: {
          ptype: 'p',
          v0: { in: ['role:root', 'role:admin'] },
          v4: '',
          v5: '',
        },
      });
    }
    await this.reloadPolicy();
    if (this.env.server.isMasterNode) {
      await this.seedDefaultPolicies();
      await this.reloadPolicy();
      await this.nodeSync.bump(SYNC_TOPIC_AUTHZ);
    }
    this.initialized = true;
    if (this.env.cache.syncFrequency > 0) {
      this.syncTimer = setInterval(() => {
        void this.reloadPolicy().catch((error: unknown) => {
          sysError(logText(
            'failed to reload authz policy: %s',
            error instanceof Error ? error.message : String(error),
          ));
        });
      }, this.env.cache.syncFrequency * 1000);
      this.syncTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.syncTimer !== null) clearInterval(this.syncTimer);
    this.syncTimer = null;
    this.initialized = false;
  }

  can(userId: number, systemRole: number, permission: Permission): boolean {
    const roles = subjectRoles(systemRole);
    if (roles.length === 0) return false;
    if (roles.includes('root')) return true;
    if (!this.initialized || !isKnownPermission(permission)) return false;

    const userEffect = this.explicitSubjectEffect(userSubject(userId), permission);
    if (userEffect !== undefined) return userEffect === 'allow';
    return roles.some((role) => this.explicitSubjectEffect(roleSubject(role), permission) === 'allow');
  }

  capabilities(userId: number, systemRole: number): Record<string, Record<string, boolean>> {
    return Object.fromEntries(AUTHORIZATION_CATALOG.map((resource) => [
      resource.resource,
      Object.fromEntries(resource.actions.map((action) => [
        action.action,
        this.can(userId, systemRole, { resource: resource.resource, action: action.action }),
      ])),
    ]));
  }

  async reloadPolicy(): Promise<void> {
    const rules = await this.database.main.casbinRule.findMany({ orderBy: { id: 'asc' } });
    const next = new Map<string, PolicyEffect>();
    for (const rule of rules) {
      if (rule.ptype !== 'p') continue;
      if (rule.v0 === '' || rule.v1 === '' || rule.v2 === '') {
        throw new Error(`authorization policy ${rule.id} is missing a subject, resource or action`);
      }
      const effect = rule.v3 === '' ? 'allow' : rule.v3;
      if (effect !== 'allow' && effect !== 'deny') {
        throw new Error(`authorization policy ${rule.id} has an invalid effect`);
      }
      if (rule.v5 !== '' || (rule.v4 !== '' && rule.v4 !== 'all')) {
        sysLog(logText(
          'authorization policy %d has an unsupported legacy scope; loaded as deny; review the stored policy before granting access',
          rule.id,
        ));
        mergePolicyEffect(next, policyKey(rule.v0, rule.v1, rule.v2), 'deny');
      } else {
        mergePolicyEffect(next, policyKey(rule.v0, rule.v1, rule.v2), effect);
      }
    }
    this.policies = next;
  }

  private explicitSubjectEffect(subject: string, permission: Permission): PolicyEffect | undefined {
    return this.policies.get(policyKey(subject, permission.resource, permission.action));
  }

  private async seedBuiltInRoles(): Promise<void> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    for (const role of BUILT_IN_ROLES) {
      await this.database.main.authzRole.upsert({
        where: { key: role.key },
        create: {
          key: role.key,
          name: role.name,
          description: role.description,
          built_in: true,
          enabled: true,
          sort: BigInt(role.sort),
          created_at: now,
          updated_at: now,
        },
        update: {
          name: role.name,
          description: role.description,
          built_in: true,
          enabled: true,
          sort: BigInt(role.sort),
          updated_at: now,
        },
      });
    }
  }

  private async seedDefaultPolicies(): Promise<void> {
    for (const resource of AUTHORIZATION_CATALOG) {
      for (const action of resource.actions) {
        if (!action.defaultRoles.includes('admin')) continue;
        const rule = {
          ptype: 'p',
          v0: 'role:admin',
          v1: resource.resource,
          v2: action.action,
          v3: 'allow',
          v4: '',
          v5: '',
        };
        await this.database.main.casbinRule.upsert({
          where: { ptype_v0_v1_v2_v3_v4_v5: rule },
          create: rule,
          update: {},
        });
      }
    }
  }
}

function policyKey(subject: string, resource: string, action: string): string {
  return JSON.stringify([subject, resource, action]);
}

function mergePolicyEffect(policies: Map<string, PolicyEffect>, key: string, effect: PolicyEffect): void {
  if (policies.get(key) === 'deny') return;
  policies.set(key, effect);
}

function subjectRoles(systemRole: number): string[] {
  if (systemRole >= ROLE_ROOT_USER) return ['root'];
  if (systemRole >= ROLE_ADMIN_USER) return ['admin'];
  return [];
}

function userSubject(userId: number): string {
  return `user:${userId}`;
}

function roleSubject(role: string): string {
  return `role:${role}`;
}

function isKnownPermission(permission: Permission): boolean {
  return AUTHORIZATION_CATALOG.some((resource) =>
    resource.resource === permission.resource &&
    resource.actions.some((action) => action.action === permission.action));
}
