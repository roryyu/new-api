import { logText } from '../common/log-text';
import { logWarn, type LogContext } from '../logger/logger';
import type { ConversionDiagnostic } from '../relaykit/types/conversion';

const MAX_CONVERSION_DIAGNOSTICS = 32;

export class ConversionDiagnosticRecorder {
  private readonly diagnostics: ConversionDiagnostic[] = [];
  private readonly keys = new Set<string>();
  private truncated = false;

  constructor(private readonly context: LogContext = null) {}

  record(diagnostics: readonly ConversionDiagnostic[]): void {
    for (const diagnostic of diagnostics) {
      const key = JSON.stringify([
        diagnostic.code,
        diagnostic.path ?? '',
        diagnostic.severity,
        diagnostic.from,
        diagnostic.to,
      ]);
      if (this.keys.has(key)) continue;
      if (this.diagnostics.length >= MAX_CONVERSION_DIAGNOSTICS) {
        if (!this.truncated) {
          this.truncated = true;
          logWarn(this.context, logText(
            'conversion diagnostics truncated after %d distinct entries',
            MAX_CONVERSION_DIAGNOSTICS,
          ));
        }
        continue;
      }
      this.keys.add(key);
      this.diagnostics.push({ ...diagnostic });
      logWarn(this.context, logText(
        'conversion diagnostic: code=%q severity=%q from=%q to=%q path=%q message=%q',
        diagnostic.code,
        diagnostic.severity,
        diagnostic.from,
        diagnostic.to,
        diagnostic.path ?? '',
        diagnostic.message,
      ));
    }
  }

  snapshot(): ConversionDiagnostic[] {
    return this.diagnostics.map((diagnostic) => ({ ...diagnostic }));
  }

  isTruncated(): boolean {
    return this.truncated;
  }
}
