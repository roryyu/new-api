/**
 * `setting/operation_setting/operation_setting.go` — the two site switches and
 * the upstream error phrases that disable a channel.
 *
 * These are package variables the option layer writes directly rather than a
 * registered struct, which is why there is no schema here and why they sit on
 * one object: an importer must be able to replace the keyword slice, which an
 * exported `let` would not allow across modules.
 */

/** The package vars of `operation_setting.go:5-16`. */
export const operationSetting = {
  /** `DemoSiteEnabled`. */
  demoSiteEnabled: false,
  /** `SelfUseModeEnabled`. */
  selfUseModeEnabled: false,
  /** `AutomaticDisableKeywords` — matched against an upstream failure. */
  automaticDisableKeywords: [
    'Your credit balance is too low',
    'This organization has been disabled.',
    'You exceeded your current quota',
    'Permission denied',
    'The security token included in the request is invalid',
    'Operation not allowed',
    'Your account is not authorized',
  ],
};

/** `AutomaticDisableKeywordsToString` — the text the console edits. */
export function automaticDisableKeywordsToString(): string {
  return operationSetting.automaticDisableKeywords.join('\n');
}

/**
 * `AutomaticDisableKeywordsFromString` — the console's text back into the list.
 * Go rebuilds the slice from nothing, so a body whose every line is blank
 * leaves the gateway with no keyword to match, and each entry is trimmed and
 * lower-cased before it is kept.
 */
export function automaticDisableKeywordsFromString(text: string): void {
  const keywords: string[] = [];
  for (const line of text.split('\n')) {
    const keyword = line.trim().toLowerCase();
    if (keyword !== '') keywords.push(keyword);
  }
  operationSetting.automaticDisableKeywords = keywords;
}
