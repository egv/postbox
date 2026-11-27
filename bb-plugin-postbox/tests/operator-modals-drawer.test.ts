import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { listProjectSpecsFromRepo } from '../lib/project-specs';

// Render portal content in place so the forms can be inspected without a browser host.
vi.mock('../components/ui/dialog', () => {
  const children = ({ children: value }: { children?: ReactNode }) => value;
  return {
    Dialog: children,
    DialogClose: children,
    DialogContent: children,
    DialogDescription: children,
    DialogFooter: children,
    DialogHeader: children,
    DialogTitle: children,
    DialogTrigger: children,
  };
});

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'postbox-project-specs-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('reports git cleanliness and returns sorted specs with actionable readiness checks', async () => {
  const repo = fixture();
  execFileSync('git', ['init', '-q', repo]);
  expect(await listProjectSpecsFromRepo(repo)).toEqual({ checkoutClean: true, specs: [] });
  const first = join(repo, 'specs', '012-first');
  const later = join(repo, 'specs', '042-later');
  mkdirSync(later, { recursive: true });
  mkdirSync(first, { recursive: true });
  writeFileSync(
    join(first, 'spec.md'),
    '# First\n\n## Functional Requirements\n\n**Acceptance Scenarios**:\n\nSuccess Criteria\n----------------\n',
  );
  writeFileSync(join(first, 'plan.md'), '# Plan');
  writeFileSync(
    join(later, 'spec.md'),
    '# Later\n\n```markdown\n## Functional Requirements\n```\n\n~~~\n## Acceptance Scenarios\n~~~\n\n## Success Criteria *(mandatory)*\n',
  );
  expect(await listProjectSpecsFromRepo(repo)).toEqual({
    checkoutClean: false,
    specs: [
      {
        key: '012-first',
        title: 'First',
        relativeSpecPath: 'specs/012-first/spec.md',
        hasPlan: true,
        hasTasks: false,
        missingRecommendedHeadings: [],
      },
      {
        key: '042-later',
        title: 'Later',
        relativeSpecPath: 'specs/042-later/spec.md',
        hasPlan: false,
        hasTasks: false,
        missingRecommendedHeadings: ['Functional Requirements', 'Acceptance Scenarios'],
      },
    ],
  });
});

it('excludes symlinked directories, linked files and specs larger than 64 KiB', async () => {
  const repo = fixture();
  const external = fixture();
  writeFileSync(join(external, 'spec.md'), '# External data');
  symlinkSync(external, join(repo, 'specs'), 'dir');
  expect(await listProjectSpecsFromRepo(repo)).toEqual({ checkoutClean: null, specs: [] });
  rmSync(join(repo, 'specs'));
  mkdirSync(join(repo, 'specs', '001-linked-file'), { recursive: true });
  mkdirSync(join(repo, 'specs', '002-large'), { recursive: true });
  mkdirSync(join(repo, 'specs', '003-limit'), { recursive: true });
  symlinkSync(external, join(repo, 'specs', '004-linked-dir'), 'dir');
  symlinkSync(join(external, 'spec.md'), join(repo, 'specs', '001-linked-file', 'spec.md'));
  writeFileSync(join(repo, 'specs', '002-large', 'spec.md'), 'x'.repeat(64 * 1024 + 1));
  const title = '# At the limit\n';
  writeFileSync(
    join(repo, 'specs', '003-limit', 'spec.md'),
    title + 'x'.repeat(64 * 1024 - title.length),
  );
  symlinkSync(join(external, 'spec.md'), join(repo, 'specs', '003-limit', 'tasks.md'));
  expect((await listProjectSpecsFromRepo(repo)).specs).toMatchObject([
    { title: 'At the limit', hasTasks: false },
  ]);
});

it('replays an uncertain scoped approval with the exact target and refreshes on conflict', async () => {
  // @ts-expect-error The plugin TypeScript project enables JSX.
  const { submitScopedApproval } = await import('../scoped-approval-modal');
  const target = {
    kind: 'reopen_review' as const,
    runId: 'run',
    taskId: 'run:work',
    parkedAttempt: 3,
    expectedRevision: 12,
  };
  const refresh = vi.fn();
  const approve = vi
    .fn()
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValue({
      ok: false,
      error: { code: 'engineError', message: 'stale', status: 409 },
    });
  await expect(
    submitScopedApproval(target, '  limit changes to review findings  ', approve, refresh),
  ).rejects.toThrow('lost response');
  await submitScopedApproval(target, 'limit changes to review findings', approve, refresh);
  expect(approve).toHaveBeenCalledTimes(2);
  expect(approve.mock.calls[0]).toEqual(approve.mock.calls[1]);
  expect(approve.mock.calls[0]?.[0]).toEqual({
    runId: 'run',
    taskId: 'run:work',
    expectedRevision: 12,
    parkedAttempt: 3,
    approvedScope: 'limit changes to review findings',
    key: expect.any(String),
  });
  expect(refresh).toHaveBeenCalledOnce();
  const refusal = {
    kind: 'resolve_decision' as const,
    runId: 'run',
    taskId: 'run:other',
    failureEventId: 'failure-7',
    expectedRevision: 13,
  };
  await expect(submitScopedApproval(refusal, '   ', approve, refresh)).rejects.toThrow(
    'approval scope',
  );
  const accept = vi.fn().mockResolvedValue({ ok: true, data: {} });
  await submitScopedApproval(refusal, 'Proceed with the existing design', accept, refresh);
  expect(accept.mock.calls[0]?.[0]).toEqual({
    runId: 'run',
    taskId: 'run:other',
    expectedRevision: 13,
    failureEventId: 'failure-7',
    approvedScope: 'Proceed with the existing design',
    key: expect.any(String),
  });
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('builds a project-scoped launch from a selected spec or manual brief', async () => {
  // @ts-expect-error The plugin TypeScript project enables JSX.
  const { crewLaunchInput, specLaunchBrief } = await import('../new-crew-drawer');
  const project = { repoPath: '/work/team/repo', bbProject: 'proj_team' };
  const brief = specLaunchBrief({
    key: '042-ergonomics',
    relativeSpecPath: 'specs/042-ergonomics/spec.md',
  });
  expect(brief).toContain('specs/042-ergonomics/spec.md');
  expect(crewLaunchInput(project, brief, 'worktree', '')).toEqual({
    ...project,
    brief,
    isolation: 'worktree',
  });
  expect(crewLaunchInput(project, '  Implement the fix  ', 'shared', '10')).toEqual({
    ...project,
    brief: 'Implement the fix',
    isolation: 'shared',
    workerConcurrency: 10,
  });
  expect(crewLaunchInput(project, 'Implement the fix', 'shared', '10', true)).toBeNull();
  expect(crewLaunchInput(project, 'Brief', 'shared', '11')).toBeNull();
  expect(crewLaunchInput(project, 'Brief', 'shared', '1.5')).toBeNull();
  expect(crewLaunchInput(null, 'Brief', 'shared', '1')).toBeNull();
  expect(crewLaunchInput(project, '   ', 'shared', '1')).toBeNull();
});

it('renders the exact approval evidence and labeled, initially disabled submit controls', async () => {
  // @ts-expect-error The plugin TypeScript project enables JSX.
  const { ScopedApprovalModal } = await import('../scoped-approval-modal');
  // @ts-expect-error The plugin TypeScript project enables JSX.
  const { NewCrewDrawer } = await import('../new-crew-drawer');
  const approve = vi.fn();
  const refresh = vi.fn();
  const target = { runId: 'run-a', taskId: 'run-a:api', expectedRevision: 18 };
  const review = renderToStaticMarkup(
    createElement(ScopedApprovalModal, {
      target: {
        ...target,
        kind: 'reopen_review',
        parkedAttempt: 3,
        verdict: 'NEEDS_WORK',
        findings: { p1: 1, p2: 0, p3: 2 },
      },
      approve,
      refresh,
    }),
  );
  expect(review).toContain('Parked attempt');
  expect(review).toContain('NEEDS_WORK');
  expect(review).toContain('P1 1 · P2 0 · P3 2');
  expect(review).toMatch(/<label[^>]+for="[^"]+"[^>]*>Approved scope<\/label>/);
  expect(review).toMatch(/<button type="submit" disabled=""[^>]*>Reopen review<\/button>/);
  const refusal = renderToStaticMarkup(
    createElement(ScopedApprovalModal, {
      target: {
        ...target,
        kind: 'resolve_decision',
        failureEventId: 'failure-exact',
        summary: 'Scope needs authorization',
      },
      approve,
      refresh,
    }),
  );
  expect(refusal).toContain('failure-exact');
  expect(refusal).toContain('Scope needs authorization');
  expect(refusal).toMatch(/<button type="submit" disabled=""[^>]*>Resolve decision<\/button>/);
  const launch = renderToStaticMarkup(
    createElement(NewCrewDrawer, {
      project: { repoPath: '/workspace/team', bbProject: 'team', name: 'Team project' },
      loadSpecs: vi.fn(),
      start: vi.fn(),
      onLaunched: vi.fn(),
    }),
  );
  expect(launch).toContain('Team project');
  expect(launch).toContain('<option value="worktree" selected="">Worktree</option>');
  expect(launch).toMatch(/<button type="submit" disabled=""[^>]*>Launch Crew<\/button>/);
});
