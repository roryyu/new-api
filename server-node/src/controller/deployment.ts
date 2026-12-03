/**
 * The `/api/deployments` console routes
 * over the io.net CaaS client. The response field names, the status-string
 * normalisation and the time-remaining phrasing are the original implementation's, because the shipped
 * console reads exactly those keys.
 */

import { Body, Controller, Delete, Get, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiError, apiErrorMsg, apiSuccess } from '../common/api-response';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import {
  DeploymentService,
  GO_ZERO_TIME_UNIX,
  parseDeploymentRequestBody,
  parseExtendDurationRequestBody,
  parsePriceEstimationRequestBody,
  parseUpstreamTime,
  parseUpdateDeploymentRequestBody,
  type IonetDeployment,
} from '../service/deployment';

/** `common.ItemsPerPage`. */
const ITEMS_PER_PAGE = 10;

/** `computeStatusCounts`'s pre-zeroed statuses. */
const DEPLOYMENT_STATUSES = [
  'running',
  'completed',
  'failed',
  'deployment requested',
  'termination requested',
  'destroyed',
];

/** `mapIoNetDeployment` — the console's row shape for a listed deployment. */
function mapIoNetDeployment(d: IonetDeployment): Record<string, unknown> {
  const created = d.createdAtUnix ?? Math.floor(Date.now() / 1000);
  const timeRemainingHours = Math.trunc(d.computeMinutesRemaining / 60);
  const timeRemainingMins = d.computeMinutesRemaining % 60;
  let timeRemaining: string;
  if (timeRemainingHours > 0) {
    timeRemaining = `${timeRemainingHours} hour ${timeRemainingMins} minutes`;
  } else if (timeRemainingMins > 0) {
    timeRemaining = `${timeRemainingMins} minutes`;
  } else {
    timeRemaining = 'completed';
  }

  return {
    id: d.id,
    deployment_name: d.name,
    container_name: d.name,
    status: d.status.toLowerCase(),
    type: 'Container',
    time_remaining: timeRemaining,
    time_remaining_minutes: d.computeMinutesRemaining,
    hardware_info: `${d.brandName} ${d.hardwareName} x${d.hardwareQuantity}`,
    hardware_name: d.hardwareName,
    brand_name: d.brandName,
    hardware_quantity: d.hardwareQuantity,
    completed_percent: d.completedPercent,
    compute_minutes_served: d.computeMinutesServed,
    compute_minutes_remaining: d.computeMinutesRemaining,
    created_at: created,
    updated_at: created,
    model_name: '',
    model_version: '',
    instance_count: d.hardwareQuantity,
    resource_config: { cpu: '', memory: '', gpu: String(d.hardwareQuantity) },
    description: '',
    provider: 'io.net',
  };
}

/** `computeStatusCounts` — `all` plus one entry per observed status. */
function computeStatusCounts(total: number, deployments: IonetDeployment[]): Record<string, number> {
  const counts: Record<string, number> = { all: total };
  for (const status of DEPLOYMENT_STATUSES) counts[status] = 0;
  for (const d of deployments) {
    const status = d.status.trim().toLowerCase();
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

/** The first query value, the way `c.Query` reads one. */
function queryValue(query: Record<string, unknown>, key: string): string {
  const value = query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value[0];
    if (typeof first === 'string') return first;
  }
  return '';
}

/** `strconv.Atoi` — an optional sign and digits, nothing else. */
function parseGoInt(text: string): number | null {
  if (!/^[+-]?\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** `common.GetPageQuery` — page from `p`, size from `page_size`/`ps`/`size`, cap 100. */
function getPageQuery(query: Record<string, unknown>): { page: number; pageSize: number } {
  const pParsed = parseGoInt(queryValue(query, 'p'));
  let page = pParsed ?? 0;
  const pageSizeParsed = parseGoInt(queryValue(query, 'page_size'));
  let pageSize = pageSizeParsed ?? 0;
  if (page < 1) {
    // The original implementation re-reads `p`: a parsed non-zero value wins, otherwise the default.
    page = pParsed !== null && pParsed !== 0 ? pParsed : 1;
  }
  if (pageSize === 0) {
    const psAlt = parseGoInt(queryValue(query, 'ps'));
    if (psAlt !== null && psAlt !== 0) pageSize = psAlt;
    if (pageSize === 0) {
      const sizeAlt = parseGoInt(queryValue(query, 'size'));
      if (sizeAlt !== null && sizeAlt !== 0) pageSize = sizeAlt;
    }
    if (pageSize === 0) pageSize = ITEMS_PER_PAGE;
  }
  if (pageSize > 100) pageSize = 100;
  return { page, pageSize };
}

/** The original implementation's `fmt.Errorf("…: %w")` for the two prefixes this controller adds. */
function withPrefix(prefix: string, error: unknown): Error {
  return new Error(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
}

/** `time.Parse(time.RFC3339, …)` for a query parameter: an invalid value is ignored. */
function parseRFC3339Query(text: string): number | null {
  try {
    return parseUpstreamTime(text, false);
  } catch {
    return null;
  }
}

@Controller('api/deployments')
@UseGuards(AdminAuthGuard)
export class DeploymentController {
  constructor(private readonly deployments: DeploymentService) {}

  /** `getIoAPIKey` — answers null after writing the console error when the gate fails. */
  private async requireApiKey(res: Response): Promise<string | null> {
    const settings = await this.deployments.getSettings();
    const apiKey = settings.ionetApiKey.trim();
    if (!settings.ionetEnabled || apiKey === '') {
      apiErrorMsg(res, 'io.net model deployment is not enabled or api key missing');
      return null;
    }
    return apiKey;
  }

  @Get('settings')
  async getSettings(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const settings = await this.deployments.getSettings();
    const hasApiKey = settings.ionetApiKey.trim() !== '';
    apiSuccess(res, {
      provider: 'io.net',
      enabled: settings.ionetEnabled,
      configured: hasApiKey,
      can_connect: settings.ionetEnabled && hasApiKey,
    });
  }

  @Post(['settings/test-connection', 'test-connection'])
  async testConnection(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let apiKey = '';
    if (body !== undefined && body !== null) {
      // The original implementation reads the raw body, skips blank bodies and rejects the rest that is
      // not an object carrying a string `api_key`.
      if (typeof body !== 'object' || Array.isArray(body)) {
        apiErrorMsg(res, 'invalid request payload');
        return;
      }
      const raw = (body as Record<string, unknown>)['api_key'];
      if (raw !== undefined && raw !== null && typeof raw !== 'string') {
        apiErrorMsg(res, 'invalid request payload');
        return;
      }
      apiKey = typeof raw === 'string' ? raw : '';
    }
    apiKey = apiKey.trim();
    if (apiKey === '') {
      apiKey = (await this.deployments.getSettings()).ionetApiKey.trim();
      if (apiKey === '') {
        apiErrorMsg(res, 'api_key is required');
        return;
      }
    }

    try {
      const result = await this.deployments.getMaxGPUsPerContainer(apiKey);
      let totalAvailable = result.total;
      if (totalAvailable === 0) {
        for (const hw of result.hardware) totalAvailable += hw.available;
      }
      apiSuccess(res, { hardware_count: result.hardware.length, total_available: totalAvailable });
    } catch (error) {
      // The original implementation's `*ionet.APIError` branch here is dead code — the client wraps the
      // error before it returns — so every failure surfaces through ApiError.
      apiError(res, error as Error);
    }
  }

  @Get()
  async getAllDeployments(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const { page, pageSize } = getPageQuery(query);
    const status = queryValue(query, 'status').trim().toLowerCase();
    try {
      const list = await this.deployments.listDeployments(apiKey, { status, page, pageSize });
      const items = list.deployments.map((deployment) => mapIoNetDeployment(deployment));
      apiSuccess(res, {
        page,
        page_size: pageSize,
        total: list.total,
        items,
        status_counts: computeStatusCounts(list.total, list.deployments),
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get('search')
  async searchDeployments(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const { page, pageSize } = getPageQuery(query);
    const status = queryValue(query, 'status').trim().toLowerCase();
    const keyword = queryValue(query, 'keyword').trim();
    try {
      const list = await this.deployments.listDeployments(apiKey, { status, page, pageSize });
      const keywordLower = keyword.toLowerCase();
      const filtered =
        keyword === '' ? list.deployments : list.deployments.filter((d) => d.name.toLowerCase().includes(keywordLower));
      const items = filtered.map((deployment) => mapIoNetDeployment(deployment));
      apiSuccess(res, {
        page,
        page_size: pageSize,
        total: keyword === '' ? list.total : filtered.length,
        items,
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get('hardware-types')
  async getHardwareTypes(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    try {
      const { hardwareTypes, totalAvailable } = await this.deployments.listHardwareTypes(apiKey);
      const items = hardwareTypes.map((hw) => {
        const item: Record<string, unknown> = {
          id: hw.id,
          name: hw.name,
          gpu_type: '',
          gpu_memory: 0,
          max_gpus: hw.maxGpus,
          hourly_rate: 0,
          available: hw.available,
        };
        if (hw.brandName !== '') item.brand_name = hw.brandName;
        if (hw.availableCount !== 0) item.available_count = hw.availableCount;
        return item;
      });
      apiSuccess(res, { hardware_types: items, total: items.length, total_available: totalAvailable });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get('locations')
  async getLocations(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    try {
      const response = await this.deployments.listLocations(apiKey);
      let total = response.total;
      if (total === 0) total = response.locations.length;
      const locations = response.locations.map((location) => {
        // `ionet.Location` re-marshalled: zero-valued `omitempty` fields drop.
        const item: Record<string, unknown> = { id: location.id, name: location.name };
        if (location.iso2 !== '') item.iso2 = location.iso2;
        if (location.region !== '') item.region = location.region;
        if (location.country !== '') item.country = location.country;
        if (location.latitude !== 0) item.latitude = location.latitude;
        if (location.longitude !== 0) item.longitude = location.longitude;
        if (location.available !== 0) item.available = location.available;
        if (location.description !== '') item.description = location.description;
        return item;
      });
      apiSuccess(res, { locations, total });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get('available-replicas')
  async getAvailableReplicas(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const hardwareIdText = queryValue(query, 'hardware_id');
    if (hardwareIdText === '') {
      apiErrorMsg(res, 'hardware_id parameter is required');
      return;
    }
    const hardwareId = parseGoInt(hardwareIdText);
    if (hardwareId === null || hardwareId <= 0) {
      apiErrorMsg(res, 'invalid hardware_id parameter');
      return;
    }
    let gpuCount = 1;
    const gpuCountText = queryValue(query, 'gpu_count');
    if (gpuCountText !== '') {
      const parsed = parseGoInt(gpuCountText);
      if (parsed !== null && parsed > 0) gpuCount = parsed;
    }
    try {
      const response = await this.deployments.getAvailableReplicas(apiKey, hardwareId, gpuCount);
      apiSuccess(res, {
        replicas: response.replicas.map((replica) => ({
          location_id: replica.locationId,
          location_name: replica.locationName,
          hardware_id: replica.hardwareId,
          hardware_name: replica.hardwareName,
          available_count: replica.availableCount,
          max_gpus: replica.maxGpus,
        })),
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Post('price-estimation')
  async getPriceEstimation(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    try {
      const request = parsePriceEstimationRequestBody(body);
      const price = await this.deployments.getPriceEstimation(apiKey, request);
      apiSuccess(res, {
        estimated_cost: price.estimatedCost,
        currency: price.currency,
        price_breakdown: {
          compute_cost: price.priceBreakdown.computeCost,
          total_cost: price.priceBreakdown.totalCost,
          hourly_rate: price.priceBreakdown.hourlyRate,
        },
        estimation_valid: price.estimationValid,
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get('check-name')
  async checkClusterNameAvailability(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const clusterName = queryValue(query, 'name').trim();
    if (clusterName === '') {
      apiErrorMsg(res, 'name parameter is required');
      return;
    }
    try {
      const available = await this.deployments.checkClusterNameAvailability(apiKey, clusterName);
      apiSuccess(res, { available, name: clusterName });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Post()
  async createDeployment(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    try {
      const request = parseDeploymentRequestBody(body);
      const created = await this.deployments.deployContainer(apiKey, request);
      apiSuccess(res, {
        deployment_id: created.deploymentId,
        status: created.status,
        message: 'Deployment created successfully',
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get(':id')
  async getDeployment(@Param('id') id: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    try {
      const details = await this.deployments.getDeployment(apiKey, deploymentId);
      apiSuccess(res, {
        id: details.id,
        deployment_name: details.id,
        model_name: '',
        model_version: '',
        status: details.status.toLowerCase(),
        instance_count: details.totalContainers,
        hardware_id: details.hardwareId,
        resource_config: { cpu: '', memory: '', gpu: String(details.totalGpus) },
        created_at: details.createdAtUnix ?? GO_ZERO_TIME_UNIX,
        updated_at: details.createdAtUnix ?? GO_ZERO_TIME_UNIX,
        description: '',
        amount_paid: details.amountPaid,
        completed_percent: details.completedPercent,
        gpus_per_container: details.gpusPerContainer,
        total_gpus: details.totalGpus,
        total_containers: details.totalContainers,
        hardware_name: details.hardwareName,
        brand_name: details.brandName,
        compute_minutes_served: details.computeMinutesServed,
        compute_minutes_remaining: details.computeMinutesRemaining,
        locations: details.locations,
        container_config: {
          entrypoint: details.containerConfig.entrypoint,
          env_variables: details.containerConfig.envVariables,
          traffic_port: details.containerConfig.trafficPort,
          image_url: details.containerConfig.imageUrl,
        },
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get(':id/logs')
  async getDeploymentLogs(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    setAuthNoStore(res);
    // The original implementation uses the public-API client here, but the credential gate is the same.
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    const containerId = queryValue(query, 'container_id');
    if (containerId === '') {
      apiErrorMsg(res, 'container_id parameter is required');
      return;
    }
    let limit = 100;
    const limitText = queryValue(query, 'limit');
    if (limitText !== '') {
      const parsed = parseGoInt(limitText);
      if (parsed !== null && parsed > 0) limit = Math.min(parsed, 1000);
    }
    try {
      const rawLogs = await this.deployments.getContainerLogsRaw(apiKey, deploymentId, containerId, {
        level: queryValue(query, 'level'),
        stream: queryValue(query, 'stream'),
        limit,
        cursor: queryValue(query, 'cursor'),
        follow: queryValue(query, 'follow') === 'true',
        startTime: parseRFC3339Query(queryValue(query, 'start_time')),
        endTime: parseRFC3339Query(queryValue(query, 'end_time')),
      });
      apiSuccess(res, rawLogs);
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get(':id/containers')
  async listDeploymentContainers(@Param('id') id: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    try {
      const containers = await this.deployments.listContainers(apiKey, deploymentId);
      const items = containers.workers.map((ctr) => ({
        container_id: ctr.containerId,
        device_id: ctr.deviceId,
        status: ctr.status.trim().toLowerCase(),
        hardware: ctr.hardware,
        brand_name: ctr.brandName,
        created_at: ctr.createdAtUnix ?? GO_ZERO_TIME_UNIX,
        uptime_percent: ctr.uptimePercent,
        gpus_per_container: ctr.gpusPerContainer,
        public_url: ctr.publicUrl,
        events: (ctr.containerEvents ?? []).map((event) => ({
          time: event.timeUnix ?? GO_ZERO_TIME_UNIX,
          message: event.message,
        })),
      }));
      apiSuccess(res, { total: containers.total, containers: items });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Get(':id/containers/:container_id')
  async getContainerDetails(
    @Param('id') id: string,
    @Param('container_id') containerIdParam: string,
    @Res() res: Response,
  ): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    const containerId = containerIdParam.trim();
    if (containerId === '') {
      apiErrorMsg(res, 'container ID is required');
      return;
    }
    try {
      const details = await this.deployments.getContainerDetails(apiKey, deploymentId, containerId);
      // The original implementation's `details == nil` branch is unreachable: the decoder always yields a struct.
      apiSuccess(res, {
        deployment_id: deploymentId,
        container_id: details.containerId,
        device_id: details.deviceId,
        status: details.status.trim().toLowerCase(),
        hardware: details.hardware,
        brand_name: details.brandName,
        created_at: details.createdAtUnix ?? GO_ZERO_TIME_UNIX,
        uptime_percent: details.uptimePercent,
        gpus_per_container: details.gpusPerContainer,
        public_url: details.publicUrl,
        events: (details.containerEvents ?? []).map((event) => ({
          time: event.timeUnix ?? GO_ZERO_TIME_UNIX,
          message: event.message,
        })),
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Put(':id')
  async updateDeployment(@Param('id') id: string, @Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    try {
      const request = parseUpdateDeploymentRequestBody(body);
      const updated = await this.deployments.updateDeployment(apiKey, deploymentId, request);
      apiSuccess(res, { status: updated.status, deployment_id: updated.deploymentId });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Put(':id/name')
  async updateDeploymentName(@Param('id') id: string, @Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    const obj = body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
    const rawName = obj['name'];
    if (rawName === undefined || rawName === null || rawName === '') {
      // gin's `binding:"required"` rejection for a missing or empty name.
      apiError(res, new Error("Key: 'req.Name' Error:Field validation for 'Name' failed on the 'required' tag"));
      return;
    }
    if (typeof rawName !== 'string') {
      apiError(res, new Error('json: cannot unmarshal value into Go struct field .name of type string'));
      return;
    }
    const name = rawName.trim();
    if (name === '') {
      apiErrorMsg(res, 'deployment name cannot be empty');
      return;
    }
    try {
      let available: boolean;
      try {
        available = await this.deployments.checkClusterNameAvailability(apiKey, name);
      } catch (error) {
        throw withPrefix('failed to check name availability', error);
      }
      if (!available) {
        apiErrorMsg(res, 'deployment name is not available, please choose a different name');
        return;
      }
      const updated = await this.deployments.updateClusterName(apiKey, deploymentId, name);
      apiSuccess(res, { status: updated.status, message: updated.message, id: deploymentId, name });
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Post(':id/extend')
  async extendDeployment(@Param('id') id: string, @Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    try {
      const durationHours = parseExtendDurationRequestBody(body);
      const details = await this.deployments.extendDeployment(apiKey, deploymentId, durationHours);
      // The original implementation rebuilds a list-shaped deployment from the detail response.
      const summary: IonetDeployment = {
        id: details.id,
        status: details.status,
        name: deploymentId,
        completedPercent: details.completedPercent,
        hardwareQuantity: details.totalGpus,
        brandName: details.brandName,
        hardwareName: details.hardwareName,
        computeMinutesServed: details.computeMinutesServed,
        computeMinutesRemaining: details.computeMinutesRemaining,
        createdAtUnix: details.createdAtUnix,
      };
      apiSuccess(res, mapIoNetDeployment(summary));
    } catch (error) {
      apiError(res, error as Error);
    }
  }

  @Delete(':id')
  async deleteDeployment(@Param('id') id: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const apiKey = await this.requireApiKey(res);
    if (apiKey === null) return;
    const deploymentId = id.trim();
    if (deploymentId === '') {
      apiErrorMsg(res, 'deployment ID is required');
      return;
    }
    try {
      const deleted = await this.deployments.deleteDeployment(apiKey, deploymentId);
      apiSuccess(res, {
        status: deleted.status,
        deployment_id: deleted.deploymentId,
        message: 'Deployment termination requested successfully',
      });
    } catch (error) {
      apiError(res, error as Error);
    }
  }
}
