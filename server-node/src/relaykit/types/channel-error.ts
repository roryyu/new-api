/** `types.ChannelError` — the channel snapshot an auto-ban or failure notice carries. */
export interface ChannelError {
  channelId: number;
  channelType: number;
  channelName: string;
  isMultiKey: boolean;
  autoBan: boolean;
  usingKey: string;
}

/** `types.NewChannelError`. */
export function newChannelError(
  channelId: number,
  channelType: number,
  channelName: string,
  isMultiKey: boolean,
  usingKey: string,
  autoBan: boolean,
): ChannelError {
  return { channelId, channelType, channelName, isMultiKey, autoBan, usingKey };
}
