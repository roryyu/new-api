export interface ProtocolStreamConverter {
  convert(event: string): string;
  finish(): string;
}

export class ChainedStreamConverter implements ProtocolStreamConverter {
  constructor(private readonly converters: readonly ProtocolStreamConverter[]) {}

  convert(event: string): string {
    let output = event;
    for (const converter of this.converters) output = mapEvents(output, converter);
    return output;
  }

  finish(): string {
    let output = '';
    for (const [index, converter] of this.converters.entries()) {
      output += converter.finish();
      for (const next of this.converters.slice(index + 1)) output = mapEvents(output, next);
    }
    return output;
  }
}

function mapEvents(value: string, converter: ProtocolStreamConverter): string {
  const parts = value.split(/(\r?\n\r?\n|\r\r)/);
  let produced = false;
  for (let index = 0; index < parts.length; index += 2) {
    if (parts[index] === '') continue;
    parts[index] = converter.convert(parts[index]);
    produced ||= parts[index] !== '';
  }
  return produced ? parts.join('') : '';
}
