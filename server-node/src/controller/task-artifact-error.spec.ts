/**
 * The artifact error responses `controller/task.go` writes: the OpenAI or
 * dashboard body shape per route prefix, and the capability collapse that turns
 * every failure into a plain 404 so a signed URL never leaks why it failed.
 */

import type { Request, Response } from 'express';

import { RelayError } from '../relay/errors';
import { artifactError } from '../service/task-artifact';
import { writeTaskArtifactError } from './task';

type Captured = { res: Response; req: Request; status: () => number; body: () => unknown; headers: () => Record<string, string> };

function capture(options: { path?: string; capability?: boolean } = {}): Captured {
  const locals: Record<string, unknown> = {};
  if (options.capability === true) locals['task_artifact_capability'] = true;
  const headers: Record<string, string> = {};
  let statusCode = 0;
  let body: unknown;
  const res = {
    headersSent: false,
    locals,
    setHeader: (name: string, value: string) => {
      headers[name] = value;
      return res;
    },
    status: (value: number) => {
      statusCode = value;
      return res;
    },
    json: (value: unknown) => {
      body = value;
      return res;
    },
  } as unknown as Response;
  const req = { path: options.path ?? '/v1/tasks/t1/artifacts/v1/content' } as unknown as Request;
  return { res, req, status: () => statusCode, body: () => body, headers: () => headers };
}

describe('writeTaskArtifactError', () => {
  it('renders a relay error as an OpenAI error with the code in type and code', () => {
    const c = capture();
    writeTaskArtifactError(c.req, c.res, artifactError(409, 'artifact_not_ready', 'Task artifacts are not ready'));
    expect(c.status()).toBe(409);
    expect(c.body()).toEqual({
      error: { message: 'Task artifacts are not ready', type: 'artifact_not_ready', code: 'artifact_not_ready' },
    });
    expect(c.headers()['Cache-Control']).toBe('private, no-store');
  });

  it('renders the dashboard body for an /api path', () => {
    const c = capture({ path: '/api/task/t1/artifacts' });
    writeTaskArtifactError(c.req, c.res, artifactError(500, 'artifact_url_error', 'Failed to build artifact content URL'));
    expect(c.status()).toBe(500);
    expect(c.body()).toEqual({
      success: false,
      code: 'artifact_url_error',
      message: 'Failed to build artifact content URL',
    });
  });

  it('collapses every failure to not found when a capability authenticated the request', () => {
    for (const error of [
      artifactError(500, 'artifact_internal_error', 'Failed to query task'),
      artifactError(503, 'artifact_plugin_unavailable', 'Artifact preview plugin is unavailable'),
      new RelayError(502, { message: 'bad upstream', type: 'artifact_upstream_error', param: '', code: 'artifact_upstream_error' }),
    ]) {
      const c = capture({ capability: true });
      writeTaskArtifactError(c.req, c.res, error);
      expect(c.status()).toBe(404);
      expect(c.body()).toEqual({
        error: { message: 'Task or artifact not found', type: 'artifact_not_found', code: 'artifact_not_found' },
      });
    }
  });

  it('keeps the real status for a token-authenticated content request', () => {
    const c = capture();
    writeTaskArtifactError(c.req, c.res, artifactError(500, 'artifact_internal_error', 'Failed to query task'));
    expect(c.status()).toBe(500);
  });

  it('falls back to the upstream error when the failure carries no relay code', () => {
    const c = capture();
    writeTaskArtifactError(c.req, c.res, new Error('socket hang up'));
    expect(c.status()).toBe(502);
    expect(c.body()).toEqual({
      error: { message: 'Failed to fetch artifact content', type: 'artifact_upstream_error', code: 'artifact_upstream_error' },
    });
  });

  it('writes nothing once the response has started', () => {
    const c = capture();
    (c.res as { headersSent: boolean }).headersSent = true;
    writeTaskArtifactError(c.req, c.res, artifactError(404, 'artifact_not_found', 'Task or artifact not found'));
    expect(c.status()).toBe(0);
    expect(c.body()).toBeUndefined();
  });
});
