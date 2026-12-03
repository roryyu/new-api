const IMAGE_FIELDS = [
  'negative_prompt',
  'image_size',
  'batch_size',
  'seed',
  'num_inference_steps',
  'guidance_scale',
  'cfg',
  'image',
  'image2',
  'image3',
] as const;

export function convertSiliconFlowImageRequest(
  request: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  let extras: Record<string, unknown> = {};
  if (isRecord(source)) {
    for (const field of IMAGE_FIELDS) {
      const value = source[field];
      if (value === undefined || value === null) continue;
      if (!validImageField(field, value)) {
        // The original implementation discards every provider extra when any known field fails to decode.
        extras = {};
        break;
      }
      extras[field] = value;
    }
  }

  const result: Record<string, unknown> = {
    model: request.model,
    prompt: request.prompt,
  };
  const values: Record<string, unknown> = {
    ...extras,
    image_size: nonEmpty(extras.image_size) ? extras.image_size : request.size,
    batch_size: positive(extras.batch_size) ? extras.batch_size : request.n,
  };
  for (const field of IMAGE_FIELDS) {
    const value = values[field];
    if (typeof value === 'string' ? value !== '' : typeof value === 'number' && value !== 0) {
      result[field] = value;
    }
  }
  return result;
}

function validImageField(field: (typeof IMAGE_FIELDS)[number], value: unknown): boolean {
  if (field === 'negative_prompt' || field === 'image_size' || field === 'image' || field === 'image2' || field === 'image3') {
    return typeof value === 'string';
  }
  if (field === 'guidance_scale' || field === 'cfg') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
