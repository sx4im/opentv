export interface TrackingError {
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  authExpired?: unknown;
  billing?: { code?: unknown };
  message?: unknown;
  policyCategory?: unknown;
}

// Only the sidecar and web handle provider responses. Keep their parser out of Electron startup.
declare const __OPENTV_MAIN_PROCESS__: boolean;
export function trackingPolicy(error: unknown) {
  if (typeof __OPENTV_MAIN_PROCESS__ !== 'undefined' && __OPENTV_MAIN_PROCESS__) return;
  if (typeof error === 'string') return contentPolicyCategory(error);
  const record = error as TrackingError;
  return contentPolicyCategory([record.policyCategory, record.code, record.message].filter(v => typeof v === 'string').join(' '));
}

// Inspect provider codes before redaction. Never carry the original body into telemetry.
export function contentPolicyCategory(text: string) {
  const sides = new Set(Array.from(text.matchAll(/(?<![a-z0-9])(input|output)(?:[_ -]?policy|(?:image|text|prompt|audio|video)?sensitivecontentdetected)/gi),
    match => match[1].toLowerCase()));
  if (sides.size === 1) return sides.has('input') ? 'input_policy_rejected' : 'output_policy_rejected';
  if (sides.size || /content[_ -]?(policy|filter|moderation)|safety[_ -]?(check|filter|violation)|moderation_blocked|sensitive[_ -]?content/i.test(text)) {
    return 'content_policy';
  }
}
