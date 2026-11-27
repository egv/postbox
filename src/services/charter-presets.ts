import type { CharterLayer, CharterSection } from './charter';

export const FACTORY_CHARTER: CharterLayer = {
  tier: 'factory',
  source: 'factory',
  sections: [
    {
      key: 'conventions',
      title: 'Engineering conventions',
      order: 10,
      body: 'Follow the repository constitution and established patterns. Reuse existing code and keep changes scoped to the task.',
    },
    {
      key: 'strict-tdd',
      title: 'Strict TDD',
      order: 20,
      body: 'Write a test that fails for the intended reason, make it pass with the smallest correct change, then refactor with the test green.',
    },
    {
      key: 'verification-commands',
      title: 'Verification commands',
      order: 30,
      body: 'Run the repository’s documented build, test, and lint checks. Include the results when reporting the outcome.',
    },
  ],
};

const STACK_CHARTERS: ReadonlyMap<string, readonly CharterSection[]> = new Map([
  [
    'typescript',
    [
      {
        key: 'conventions',
        mode: 'append',
        body: 'Use strict TypeScript and narrow unknown values at input boundaries.',
      },
      {
        key: 'verification-commands',
        mode: 'append',
        body: 'Run the package’s typecheck, test, and lint scripts with its configured package manager.',
      },
    ],
  ],
  [
    'go',
    [
      {
        key: 'conventions',
        mode: 'append',
        body: 'Format Go code with `gofmt` and validate and propagate errors explicitly.',
      },
      {
        key: 'verification-commands',
        mode: 'append',
        body: 'Run `go test ./...` and `go vet ./...` from the module root.',
      },
    ],
  ],
  [
    'python',
    [
      {
        key: 'conventions',
        mode: 'append',
        body: 'Use the project’s Python environment, formatter, and type checker.',
      },
      {
        key: 'verification-commands',
        mode: 'append',
        body: 'Run the repository’s Python test suite, such as `python -m pytest` when it uses pytest.',
      },
    ],
  ],
  [
    'rust',
    [
      {
        key: 'conventions',
        mode: 'append',
        body: 'Propagate recoverable Rust errors with `Result`.',
      },
      {
        key: 'verification-commands',
        mode: 'append',
        body: 'Run `cargo fmt --check`, `cargo test`, and `cargo clippy` with the repository’s required features.',
      },
    ],
  ],
  [
    'react',
    [
      {
        key: 'conventions',
        mode: 'append',
        body: 'Follow the React Rules of Hooks. Use semantic controls and verify keyboard interactions when changing UI behavior.',
      },
    ],
  ],
]);

export function getStackCharter(name: string): CharterLayer | undefined {
  const sections = STACK_CHARTERS.get(name);
  if (sections) return { tier: 'stack', source: name, sections };
}
