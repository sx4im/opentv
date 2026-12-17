# Desktop runtime configuration

The packaged sidecar reads the OpenMotion v1 Ed25519 envelope from
`https://releases.open-design.ai/opentv/desktop/config/{channel}.json`.
The [OpenMotion reference](https://github.com/nexu-io/openmotion/tree/77490055247ea9da97e675603e7ab4223aaab595/packages/signed-config)
provides canonical JSON and the two-tier verification and cache design. OpenTV validates the signed envelope and consumes a small set of payload fields.
The [manual workflow](../.github/workflows/desktop-signed-config.yml) signs the reviewed payload and verifies it against the same pin used by the desktop build.

## Before enabling a channel

1. Have the release owner verify an offline Ed25519 root public key for each channel. Use independent roots and unique operational keys and key IDs. OpenMotion v1 certificates do not restrict what an operational key may sign.
2. Pin the reviewed base64 SPKI DER **public** keys in [runtime-config-roots.json](../desktop/config/runtime-config-roots.json) before building. Keep private keys out of this repository and the client. Changing roots requires another build. A null pin disables fetching and cache use for that channel. Invalid pins fail the build.
3. The existing `OPENTV_API_ENV=test` build uses `test.json` even after an account environment switch. A Prod build uses `stable.json`. Source servers, development shells and hosted mounts do not start a reader. The test config path is public and fixed. Test API mode still forbids the production skill mirror.
4. Use a time-bounded root-signed operational certificate and a strictly increasing positive safe integer `sequence` per channel, including renewals and reversions. No runtime setting can change the root or URL.

## Offline key ceremony

Use a trusted checkout with Node >= 22.19 and locked dependencies prepared in advance (`npm ci --ignore-scripts`). Run the [CLI](../scripts/sign-desktop-config.ts) from the repository root. Keep all key material in restricted directories **outside** the checkout. Outputs must be new files. The examples show one channel. Repeat with `stable`, fresh paths, a separate passphrase and entirely independent key pairs. Never reuse an OpenMotion key.

1. On the offline root machine, prepare a protected, single-line UTF-8 passphrase file at `$offline/root.pass` using a secure editor or password manager. Keep the passphrase and encrypted root backups separately under offline custody. Never place either in Actions, shell arguments, logs, artifacts or Git. The optional `--passphrase-file` works for generation and every private-key operation. It removes one trailing line ending. No prompt or environment fallback is used.

```bash
umask 077
config() { node --experimental-strip-types scripts/sign-desktop-config.ts "$@"; }
channel=test
offline="/secure/offline/$channel"
config keygen --passphrase-file "$offline/root.pass" --private-out "$offline/root.pem" \
  --public-out "$offline/root.pub.pem" --spki-out "$offline/root.spki"
```

2. Export only the public SPKI text for pin review. Compare it with the offline original via an independent channel before committing it. Never regenerate an established root during ordinary certificate renewal. Existing clients cannot follow a changed pin.
3. On a trusted provisioning machine, use the same shell function and channel. Create a fresh restricted directory for each rotation. Actions needs an unencrypted PKCS#8 operational PEM. Transfer only its **public** PEM or SPKI to the offline machine and verify its fingerprint there.

```bash
id="$channel-$(date -u +%Y%m%d)-01"
daily="/secure/provisioning/$id"
mkdir -m 700 "$daily"
config keygen --private-out "$daily/key.pem" --public-out "$daily/key.pub.pem" --spki-out "$daily/key.spki"
```

4. On the offline machine, set `id` to the same unique value. Issue the certificate for the imported public key. Return the signed JSON to the provisioning machine. The example grants 90 days. The default lifetime is 72 hours from `notBefore`, which defaults to five minutes ago. Use ISO timestamps for `--not-before` or `--not-after` if needed. An explicit end replaces `--ttl-hours`.

```bash
config issue-cert --root-key "$offline/root.pem" --passphrase-file "$offline/root.pass" \
  --key-id "$id" --daily-pub "$offline/$id.pub.pem" --ttl-hours 2160 --out "$offline/$id.cert.json"
```

5. Set these repository Actions secrets from the corresponding files using secure file input. Keep the daily private key out of command arguments and logs. Remove temporary provisioning copies according to the key custody policy.

| test | stable | File contents |
| --- | --- | --- |
| `OPENTV_RUNTIME_CONFIG_TEST_KEY_PEM` | `OPENTV_RUNTIME_CONFIG_STABLE_KEY_PEM` | Operational `key.pem`, including PEM line breaks |
| `OPENTV_RUNTIME_CONFIG_TEST_CERT_JSON` | `OPENTV_RUNTIME_CONFIG_STABLE_CERT_JSON` | Matching root-signed certificate JSON |
| `OPENTV_RUNTIME_CONFIG_TEST_REVOCATIONS_JSON` | `OPENTV_RUNTIME_CONFIG_STABLE_REVOCATIONS_JSON` | Root-signed cumulative list, optional until the first revocation |

Live writes use the existing `CLOUDFLARE_R2_RELEASES_AK` and `CLOUDFLARE_R2_RELEASES_SK` secrets and the `CLOUDFLARE_R2_RELEASES_BUCKET` (`open-design-releases`) and `CLOUDFLARE_R2_RELEASES_URL` (R2 S3 endpoint) variables. Only the publish step receives those credentials.

## Sign, verify and publish

For a local check, place the returned certificate at `$daily/cert.json`. This example uses a disposable output and a sample sequence. Add `--revocations` with the signed list if present. A locally encrypted daily key also needs `--passphrase-file`. Signing checks schema, channel, key binding and dates. **Always verify** to authenticate the certificate and list under the pinned root.

```bash
config sign --daily-key "$daily/key.pem" --cert "$daily/cert.json" --channel "$channel" \
  --payload "desktop/config/runtime-config/$channel.payload.json" --sequence 1 --out "$daily/check.json"
config verify --config "$daily/check.json" --channel "$channel" \
  --roots desktop/config/runtime-config-roots.json --min-sequence 1
```

`--min-sequence` is inclusive. Use the last accepted sequence plus one for a new delivery. Set `--expires-at` on `sign` for an earlier cutoff. The default is certificate expiry.

1. Review the [channel payloads](../desktop/config/runtime-config/) through a PR. Both start with the built-in defaults. The signer rejects unrecognized fields, including nested typos.
2. Dispatch **Desktop signed runtime config** on `main` with the intended channel and `publish=false` (default). The job requires a pin and operational secrets even for a dry run. It authenticates the live sequence at issuance, including expired releases, and adds one. Only HTTP 404 starts at 1. Inspect the verified JSON artifact and its certificate, channel, sequence, payload and revocations. A dry run produces a valid signature and reserves no sequence.
3. After publication approval, confirm the reviewed commit is still on the tip of `main`. Dispatch again with the same channel and `publish=true`. The workflow signs afresh. It checks the public response against R2 and conditionally writes `opentv/desktop/config/{channel}.json` with `Cache-Control: no-cache`. If the origin and public copy disagree, investigate propagation or concurrent changes before retrying. Never delete the live object to reset a sequence.
4. Fetch the public JSON, run `config verify` against the channel pin with the released sequence as the floor, and compare with the published artifact. Check a packaged client as described below.

## Renew or revoke an operational key

- **Renew before expiry.** Repeat steps 3–5 with a fresh key and unique ID. Replace both operational secrets, keep the cumulative revocations and publish a higher sequence even for unchanged payloads. Track the earlier of certificate and envelope expiry. Replacing a secret alone does not refresh clients.
- **Emergency revocation.** Stop using the compromised key. On the offline machine sign a cumulative list with the same channel root. Include every previously revoked ID and the newly compromised ID (up to 256 total). Use a fresh output name for each revision.

```bash
config sign-revocations --root-key "$offline/root.pem" --passphrase-file "$offline/root.pass" \
  --revoked "previous-id,compromised-id" --out "$offline/revocations-02.json"
```

Replace the channel revocation secret with this JSON, provision a fresh operational pair and certificate, then dry-run, approve, publish and verify the new sequence. Keep the list in all future envelopes for new clients. Clients learn revocations only when they receive them. Root compromise requires a new trusted desktop build and separate incident response.

## Wire contract

This example shows only the signed payload. All switches are optional and the values below are the built-in defaults.

```json
{
  "product": "opentv",
  "channel": "stable",
  "featureFlags": {
    "pricingPageEnabled": true,
    "communityContentReady": false,
    "hostedSkillsCatalogEnabled": true
  },
  "killSwitches": {
    "openSkydive": true,
    "localAgentsAutoDetect": true,
    "localH3Install": true,
    "autoUpdateDownload": true
  },
  "notices": []
}
```

- The offline root signs `{keyId, publicKeySpkiBase64, notBefore, notAfter}` and optionally `{issuedAt, revokedKeyIds}`. Each gains a base64 `rootSignature`. Include these as `certificate` and optional `revocations`. A verified revocation is sticky even if the operational signature fails.
- The operational key signs `{formatVersion: 1, sequence, issuedAt, expiresAt?, payload}`. Add the base64 `signature` and the certificate and optional revocation list to this object. Use canonical UTF-8 JSON, sorted keys, and ISO timestamps with time zones. The envelope must be issued during the certificate window. The reader rejects unknown envelope, certificate and revocation fields, incorrect products or channels, and invalid values for known fields.
- The signature covers the entire payload, including future fields. The cache retains that signed body for verification on restart. Only known fields reach the runtime configuration. Older clients ignore additional payload, feature flag and notice properties, including origins, commands and URLs. Validate the complete intended schema before signing to catch typos.
- Clients reject future `issuedAt` timestamps for both envelopes and revocations. Allow for slow clocks by dating issuance up to five minutes before publication, keeping envelope issuance within the certificate window. This does not extend either expiry.
- Pricing off hides the page, wallet, upgrade and checkout links and blocks sidecar wallet requests. Existing Prism content and source policies remain in place. Community readiness controls Academy and Challenge. Disabling hosted skills takes precedence over hosted preferences and caches.
- Up to three plain-text notices replace the promotion even if it was dismissed. Each requires `en` with optional `zh`, 1–240 characters per language. No markup or link actions are interpreted. Other locales use English. Optional `minAppVersion` and `recommendedMinVersion` accept numeric `major.minor.patch` values.

## Emergency controls (0.1.4 and later)

Only an explicit boolean `false` disables a module. An omitted key or `true` permits the ordinary local behavior, including user opt-outs and platform restrictions. Each payload replaces the previous policy. No settings or host files need migration from 0.1.2 or 0.1.3. Older builds ignore these new controls.

| Key under `killSwitches` | Effect of `false` |
| --- | --- |
| `openSkydive` | Reject new voice, control and model requests, stop managed local voice processes and deny new native capture permissions. The renderer hides the companion and settings and releases existing media tracks when it reads the change. Stop and cancel remain available. |
| `localAgentsAutoDetect` | Skip startup MCP auto-connect and host sync, full Agent discovery, inspection endpoints and custom Agent registration. Preserve host configuration, explicit MCP setup, existing external connections and explicitly selected Agent turns. Startup integration work waits for the initial refresh without blocking the sidecar listener. |
| `localH3Install` | Block new sidecar H3 setup and connection, including setup via MCP and the embedded agent. During the first refresh HTTP requests wait and synchronous MCP or embedded setup requests can be retried after it completes. Cancel cancellable setup. Status, logs, stop, cancel and existing provider data remain available. Independent external processes stay under their owner's control. |
| `autoUpdateDownload` | Keep background checks metadata-only and cancel active automatic transfers. Users can still check explicitly, retry in the required dialog or use the channel's manual installer. Already staged valid packages keep their ordinary install checks. |

The packaged sidecar sends verified changes and expiry to Electron through its child IPC channel. A running version below `minAppVersion` uses the existing mandatory update prompt, including when the feed fails, trails the minimum or excludes the client during rollout. Busy jobs and unsaved work keep their existing safeguards. A package below the signed minimum cannot satisfy the prompt. On macOS, a ZIP already handed to Squirrel after final revalidation cannot be withdrawn. A newer floor received during that handoff remains mandatory on next launch. The feed's existing `minVersion` requirement remains independent. A new unmet `recommendedMinVersion` prompts an ordinary check and never creates a mandatory requirement. A prerelease ranks below the matching final release. Development builds and builds without an update channel retain their disabled updater.

### Incident procedure

1. Identify the affected channel and verify the current public envelope and sequence. Preserve all unrelated controls, notices and cumulative revocations. Record the prior payload for recovery.
2. Set only the affected key to `false` in the reviewed channel payload. For a mandatory fix, first confirm a compatible, verified installer is available for each supported platform at the channel's manual URL. Set `minAppVersion` to that fixed version. Use `recommendedMinVersion` alone for an advisory check.
3. Follow **Sign, verify and publish** above, including the reviewed PR, dry run, approval and publish dispatch. Obtain the required production approvals before any live change. Check the public signature, channel, higher sequence and expiry. The polling interval starts to matter only after publication.
4. On an affected packaged build, read `GET /api/runtime-config` at the local origin in the runtime manifest. Confirm the exact switch or floor and verify the affected action is blocked or the required prompt appears. Recheck a minimized client and restart offline before expiry. Clients that are offline cannot learn a new policy.
5. When the incident is resolved, restore the affected values or remove the floor in a reviewed **higher sequence** through the same process. Verify recovery, including a restart for startup-only host integration. Renew before expiry if containment is still needed. Never clear client caches to force a rollback.

## Recovery and checks

Startup re-verifies `<OpenTV home>/signed-config/{channel}.json` locally and serves the snapshot or defaults immediately. After listening, the sidecar refreshes in the background and every two minutes, with a one-minute throttle on focus and visibility changes. Requests use a five-second timeout, no redirects, a 64 KiB response limit and cache revalidation. The renderer receives the current snapshot at bootstrap and reads `GET /api/runtime-config` locally every 30 seconds, including while hidden (subject to OS timer throttling). Only `?wake=1` requests a throttled refresh.

Before the first publication, HTTP 404 is a silent refresh failure. A fresh install starts with the built-in defaults without waiting for the network or retrying immediately. The regular background schedule and wake throttle still apply.

Network or verification failures retain the last verified snapshot until the earlier of certificate or envelope expiry. Expiry or key revocation restores defaults. The per-channel sequence and revoked IDs survive atomic cache replacement. Replacing or deleting all local state can reset these protections. Restore a known policy using a higher signed sequence.

Run `npm run build` and `node --experimental-strip-types --test tests/runtime-config.test.ts tests/sign-desktop-config.test.ts` with `CHROME_PATH` set for the browser case. Tests use ephemeral keys and simulated responses. On an approved signed test package, check the channel and snapshot using the origin in `~/.opentv/runtime.json`. With an approved test fixture, verify the banner, direct `/pricing` navigation, and `GET /api/skills` source. Restart offline before expiry, then wake after one minute with a newer fixture and verify changes without a restart. Leave checkout untouched.
