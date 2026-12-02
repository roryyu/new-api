/**
 * The setup wizard of `controller/setup.go`: `GET /api/setup` reports the
 * initialization state and `POST /api/setup` performs the exactly-once
 * initialization.
 */

import { Controller, Get, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorT, apiSuccessT } from '../common/api-response';
import { ROLE_ROOT_USER, USER_STATUS_ENABLED } from '../common/constants';
import { DatabaseService } from '../db/database';
import { hashAccountPassword, validateNewAccountPassword } from '../common/account-password';
import { operationSetting } from '../setting/operation-setting/operation-setting';

/** `common.Version` — replaced at build time in Go, the environment here. */
const VERSION = process.env['VERSION'] ?? 'v0.0.0';
/** `model.Setup` quota for the created root user (`controller/setup.go:97`). */
const ROOT_USER_QUOTA = 100000000n;

/**
 * Go's `constant.Setup`, determined by `model.CheckSetup`: a setup record
 * makes the system initialized; without one, a root user is recorded as
 * initialized; otherwise the wizard runs. Evaluated once, then held.
 */
let setupComplete: boolean | null = null;

export async function resolveSetupFlag(database: DatabaseService): Promise<boolean> {
  if (setupComplete !== null) return setupComplete;
  const record = await database.main.setup.findFirst();
  if (record !== null) {
    setupComplete = true;
    return true;
  }
  const rootExists = (await database.main.user.count({ where: { role: ROLE_ROOT_USER } })) > 0;
  if (!rootExists) {
    setupComplete = false;
    return false;
  }
  // The gateway found itself uninitialized with a root user present: Go
  // creates the setup record and reports initialized.
  try {
    await database.main.setup.create({
      data: { version: VERSION, initialized_at: BigInt(Math.floor(Date.now() / 1000)) },
    });
  } catch {
    // Go logs the failure and still flips the flag.
  }
  setupComplete = true;
  return true;
}

/** `common.MainDatabaseType` — the engine name the wizard displays. */
function databaseTypeName(engine: string): string {
  switch (engine) {
    case 'sqlite':
      return 'sqlite';
    case 'mysql':
      return 'mysql';
    case 'postgres':
      return 'postgresql';
    default:
      return engine;
  }
}

/** `Setup` (`controller/setup.go:13`). */
interface SetupState {
  status: boolean;
  root_init: boolean;
  database_type: string;
}

@Controller()
export class SetupController {
  constructor(private readonly database: DatabaseService) {}

  /** `GetSetup` (`GET /api/setup`). */
  @Get('api/setup')
  async getSetup(@Res() res: Response): Promise<void> {
    const complete = await resolveSetupFlag(this.database);
    const state: SetupState = { status: complete, root_init: false, database_type: '' };
    if (!complete) {
      state.root_init = (await this.database.main.user.count({ where: { role: ROLE_ROOT_USER } })) > 0;
      state.database_type = databaseTypeName(this.database.mainSource.engine);
    }
    res.status(200).json({ success: true, data: state });
  }

  /** `PostSetup` (`POST /api/setup`). */
  @Post('api/setup')
  async postSetup(@Req() req: Request, @Res() res: Response): Promise<void> {
    // Check if setup is already completed
    if (await resolveSetupFlag(this.database)) {
      apiErrorT(res, 'The system is already initialized');
      return;
    }

    // Check if root user already exists
    const rootExists = (await this.database.main.user.count({ where: { role: ROLE_ROOT_USER } })) > 0;

    const body: unknown = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const reqBody = body as Record<string, unknown>;
    const username = typeof reqBody['username'] === 'string' ? reqBody['username'] : '';
    const password = typeof reqBody['password'] === 'string' ? reqBody['password'] : '';
    const confirmPassword = typeof reqBody['confirmPassword'] === 'string' ? reqBody['confirmPassword'] : '';
    const selfUseModeEnabled = reqBody['SelfUseModeEnabled'] === true;
    const demoSiteEnabled = reqBody['DemoSiteEnabled'] === true;

    // If root doesn't exist, validate and create admin account
    if (!rootExists) {
      // Validate username length: max 12 characters to align with model.User validation
      if (Buffer.byteLength(username, 'utf8') > 12) {
        apiErrorT(res, 'Username must be {{max}} characters or fewer', { max: 12 });
        return;
      }
      // Validate password
      if (password !== confirmPassword) {
        apiErrorT(res, 'Passwords do not match');
        return;
      }

      try {
        validateNewAccountPassword(password);
      } catch (error) {
        res.status(200).json({
          success: false,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      // Create root user
      let hashedPassword: string;
      try {
        hashedPassword = await hashAccountPassword(password);
      } catch (error) {
        apiErrorT(res, 'System error: {{error}}', {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      try {
        await this.database.main.user.create({
          data: {
            username,
            password: hashedPassword,
            display_name: 'Root User',
            role: ROLE_ROOT_USER,
            status: USER_STATUS_ENABLED,
            quota: ROOT_USER_QUOTA,
            created_at: BigInt(Math.floor(Date.now() / 1000)),
            // The remaining columns Go's zero values fill: empty strings, no
            // access token, the `group`/quota-counter defaults of the schema.
            email: '',
            github_id: '',
            discord_id: '',
            oidc_id: '',
            wechat_id: '',
            telegram_id: '',
            linux_do_id: '',
            setting: '',
            remark: '',
            stripe_customer: '',
            aff_code: '',
          },
        });
      } catch (error) {
        apiErrorT(res, 'Failed to create the administrator account: {{error}}', {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }

    // Set operation modes
    operationSetting.selfUseModeEnabled = selfUseModeEnabled;
    operationSetting.demoSiteEnabled = demoSiteEnabled;

    // Save operation modes to database for persistence
    try {
      await this.saveOption('SelfUseModeEnabled', boolToString(selfUseModeEnabled));
    } catch (error) {
      apiErrorT(res, 'Failed to save the self-use mode setting: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    try {
      await this.saveOption('DemoSiteEnabled', boolToString(demoSiteEnabled));
    } catch (error) {
      apiErrorT(res, 'Failed to save the demo site mode setting: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    // Update setup status
    setupComplete = true;

    try {
      await this.database.main.setup.create({
        data: { version: VERSION, initialized_at: BigInt(Math.floor(Date.now() / 1000)) },
      });
    } catch (error) {
      apiErrorT(res, 'Failed to initialize the system: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    apiSuccessT(res, 'System initialized successfully', null);
  }

  /** `model.UpdateOption` — the option row behind the legacy package vars. */
  private async saveOption(key: string, value: string): Promise<void> {
    await this.database.main.option.upsert({
      where: { key },
      create: { key, value },
      update: { value },
    });
  }
}

/** `controller/setup.go:boolToString`. */
function boolToString(b: boolean): string {
  return b ? 'true' : 'false';
}
