/**
 * `relaykit/types/conversion.go` — what a protocol conversion reports when it
 * cannot carry everything over.
 *
 * A conversion that drops a tool definition, a cache marker, or a reasoning
 * block changes what the model will do, so the kit records a diagnostic per
 * loss and lets the deployment choose a policy. `allow` (the default) reports
 * and continues; `safe` rejects only losses that change execution semantics,
 * i.e. an `error` severity; `strict` rejects any loss at all. The rejection
 * message is what an operator or a client reads, so it lists every rejected
 * diagnostic as `path: message`, joined with `; `, with the code standing in for
 * an empty message.
 */

import type { RelayFormat } from './endpoint-type';

/** `types.ConversionDiagnosticSeverity`. */
export const ConversionDiagnosticSeverity = {
  Warning: 'warning',
  Error: 'error',
} as const;

export type ConversionDiagnosticSeverity =
  (typeof ConversionDiagnosticSeverity)[keyof typeof ConversionDiagnosticSeverity];

/** `types.ConversionLossPolicy`. */
export const ConversionLossPolicy = {
  /** Reject request-phase losses that change tool execution semantics. */
  Safe: 'safe',
  /** Reject every lossy conversion, including presentation-only metadata. */
  Strict: 'strict',
  /** The default: convert and report. */
  Allow: 'allow',
} as const;

export type ConversionLossPolicy = (typeof ConversionLossPolicy)[keyof typeof ConversionLossPolicy];

/** `types.ConversionDiagnostic`. */
export interface ConversionDiagnostic {
  code: string;
  path?: string;
  message: string;
  severity: ConversionDiagnosticSeverity;
  from: RelayFormat | '';
  to: RelayFormat | '';
}

const lossMessage = 'conversion would lose protocol semantics';

/** `types.ConversionLossError`. */
export class ConversionLossError extends Error {
  constructor(readonly diagnostics: ConversionDiagnostic[]) {
    super(describeLoss(diagnostics));
    this.name = 'ConversionLossError';
  }
}

function describeLoss(diagnostics: ConversionDiagnostic[]): string {
  if (diagnostics.length === 0) return lossMessage;
  const messages = diagnostics.map((diagnostic) => {
    const text = diagnostic.message === '' ? diagnostic.code : diagnostic.message;
    return diagnostic.path ? `${diagnostic.path}: ${text}` : text;
  });
  return `${lossMessage}: ${messages.join('; ')}`;
}

/**
 * `types.RejectConversionLoss`: the diagnostics the policy will not accept, or
 * `null` when the conversion may go through.
 */
export function rejectConversionLoss(
  policy: ConversionLossPolicy,
  diagnostics: ConversionDiagnostic[],
): ConversionLossError | null {
  if (policy === ConversionLossPolicy.Allow || diagnostics.length === 0) return null;
  const rejected = diagnostics.filter(
    (diagnostic) =>
      policy === ConversionLossPolicy.Strict ||
      diagnostic.severity === ConversionDiagnosticSeverity.Error,
  );
  if (rejected.length === 0) return null;
  return new ConversionLossError(rejected);
}
