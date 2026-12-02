import { Controller, Get, Param, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import {
  marshalAnthropicModel,
  marshalGeminiModel,
  marshalOpenAiModel,
  type AnthropicModel,
  type OpenAiModel,
} from '../relaykit/dto/pricing';
import { getRelayAccess, RelayAuthGuard } from '../relay/relay-auth.guard';
import { RelayModelService } from '../service/relay-model';

@Controller()
@UseGuards(RelayAuthGuard)
export class RelayModelController {
  constructor(private readonly models: RelayModelService) {}

  @Get('v1/models')
  async listV1(@Req() request: Request, @Res() response: Response): Promise<void> {
    const models = await this.models.list(getRelayAccess(response));
    if (isAnthropicRequest(request)) {
      response.json(anthropicList(models));
      return;
    }
    if (header(request, 'x-goog-api-key') !== undefined || queryString(request, 'key') !== undefined) {
      response.json({ models: models.map(geminiModel), nextPageToken: null });
      return;
    }
    response.json({ success: true, data: models.map(marshalOpenAiModel), object: 'list' });
  }

  @Get('v1/models/:model')
  async retrieveV1(@Param('model') model: string, @Req() request: Request, @Res() response: Response): Promise<void> {
    const entry = this.models.retrieve(model);
    if (entry === null) {
      response.json({
        error: {
          message: `The model '${model}' does not exist`,
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
        },
      });
      return;
    }
    response.json(isAnthropicRequest(request) ? marshalAnthropicModel(toAnthropicModel(entry)) : marshalOpenAiModel(entry));
  }

  @Get('v1beta/models')
  async listGemini(@Res() response: Response): Promise<void> {
    const models = await this.models.list(getRelayAccess(response));
    response.json({ models: models.map(geminiModel), nextPageToken: null });
  }

  @Get('v1beta/openai/models')
  async listOpenAI(@Res() response: Response): Promise<void> {
    const models = await this.models.list(getRelayAccess(response));
    response.json({ success: true, data: models.map(marshalOpenAiModel), object: 'list' });
  }
}

function isAnthropicRequest(request: Request): boolean {
  return header(request, 'x-api-key') !== undefined && header(request, 'anthropic-version') !== undefined;
}

function header(request: Request, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function queryString(request: Request, name: string): string | undefined {
  const value = request.query[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function toAnthropicModel(model: OpenAiModel): AnthropicModel {
  return {
    id: model.id,
    createdAt: new Date(model.created * 1000).toISOString().replace('.000Z', 'Z'),
    displayName: model.id,
    type: 'model',
  };
}

function anthropicList(models: OpenAiModel[]): Record<string, unknown> {
  return {
    data: models.map((model) => marshalAnthropicModel(toAnthropicModel(model))),
    first_id: models[0]?.id ?? '',
    has_more: false,
    last_id: models.at(-1)?.id ?? '',
  };
}

function geminiModel(model: OpenAiModel): Record<string, unknown> {
  return marshalGeminiModel({ name: model.id, displayName: model.id });
}
