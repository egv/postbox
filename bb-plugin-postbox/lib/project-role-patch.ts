import type { RoleDef, RolePatch, RoleKind } from '../server';
/** The editable fields of one role row in the project (file) editor. */
export interface RoleFields {
  label: string;
  description: string;
  prompt: string;
  model: string;
  tags: string[];
  provider: string;
  reasoningLevel: string;
  host: string;
}

/** One role in the project editor: its effective values, the global baseline (if
 *  any), and the current edits. A row with no `global` is a file-only custom role. */
export interface RoleRow {
  key: string;
  kind: RoleKind;
  global: RoleDef | undefined;
  fields: RoleFields;
}

export function fieldsOf(role: RoleDef): RoleFields {
  return {
    label: role.label,
    description: role.description,
    prompt: role.prompt,
    model: role.model ?? '',
    tags: role.tags,
    provider: role.provider ?? '',
    reasoningLevel: role.reasoningLevel ?? '',
    host: role.host ?? '',
  };
}

function sameTags(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

/**
 * The minimal `.postbox/crew.yaml` patch for a row: only the fields that differ
 * from the global baseline, retaining unedited explicit execution pins. A file-only custom role (no global) keeps all its set
 * fields plus its `kind`; a built-in/global role never carries `kind` (the engine
 * forbids changing it). Returns null when a built-in/global role has no edits.
 */
export function rowToPatch(row: RoleRow, original?: RolePatch): RolePatch | null {
  const f = row.fields;
  const g = row.global;
  const pins: RolePatch = {};
  const model = f.model.trim() || null;
  const retainModel = original && Object.hasOwn(original, 'model') && model === (original.model ?? null);
  for (const field of ['provider', 'reasoningLevel', 'host'] as const) {
    const value = f[field].trim();
    const retainExplicit =
      original && Object.hasOwn(original, field) && value === (original[field] ?? '');
    if (retainExplicit || value !== (g?.[field] ?? '')) pins[field] = value;
  }

  if (!g) {
    // File-only custom role: persist kind + every non-empty field.
    const patch: RolePatch = { kind: row.kind, ...pins };
    if (f.label.trim() !== '' && f.label.trim() !== row.key) patch.label = f.label.trim();
    if (f.description !== '') patch.description = f.description;
    if (f.prompt !== '') patch.prompt = f.prompt;
    if (model !== null || retainModel) patch.model = model;
    if (f.tags.length > 0) patch.tags = f.tags;
    return patch;
  }
  const patch: RolePatch = { ...pins };
  if (f.label.trim() !== g.label) patch.label = f.label.trim();
  if (f.description !== g.description) patch.description = f.description;
  if (f.prompt !== g.prompt) patch.prompt = f.prompt;
  if (retainModel || model !== (g.model ?? null)) patch.model = model;
  if (!sameTags(f.tags, g.tags)) patch.tags = f.tags;
  return Object.keys(patch).length > 0 ? patch : null;
}
