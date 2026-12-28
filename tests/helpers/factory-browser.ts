import { runInNewContext } from 'node:vm';
import { vi } from 'vitest';
import {
  FACTORY_PORTAL_CONTROLLER_SCRIPT,
  FACTORY_PORTAL_IDENTITY_HTML,
  FACTORY_PORTAL_NAVIGATION_HTML,
  FACTORY_PORTAL_VIEWS_HTML,
  type FactoryPortalController,
} from '../../src/http/routes/factory-portal-views';

export interface FactoryFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  cache?: string;
  credentials?: string;
}

export interface FactoryResponse {
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
}

export const operatorIdentity = {
  githubUserId: '123',
  githubLogin: 'operator',
  role: 'operator',
  csrfToken: 'portal-csrf',
  authorizedScopeIds: ['seed'],
  scopes: [{ scopeId: 'seed', owner: 'owner', repository: 'existing', permission: 'admin' }],
  verifiedAt: '2026-12-25T10:00:00Z',
  expiresAt: '2026-12-26T10:00:00Z',
};

type Event = { preventDefault(): void; target: FactoryElement; currentTarget: FactoryElement };

/** No dynamic HTML sink: controller data must be rendered as text. */
export class FactoryElement {
  hidden = false;
  disabled = false;
  checked = false;
  readOnly = false;
  className = '';
  value = '';
  href = '';
  children: FactoryElement[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: Event) => unknown>>();
  focus = vi.fn();
  select = vi.fn();
  private text = '';

  constructor(readonly tag: string) {}

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }

  set innerHTML(_value: string) {
    throw new Error('Factory data must use safe DOM rendering');
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  appendChild(child: FactoryElement) {
    this.children.push(child);
    return child;
  }

  replaceChildren(...children: FactoryElement[]) {
    this.text = '';
    this.children = children;
  }

  addEventListener(type: string, listener: (event: Event) => unknown) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  async dispatch(type: string) {
    const event = { preventDefault: vi.fn(), target: this, currentTarget: this };
    for (const listener of this.listeners.get(type) ?? []) await listener(event);
    return event;
  }
}

export function response(status: number, body: unknown = {}): FactoryResponse {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export async function flush() {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

export function browser(
  options: {
    clipboard?: { writeText(text: string): Promise<void> };
    fetch?: (url: string, init?: FactoryFetchInit) => Promise<FactoryResponse>;
    html?: string;
    script?: string;
  } = {},
) {
  const elements = new Map<string, FactoryElement>();
  const html =
    options.html ??
    FACTORY_PORTAL_IDENTITY_HTML + FACTORY_PORTAL_NAVIGATION_HTML + FACTORY_PORTAL_VIEWS_HTML;
  for (const match of html.matchAll(/<([a-z0-9-]+)\b([^>]*\bid="([^"]+)"[^>]*)>/gi)) {
    const node = new FactoryElement(match[1]!);
    for (const attribute of match[2]!.matchAll(/([\w-]+)="([^"]*)"/g))
      node.setAttribute(attribute[1]!, attribute[2]!);
    node.hidden = /\bhidden\b/.test(match[2]!);
    node.disabled = /\bdisabled\b/.test(match[2]!);
    node.checked = /\bchecked\b/.test(match[2]!);
    node.readOnly = /\breadonly\b/.test(match[2]!);
    node.value = node.getAttribute('value') ?? '';
    node.className = node.getAttribute('class') ?? '';
    if (node.tag === 'select') {
      const end = html.indexOf('</select>', match.index);
      const content = html.slice(match.index, end);
      const choices = [...content.matchAll(/<option\b([^>]*)>/g)];
      const initial = choices.find((choice) => /\bselected\b/.test(choice[1]!)) ?? choices[0];
      node.value = initial?.[1]?.match(/value="([^"]*)"/)?.[1] ?? '';
    }
    if (elements.has(match[3]!)) throw new Error('Duplicate element: ' + match[3]);
    elements.set(match[3]!, node);
  }
  const node = (id: string) => {
    const element = elements.get(id);
    if (!element) throw new Error('Missing element: ' + id);
    return element;
  };
  const replies = new Map<string, (init?: FactoryFetchInit) => Promise<FactoryResponse>>([
    ['/v1/portal/me', async () => response(200, operatorIdentity)],
    ['/v1/portal/auth/logout', async () => response(200)],
    ['/v1/portal/factory/repositories', async () => response(200, { repositories: [] })],
    ['/v1/portal/factory/scopes', async () => response(200, { scopes: [] })],
  ]);
  const fetch = vi.fn(async (url: string, init?: FactoryFetchInit) => {
    if (options.fetch) return options.fetch(url, init);
    const reply = replies.get(url);
    if (!reply) throw new Error('Unexpected request: ' + url);
    return reply(init);
  });
  const reload = vi.fn();
  const window = {} as { createFactoryPortalController(): FactoryPortalController };
  runInNewContext(options.script ?? FACTORY_PORTAL_CONTROLLER_SCRIPT, {
    URL,
    window,
    navigator: { clipboard: options.clipboard },
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => new FactoryElement(tag),
    },
    fetch,
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
    location: { reload },
  });
  const controller = window.createFactoryPortalController();
  return {
    controller,
    node,
    replies,
    fetch,
    reload,
    text: () => [...elements.values()].map((element) => element.textContent).join('\n'),
    values: () => [...elements.values()].map((element) => element.value).join('\n'),
  };
}
