import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from './components/ui/dialog';
import type { ProjectSpec, ProjectSpecsResult } from './lib/project-specs';
import { formatHomePathForDisplay } from './lib/utils';
import type { EngineResult } from './server';

interface ProjectScope {
  repoPath: string;
  bbProject: string;
}

type Isolation = 'worktree' | 'shared';

export interface StartCrewFromUiInput extends ProjectScope {
  brief: string;
  isolation: Isolation;
  workerConcurrency?: number;
}

export interface ProjectSpecsPreview extends ProjectSpecsResult {
  territoryOverlaps?: Array<{ runId: string; title?: string; paths: string[] }>;
}

interface NewCrewDrawerProps {
  project: (ProjectScope & { name?: string }) | null;
  loadSpecs: (project: ProjectScope) => Promise<EngineResult<ProjectSpecsPreview>>;
  start: (input: StartCrewFromUiInput) => Promise<EngineResult<{ id: string }>>;
  onLaunched: (runId: string) => void;
}

export function specLaunchBrief(spec: Pick<ProjectSpec, 'key' | 'relativeSpecPath'>): string {
  return `Implement ${spec.key}. Read ${spec.relativeSpecPath} before planning.`;
}

export function crewLaunchInput(
  project: ProjectScope | null,
  brief: string,
  isolation: Isolation,
  workers: string,
  previewLoading = false,
): StartCrewFromUiInput | null {
  const trimmedBrief = brief.trim();
  const slots = workers.trim();
  const workerConcurrency = Number(slots);
  if (previewLoading || !project?.repoPath.trim() || !project.bbProject.trim() || !trimmedBrief)
    return null;
  if (slots && (!/^\d+$/.test(slots) || workerConcurrency < 1 || workerConcurrency > 10))
    return null;
  return {
    repoPath: project.repoPath,
    bbProject: project.bbProject,
    brief: trimmedBrief,
    isolation,
    ...(slots ? { workerConcurrency } : {}),
  };
}

export function NewCrewDrawer(props: NewCrewDrawerProps) {
  return (
    <ProjectLaunchDrawer
      key={JSON.stringify([props.project?.bbProject, props.project?.repoPath])}
      {...props}
    />
  );
}

type PreviewState =
  | { state: 'loading' }
  | { state: 'ready'; data: ProjectSpecsPreview }
  | { state: 'error'; message: string };

function ProjectLaunchDrawer({ project, loadSpecs, start, onLaunched }: NewCrewDrawerProps) {
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState('');
  const [isolation, setIsolation] = useState<Isolation>('worktree');
  const [workers, setWorkers] = useState('');
  const [specKey, setSpecKey] = useState('');
  const [preview, setPreview] = useState<PreviewState>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const mounted = useRef(true);
  const previewAttempt = useRef(0);
  const launching = useRef(false);
  const specId = useId();
  const briefId = useId();
  const isolationId = useId();
  const workersId = useId();
  const specs = preview.state === 'ready' ? preview.data.specs : [];
  const selectedSpec = specs.find((spec) => spec.key === specKey);
  const input = crewLaunchInput(project, brief, isolation, workers, preview.state === 'loading');

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function loadPreview() {
    if (!project) return;
    const attempt = ++previewAttempt.current;
    setPreview({ state: 'loading' });
    try {
      const result = await loadSpecs({ repoPath: project.repoPath, bbProject: project.bbProject });
      if (!mounted.current || attempt !== previewAttempt.current) return;
      setPreview(
        result.ok
          ? { state: 'ready', data: result.data }
          : { state: 'error', message: result.error.message },
      );
    } catch {
      if (mounted.current && attempt === previewAttempt.current)
        setPreview({ state: 'error', message: 'Could not load the project readiness checks.' });
    }
  }

  function onOpenChange(show: boolean) {
    if (launching.current) return;
    setOpen(show);
    if (show) void loadPreview();
    else ++previewAttempt.current;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input || launching.current) return;
    launching.current = true;
    setBusy(true);
    setLaunchError(null);
    try {
      const result = await start(input);
      if (!mounted.current) return;
      if (result.ok) {
        setOpen(false);
        setBrief('');
        setIsolation('worktree');
        setWorkers('');
        setSpecKey('');
        onLaunched(result.data.id);
      } else {
        setLaunchError(result.error.message);
      }
    } catch {
      if (mounted.current)
        setLaunchError('Launch could not be confirmed. Check the run list before trying again.');
    } finally {
      launching.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <button
          type="button"
          disabled={!project}
          className="rounded border border-border px-2 py-1 text-sm disabled:opacity-50"
        >
          New Crew
        </button>
      </DialogTrigger>
      <DialogContent
        hideCloseButton={busy}
        className="left-auto right-0 top-0 h-dvh max-w-md translate-x-0 translate-y-0 content-start overflow-y-auto rounded-none sm:rounded-none"
      >
        <DialogHeader>
          <DialogTitle>New Crew</DialogTitle>
          <DialogDescription>
            {project?.name ||
              (project
                ? formatHomePathForDisplay(project.repoPath)
                : 'Open a BB project to launch a crew.')}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <fieldset disabled={busy} className="space-y-4">
            {specs.length ? (
              <label className="block space-y-1 text-sm" htmlFor={specId}>
                <span className="font-medium">Project spec</span>
                <select
                  id={specId}
                  value={selectedSpec?.key ?? ''}
                  className="block w-full rounded border border-input bg-background p-2"
                  onChange={(event) => {
                    const spec = specs.find((entry) => entry.key === event.target.value);
                    setSpecKey(spec?.key ?? '');
                    if (spec) setBrief(specLaunchBrief(spec));
                  }}
                >
                  <option value="">Write a brief</option>
                  {specs.map((spec) => (
                    <option key={spec.key} value={spec.key}>
                      {spec.title}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="block space-y-1 text-sm" htmlFor={briefId}>
              <span className="font-medium">Brief</span>
              <textarea
                id={briefId}
                value={brief}
                onChange={(event) => setBrief(event.target.value)}
                required
                rows={6}
                className="block w-full rounded border border-input bg-background p-2"
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1 text-sm" htmlFor={isolationId}>
                <span className="font-medium">Isolation</span>
                <select
                  id={isolationId}
                  value={isolation}
                  onChange={(event) =>
                    setIsolation(event.target.value === 'shared' ? 'shared' : 'worktree')
                  }
                  className="block w-full rounded border border-input bg-background p-2"
                >
                  <option value="worktree">Worktree</option>
                  <option value="shared">Shared checkout</option>
                </select>
              </label>
              <label className="block space-y-1 text-sm" htmlFor={workersId}>
                <span className="font-medium">Worker limit</span>
                <input
                  id={workersId}
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  value={workers}
                  placeholder="Project default"
                  onChange={(event) => setWorkers(event.target.value)}
                  className="block w-full rounded border border-input bg-background p-2"
                />
              </label>
            </div>
          </fieldset>
          {preview.state === 'loading' ? (
            <p role="status" className="text-sm text-muted-foreground">
              Checking project readiness…
            </p>
          ) : null}
          {preview.state === 'error' ? (
            <p role="status" className="text-sm text-muted-foreground">
              {preview.message}
            </p>
          ) : null}
          {preview.state === 'ready' ? (
            <LaunchReadiness preview={preview.data} spec={selectedSpec} isolation={isolation} />
          ) : null}
          {launchError ? (
            <p role="alert" className="text-sm text-destructive">
              {launchError}
            </p>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <button
                type="button"
                disabled={busy}
                className="rounded border border-border px-3 py-2 text-sm"
              >
                Cancel
              </button>
            </DialogClose>
            <button
              type="submit"
              disabled={busy || !input}
              className="rounded bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {busy ? 'Launching…' : 'Launch Crew'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LaunchReadiness({
  preview,
  spec,
  isolation,
}: {
  preview: ProjectSpecsPreview;
  spec?: ProjectSpec;
  isolation: Isolation;
}) {
  const checkout =
    preview.checkoutClean === null
      ? 'Could not check for uncommitted changes.'
      : preview.checkoutClean
        ? 'Working tree is clean.'
        : isolation === 'shared'
          ? 'Shared checkout has uncommitted changes.'
          : 'Working tree has uncommitted changes.';
  return (
    <section
      aria-label="Launch readiness"
      className="space-y-2 rounded border border-border p-3 text-sm"
    >
      <p>{checkout}</p>
      {spec ? (
        <>
          <p>
            {spec.missingRecommendedHeadings.length
              ? `Missing recommended headings: ${spec.missingRecommendedHeadings.join(', ')}.`
              : 'Recommended spec headings are present.'}
          </p>
          <p className="text-muted-foreground">
            {spec.hasPlan ? 'Plan available' : 'No plan file'} ·{' '}
            {spec.hasTasks ? 'Tasks available' : 'No tasks file'}
          </p>
        </>
      ) : null}
      {preview.territoryOverlaps?.length ? (
        <>
          <p className="font-medium">Overlaps with active crews</p>
          <ul className="list-disc space-y-1 pl-5">
            {preview.territoryOverlaps.map((overlap) => (
              <li key={overlap.runId} className="break-words">
                {overlap.title || overlap.runId}
                {overlap.paths.length ? ` · ${overlap.paths.join(', ')}` : ''}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
