import type { Channel } from '../../../generated/sqlite';
import { unmarshal } from '../../common/json';
import { parseChannelOtherSettings, parseChannelSettings } from '../../relaykit/dto/channel-settings';

export function removeDisabledFields(
  channel: Partial<Pick<Channel, 'setting' | 'settings'>>,
  request: Record<string, unknown>,
): Record<string, unknown> {
  let settings: ReturnType<typeof parseChannelSettings>;
  let other: ReturnType<typeof parseChannelOtherSettings>;
  try {
    settings = parseChannelSettings(unmarshal(channel.setting ?? '{}'));
  } catch {
    return request;
  }
  if (settings.pass_through_body_enabled === true) return request;
  try {
    other = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}'));
  } catch {
    return request;
  }
  const outbound = { ...request };
  if (other.allow_service_tier !== true) delete outbound.service_tier;
  if (other.allow_inference_geo !== true) delete outbound.inference_geo;
  if (other.allow_speed !== true) delete outbound.speed;
  if (other.disable_store === true) delete outbound.store;
  if (other.allow_safety_identifier !== true) delete outbound.safety_identifier;
  if (other.allow_include_obfuscation !== true && typeof outbound.stream_options === 'object' &&
    outbound.stream_options !== null && !Array.isArray(outbound.stream_options)) {
    const streamOptions = { ...outbound.stream_options } as Record<string, unknown>;
    delete streamOptions.include_obfuscation;
    if (Object.keys(streamOptions).length === 0) delete outbound.stream_options;
    else outbound.stream_options = streamOptions;
  }
  return outbound;
}
