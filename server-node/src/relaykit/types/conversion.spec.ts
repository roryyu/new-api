/**
 * The conversion-loss policy and its error text against
 * `relaykit/types/conversion.go:43-75`.
 *
 * `Error()` composes the sentence an operator sees when a route refuses to
 * convert, and `RejectConversionLoss` decides whether that sentence is produced
 * at all, so both the join order and the per-policy filter are asserted here.
 */

import {
  ConversionDiagnosticSeverity,
  ConversionLossError,
  ConversionLossPolicy,
  rejectConversionLoss,
  type ConversionDiagnostic,
} from './conversion';
import { RelayFormat } from './endpoint-type';

function diagnostic(
  overrides: Partial<ConversionDiagnostic> = {},
): ConversionDiagnostic {
  return {
    code: 'tool_cache_control_dropped',
    message: 'cache_control was dropped',
    severity: ConversionDiagnosticSeverity.Warning,
    from: RelayFormat.Claude,
    to: RelayFormat.OpenAi,
    ...overrides,
  };
}

describe('rejectConversionLoss', () => {
  const warning = diagnostic();
  const error = diagnostic({
    code: 'tool_choice_dropped',
    severity: ConversionDiagnosticSeverity.Error,
  });

  it('allows everything under the default policy', () => {
    expect(rejectConversionLoss(ConversionLossPolicy.Allow, [error])).toBeNull();
  });

  it('allows a conversion with nothing to report under every policy', () => {
    expect(rejectConversionLoss(ConversionLossPolicy.Safe, [])).toBeNull();
    expect(rejectConversionLoss(ConversionLossPolicy.Strict, [])).toBeNull();
  });

  it('keeps warnings and rejects only execution losses under safe', () => {
    const rejection = rejectConversionLoss(ConversionLossPolicy.Safe, [warning, error]);
    expect(rejection?.diagnostics).toEqual([error]);
  });

  it('rejects any loss under strict', () => {
    const rejection = rejectConversionLoss(ConversionLossPolicy.Strict, [warning, error]);
    expect(rejection?.diagnostics).toEqual([warning, error]);
  });

  it('returns null when safe has no error to reject', () => {
    expect(rejectConversionLoss(ConversionLossPolicy.Safe, [warning])).toBeNull();
  });
});

describe('ConversionLossError', () => {
  it('names the loss without listing anything when there is nothing to list', () => {
    expect(new ConversionLossError([]).message).toBe('conversion would lose protocol semantics');
  });

  it('prefixes a path and falls back to the code', () => {
    expect(new ConversionLossError([diagnostic({ path: 'messages[0]' })]).message).toBe(
      'conversion would lose protocol semantics: messages[0]: cache_control was dropped',
    );
    expect(new ConversionLossError([diagnostic({ message: '' })]).message).toBe(
      'conversion would lose protocol semantics: tool_cache_control_dropped',
    );
    expect(new ConversionLossError([diagnostic({ message: '', path: 'tools[1]' })]).message).toBe(
      'conversion would lose protocol semantics: tools[1]: tool_cache_control_dropped',
    );
  });

  it('joins every diagnostic in the order it was reported', () => {
    const error = new ConversionLossError([
      diagnostic({ code: 'a', message: 'first' }),
      diagnostic({ code: 'b', message: 'second', path: 'p' }),
    ]);
    expect(error.message).toBe('conversion would lose protocol semantics: first; p: second');
    expect(error).toBeInstanceOf(Error);
  });
});
