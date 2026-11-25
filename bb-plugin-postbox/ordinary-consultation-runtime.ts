import { consultationSdkReads } from './consultation-sdk-reads';
import { realpath } from 'node:fs/promises';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type {
  OrdinaryConsultationRuntime,
  OrdinarySnapshot,
  OrdinaryTarget,
} from '../src/domain/ordinary-consultation';

/** Public SDK adapter for ordinary threads. It supplies no sandbox or tool filter. */
export function createOrdinaryConsultationRuntime(
  bb: BbPluginApi,
  hostId: string,
  epoch?: AbortSignal,
): OrdinaryConsultationRuntime {
  const reads = consultationSdkReads(bb);
  const bindSignal = (signal: AbortSignal) => epoch ? AbortSignal.any([signal, epoch]) : signal;
  const optionalWindow = (deadlineAtMs: number) =>
    Math.max(0, Math.min(250, deadlineAtMs - performance.now() - 100));
  const verifyTarget = async (target: OrdinaryTarget, signal: AbortSignal) => {
    signal = bindSignal(signal);
    signal.throwIfAborted();
    const environment = await reads.read(signal, (signal) =>
      bb.sdk.environments.get({ environmentId: target.environmentId, signal }),
    );
    if (
      environment.id !== target.environmentId ||
      target.engineHostId !== hostId ||
      environment.hostId !== hostId ||
      environment.projectId !== target.projectId ||
      !environment.path ||
      environment.status !== 'ready' ||
      environment.lifecycle.phase !== 'active'
    )
      throw new Error(
        'Consultation destination does not match the configured engine host/project/environment.',
      );
    if ((await realpath(environment.path)) !== target.canonicalRepoPath)
      throw new Error('Consultation environment does not match the prepared canonical repo.');
    signal.throwIfAborted();
  };
  return {
    hostId,
    verifyTarget,
    async catalog(
      target,
      signal,
      options: { includeDefaults?: boolean; deadlineAtMs?: number } = {},
    ) {
      signal = bindSignal(signal);
      const deadlineAtMs = options.deadlineAtMs ?? performance.now() + 5000;
      await verifyTarget(target, signal);
      const providers = await reads
        .read(signal, (signal) =>
          bb.sdk.providers.list({ environmentId: target.environmentId, signal }),
        )
        .catch(() => []);
      const defaults =
        options.includeDefaults === false
          ? null
          : await reads
              .read(signal, (signal) =>
                bb.sdk.projects.defaultExecutionOptions({ projectId: target.projectId, signal }),
              )
              .catch(() => null);
      const discovered = [];
      for (const provider of providers) {
        signal.throwIfAborted();
        const models =
          options.includeDefaults !== false &&
          defaults?.providerId === provider.id &&
          provider.available
            ? await reads
                .optional(
                  'models:' + target.environmentId + ':' + provider.id,
                  signal,
                  (signal) =>
                    bb.sdk.providers.models({
                      environmentId: target.environmentId,
                      providerId: provider.id,
                      signal,
                    }),
                  optionalWindow(deadlineAtMs),
                )
                .catch(() => null)
            : null;
        discovered.push({
          providerId: provider.id,
          availability: provider.available ? ('available' as const) : ('unavailable' as const),
          models: (models?.models ?? []).map((model) => ({
            model: model.model,
            reasoningLevels: model.supportedReasoningEfforts.map((e) => e.reasoningEffort),
          })),
        });
      }
      signal.throwIfAborted();
      return {
        defaults: defaults
          ? {
              provider: defaults.providerId,
              model: defaults.model,
              reasoningLevel: defaults.reasoningLevel,
            }
          : null,
        providers: discovered,
      };
    },
    async spawn({ target, intentId, seatKey, profile, prompt }) {
      epoch?.throwIfAborted();
      const thread = await bb.sdk.threads.spawn({
        projectId: target.projectId,
        environment: { type: 'reuse', environmentId: target.environmentId },
        providerId: profile.provider,
        model: profile.model,
        reasoningLevel: profile.reasoningLevel,
        title: `Postbox Advisor · ${profile.label ?? seatKey}`,
        parentNotifications: 'off',
        visibility: 'visible',
        pluginMetadata: { consultationIntentId: intentId, seatKey },
        input: [{ type: 'text', text: prompt, mentions: [] }],
      });
      return { threadId: thread.id };
    },
    async send({ threadId, prompt }) {
      epoch?.throwIfAborted();
      const result = await bb.sdk.threads.send({
        threadId,
        mode: 'queue-if-active',
        input: [{ type: 'text', text: prompt, mentions: [] }],
      });
      return result.delivery === 'queued'
        ? { kind: 'queued', queuedMessageId: result.queuedMessage.id }
        : { kind: 'sent' };
    },
    async get(
      threadId,
      signal,
      options: { includeSettings?: boolean; deadlineAtMs?: number } = {},
    ): Promise<OrdinarySnapshot> {
      signal = bindSignal(signal);
      signal.throwIfAborted();
      const deadlineAtMs = options.deadlineAtMs ?? performance.now() + 5000;
      const thread = await reads.read(signal, (signal) => bb.sdk.threads.get({ threadId, signal }));
      const settings =
        options.includeSettings === false
          ? null
          : await reads.optional(
              'settings:' + threadId,
              signal,
              (signal) => bb.sdk.threads.defaultExecutionOptions({ threadId, signal }),
              optionalWindow(deadlineAtMs),
            );
      const setting = (value: unknown): string | null =>
        typeof value === 'string' && value.trim() && [...value].length <= 200 ? value : null;
      const model = setting(settings?.model),
        reasoningLevel = setting(settings?.reasoningLevel);
      signal.throwIfAborted();
      const state = (value: string) => (value === 'idle' || value === 'error' ? value : 'other');
      return {
        threadId: thread.id,
        projectId: thread.projectId,
        environmentId: thread.environmentId ?? '',
        providerId: thread.providerId,
        updatedAt: String(thread.updatedAt),
        state: state(thread.status),
        runtimeState: state(thread.runtime.displayStatus),
        queuedCount: thread.queuedMessageCount,
        backgroundAgentCount: thread.activeBackgroundAgentCount,
        reportedSettings: model || reasoningLevel ? { model, reasoningLevel } : null,
      };
    },
    async output(threadId, signal) {
      signal = bindSignal(signal);
      signal.throwIfAborted();
      return (await reads.read(signal, (signal) => bb.sdk.threads.output({ threadId, signal })))
        .output;
    },
    async deleteQueued(threadId, queuedMessageId) {
      epoch?.throwIfAborted();
      await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId });
    },
    async stop(threadId) {
      epoch?.throwIfAborted();
      await bb.sdk.threads.stop({ threadId });
    },
  };
}
