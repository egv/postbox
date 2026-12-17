import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { EmbeddedEngine } from '../vendor/engine.mjs';

// Release artifact input. Independently paired with the engine ID and the
// artifact hash; never read from a replaceable runtime manifest.
const SERVER_BUILD_ID = 'postbox-server-0.2.0-r15-supervision-149d890589';
export const identityInput = z.strictObject({ nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/) });
const buildId = z.string().regex(/^[A-Za-z0-9._-]{1,96}$/);
const snapshotSchema = z.strictObject({
  serverBuildId: buildId,
  engineBuildId: buildId,
  pluginVersion: z.literal('0.2.0'),
  readiness: z.literal('ready'),
  serviceEpoch: z.string().regex(/^[a-f0-9]{32}$/),
  nodeVersion: z.string().regex(/^[A-Za-z0-9.+-]{1,32}$/),
  nodeAbi: z.string().regex(/^\d{1,8}$/),
  platform: z.string().regex(/^[a-z0-9_]{1,24}$/),
  arch: z.string().regex(/^[a-z0-9_]{1,24}$/),
  dataPath: z.string().refine(p => isAbsolute(p) && Buffer.byteLength(p, 'utf8') <= 1024 && !/\p{Cc}/u.test(p)),
  dataPathFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export type IdentitySnapshot = z.infer<typeof snapshotSchema>;
export const identityOutput = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), data: snapshotSchema.extend(identityInput.shape) }),
  z.strictObject({ ok: z.literal(false), error: z.strictObject({
    code: z.literal('ENGINE_NOT_READY'), message: z.literal('Postbox embedded engine is not ready'),
  }) }),
]);
export function captureIdentity(engine: EmbeddedEngine, epoch: string): IdentitySnapshot | undefined {
  if (!engine.identity) return undefined;
  const { engineBuildId, dataPath } = engine.identity;
  if (engineBuildId === SERVER_BUILD_ID) return undefined;
  const candidate = snapshotSchema.safeParse({
    serverBuildId: SERVER_BUILD_ID, engineBuildId, pluginVersion: '0.2.0', readiness: 'ready', serviceEpoch: epoch,
    nodeVersion: process.version, nodeAbi: process.versions.modules, platform: process.platform, arch: process.arch,
    dataPath, dataPathFingerprint: createHash('sha256').update(dataPath).digest('hex'),
  });
  return candidate.success ? Object.freeze(candidate.data) : undefined;
}
export function identityResult(snapshot: IdentitySnapshot | undefined, nonce: string): z.infer<typeof identityOutput> {
  if (snapshot) {
    const result = identityOutput.safeParse({ ok: true, data: { ...snapshot, nonce } });
    if (result.success && Buffer.byteLength(JSON.stringify(result.data)) <= 8192) return result.data;
  }
  return { ok: false, error: { code: 'ENGINE_NOT_READY', message: 'Postbox embedded engine is not ready' } };
}
