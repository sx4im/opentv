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
    [new OpenDesignMediaError('image', 403, 'provider_input_policy'), 'input_policy_rejected'],
    [new OpenDesignMediaError('video', 403, 'OutputVideoSensitiveContentDetected.Test'), 'output_policy_rejected'],
    [{ status: 403 }, 'tier_limit_exceeded'],
  ] as const) assert.equal(classifyTrackingError(error), category);
});

it('scopes fresh AMR trace headers to account requests and keeps BYOK and redirects clean', async t => {
  const { createLinkCatalog } = await import('../server/providers/link.ts');
  const { fetchOpenDesignJson } = await import('../server/providers/opendesign.ts');
  const { generateCompatibleText } = await import('../server/providers/compatible.ts');
  const { downloadVideoContent } = await import('../server/providers/media-recovery.ts');
  const calls: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    calls.push(new Headers(init.headers));
    if (String(input).endsWith('/content')) {
      assert.equal(init.redirect, 'manual');
      return Response.redirect('https://storage.invalid/download');
    }
    return Response.json({ data: [], choices: [{ message: { content: 'ok' } }] });
  });
  const link = 'https://amr-link.open-design.ai';
  const api = 'https://amr-api.open-design.ai';
  await createLinkCatalog()(link, 'mock');
  await fetchOpenDesignJson(api + '/api/v1/me', 'mock');
  for (const headers of calls) {
    assert.equal(headers.get('X-AMR-Client-Source'), 'opentv');
    assert.match(headers.get('traceparent')!, /^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-00$/);
  }
  assert.notEqual(calls[0].get('traceparent'), calls[1].get('traceparent'));
  await downloadVideoContent(api + '/content', { Authorization: 'Bearer mock' });
  assert.equal(calls[2].get('X-AMR-Client-Source'), 'opentv');
  assert.equal(calls[3].has('authorization'), false);
  await generateCompatibleText({ baseUrl: link + '/v1', model: 'mock', messages: [] });
  for (const base of [link + '.invalid', link + ':8443', 'https://other.invalid', 'http://127.0.0.1:8080']) {
    await createLinkCatalog()(base, 'mock');
  }
  for (const headers of calls.slice(3)) {
    assert.equal(headers.has('x-amr-client-source'), false);
    assert.equal(headers.has('traceparent'), false);
  }
});

it('inherits only the consented W3C sampling flag and never inbound IDs', async () => {
  const { amrHeaders, withTraceSampling } = await import('../server/providers/amr-request.ts');
  const parent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const send = () => amrHeaders('https://amr-link.open-design.ai/v1').traceparent;
  let allowed = true;
  await withTraceSampling(parent, () => allowed, async () => {
    await Promise.resolve();
    const trace = send();
    assert.match(trace, /-01$/);
    assert.doesNotMatch(trace, /4bf92f35|00f067aa/);
    allowed = false;
    assert.match(send(), /-00$/);
  });
  assert.match(withTraceSampling('bad', () => true, send), /-00$/);
  assert.match(send(), /-00$/);
});
