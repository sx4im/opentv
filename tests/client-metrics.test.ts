import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createOpenDesignTaskFailureError, OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { LinkError } from '../server/providers/link.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';

it('preserves mutually exclusive policy categories through redacted Link and media errors', () => {
  const input = { code: 'content_policy_violation', message: 'InputImageSensitiveContentDetected.PrivacyInformation' };
  const output = { code: 'OutputVideoSensitiveContentDetected.Other' };
  for (const [error, category] of [
    [new OpenDesignMediaError('image', 403, JSON.stringify({ error: input })), 'input_policy_rejected'],
    [new LinkError(403, { error: { code: 'input_policy', message: 'private' } }), 'input_policy_rejected'],
    [createOpenDesignTaskFailureError('video', 'failed', output), 'output_policy_rejected'],
    [new OpenDesignMediaError('video', 400, 'output_policy'), 'output_policy_rejected'],
    [{ code: 'InputTextSensitiveContentDetected' }, 'input_policy_rejected'],
    [{ code: 'output_policy', status: 403 }, 'output_policy_rejected'],
    [new Error('input_policy output_policy'), 'content_policy'],
    [new OpenDesignMediaError('image', 403, 'content_policy_violation'), 'content_policy'],
    [new Error('ContentFilter'), 'content_policy'],
    [{ status: 403 }, 'tier_limit_exceeded'],
  ] as const) assert.equal(classifyTrackingError(error), category);
});
