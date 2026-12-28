/** Maximum cached title length, retained in full by issue previews. */
export const MAX_ISSUE_TITLE_LENGTH = 1024;
/** Maximum stored excerpt length in UTF-16 code units; truncation preserves surrogate pairs. */
export const MAX_ISSUE_BODY_EXCERPT_LENGTH = 4096;
/** Hard upper bound on one refresh batch. */
export const MAX_ISSUE_METADATA_DUE_LIMIT = 1000;

/** Display metadata, independent of coordination state and refresh scheduling. */
export interface IssueMetadata {
  issueNumber: number;
  title: string;
  state: 'open' | 'closed';
  htmlUrl: string;
  labels: string[];
  bodyExcerpt: string;
  fetchedAt: string;
}

/** Issue numbers are only unique within the complete repository and authority scope. */
export interface IssueMetadataKey {
  tenantId: string;
  integrationId: string;
  installationId: string;
  repositoryId: string;
  issueNumber: number;
}

/** Storage-only identity and scheduling fields are kept separate from the display contract. */
export interface IssueMetadataRecord extends IssueMetadataKey, IssueMetadata {
  issueId: string;
  /** Inclusive refresh deadline; timestamps are persisted as canonical ISO-8601 UTC strings. */
  nextRefreshAt: string;
}
