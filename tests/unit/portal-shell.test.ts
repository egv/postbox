import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import type { FastifyReply } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  applyPortalDocumentHeaders,
  buildPortalDocument,
  type PortalDocumentOptions,
  type PortalShellNavigation,
} from '../../src/http/routes/portal-shell';

const viewIds = ['kanban', 'pool', 'decisions', 'factory', 'keys', 'hosts'] as const;
const views = viewIds.map((id) => ({ id, html: `<p>${id} content</p>` }));
const page = (options: Partial<PortalDocumentOptions> = {}) =>
  buildPortalDocument({ portalEnabled: true, views, ...options });
const block = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((match) => match[1]!);
const hash = (source: string) => createHash('sha256').update(source).digest('base64');

type Click = {
  target: Element;
  button: number;
  defaultPrevented: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  preventDefault(): void;
};

class Element {
  hidden = false;
  scrollLeft = 0;
  scrollTop = 0;
  children: Element[] = [];
  parentElement: Element | null = null;
  private attributes = new Map<string, string>();
  private listeners = new Map<string, Array<(event: Click) => void>>();

  constructor(attributes: Record<string, string | undefined> = {}) {
    for (const [name, value] of Object.entries(attributes)) {
      if (value !== undefined) this.setAttribute(name, value);
    }
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  closest(selector: string): Element | null {
    if (selector === 'a[href]' && this.hasAttribute('href')) return this;
    return this.parentElement?.closest(selector) ?? null;
  }
  addEventListener(type: string, listener: (event: Click) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatch(type: string, event: Click) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  querySelectorAll() {
    return this.children;
  }
}

// Execute the actual emitted script without a browser, socket, or session/data service.
function browser(
  path = '/mission-control',
  options: Partial<PortalDocumentOptions> = {},
  savedTheme: string | null = null,
  storageThrows = false,
) {
  const { html } = page(options);
  const nodes = new Map<string, Element>();
  const documentElement = new Element();
  for (const match of html.matchAll(/<([\w-]+)\b([^>]*)>/g)) {
    const attributes: Record<string, string> = {};
    for (const attribute of match[2]!.matchAll(/([\w-]+)="([^"]*)"/g)) {
      attributes[attribute[1]!] = attribute[2]!.replaceAll('&amp;', '&');
    }
    if (match[1] === 'html') {
      for (const [name, value] of Object.entries(attributes))
        documentElement.setAttribute(name, value);
    }
    if (attributes.id) {
      const element = new Element(attributes);
      element.hidden = /\bhidden\b/.test(match[2]!);
      nodes.set(attributes.id, element);
    }
  }
  const documentEvents = new Element();
  const document = {
    documentElement,
    getElementById: (id: string) => nodes.get(id) ?? null,
    querySelectorAll: (selector: string) => {
      const attribute = selector.match(/^\[([\w-]+)\]$/)?.[1];
      if (!attribute) throw new Error(`Unsupported selector: ${selector}`);
      return [...nodes.values()].filter((node) => node.hasAttribute(attribute));
    },
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
  };
  let location = new URL(path, 'https://postbox.test');
  const entries = [location.href];
  let position = 0;
  const listeners = new Map<string, Array<() => void>>();
  const emit = (event: string) => {
    for (const callback of listeners.get(event) ?? []) callback();
  };
  const history = {
    state: { existing: 'state' },
    pushState: vi.fn((_state: unknown, _title: string, href: string) => {
      location = new URL(href, location);
      entries.splice(++position, entries.length, location.href);
    }),
    replaceState: vi.fn(),
  };
  const storage = new Map(savedTheme === null ? [] : [['postbox_mc_theme', savedTheme]]);
  const localStorage = {
    getItem: vi.fn((key: string) => {
      if (storageThrows) throw new Error('Storage unavailable');
      return storage.get(key) ?? null;
    }),
    setItem: vi.fn((key: string, value: string) => {
      if (storageThrows) throw new Error('Storage unavailable');
      storage.set(key, value);
    }),
  };
  const window = {
    document,
    get location() {
      return location;
    },
    history,
    localStorage,
    scrollX: 0,
    scrollY: 0,
    scrollTo: vi.fn((left: number, top: number) => {
      window.scrollX = left;
      window.scrollY = top;
    }),
    addEventListener: (event: string, callback: () => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), callback]);
    },
  } as { postboxPortalShell?: PortalShellNavigation; calls?: string[] } & Record<string, unknown>;
  runInNewContext(block(html, 'script')[0]!, { window, document, URL });
  function click(target: Element, properties: Partial<Click> = {}) {
    const event: Click = {
      target,
      button: 0,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...properties,
    };
    target.dispatch('click', event);
    documentEvents.dispatch('click', event);
    return event;
  }
  return {
    shell: window.postboxPortalShell!,
    window,
    nodes,
    documentElement,
    history,
    localStorage,
    storage,
    click,
    emit,
    get location() {
      return location;
    },
    changeHash(hash: string) {
      location.hash = hash;
      emit('hashchange');
    },
    travel(delta: number) {
      position += delta;
      location = new URL(entries[position]!);
      emit('popstate');
      emit('hashchange');
    },
  };
}

describe('portal document composition', () => {
  it.each([false, true])('hashes the exact final single blocks (portal enabled: %s)', (enabled) => {
    const fragments = views.map((view) => ({
      ...view,
      css: `\n/* ${view.id} — */\r\n.${view.id} { color: var(--text); }\n`,
      script: `const label = '${view.id} —'; // trailing comment`,
    }));
    const { html, csp } = page({ portalEnabled: enabled, views: fragments });
    const styles = block(html, 'style');
    const scripts = block(html, 'script');
    expect(styles).toHaveLength(1);
    expect(scripts).toHaveLength(1);
    expect(csp).toBe(
      `default-src 'none'; script-src 'sha256-${hash(scripts[0]!)}'; style-src 'sha256-${hash(styles[0]!)}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action '${enabled ? 'self' : 'none'}'`,
    );
    expect(csp).not.toContain('unsafe-inline');
    expect(html).not.toMatch(/\s(?:style|on\w+)\s*=/i);
    expect(styles[0]).not.toContain('\r');
    expect(styles[0]).toContain(":root[data-theme='light']");
    expect(styles[0]).toContain('--bg: #0b0f15');
    expect(styles[0]).toContain('--bg: #f4f6fa');
    expect(html).toContain('<nav');
    for (const id of enabled ? viewIds : viewIds.slice(0, 3)) {
      expect(html).toContain(`${id} content`);
      expect(styles[0]).toContain(`/* ${id} — */`);
      expect(scripts[0]).toContain(`const label = '${id} —';`);
    }
    if (!enabled) {
      for (const id of viewIds.slice(3)) {
        expect(html).not.toContain(`${id} content`);
        expect(styles[0]).not.toContain(`/* ${id} — */`);
        expect(scripts[0]).not.toContain(`const label = '${id} —';`);
      }
    }
    // Independent snippets may reuse local names and end in line comments.
    expect(() =>
      browser('/mission-control', { portalEnabled: enabled, views: fragments }),
    ).not.toThrow();
  });

  it('changes each hash when that composed fragment changes', () => {
    const first = page({ views: [views[0]!] });
    const second = page({ views: [{ ...views[0]!, css: 'p { color: red; }' }] });
    const third = page({ views: [{ ...views[0]!, script: 'window.fragmentLoaded = true;' }] });
    expect(block(first.html, 'style')).not.toEqual(block(second.html, 'style'));
    expect(block(first.html, 'script')).toEqual(block(second.html, 'script'));
    expect(first.csp).not.toBe(second.csp);
    expect(block(first.html, 'script')).not.toEqual(block(third.html, 'script'));
    expect(block(first.html, 'style')).toEqual(block(third.html, 'style'));
    expect(first.csp).not.toBe(third.csp);
  });

  it.each([
    { html: '<style>p { color: red; }</style>' },
    { html: '<script>const loaded = true;</script>' },
    { html: '<p style="color: red">Text</p>' },
    { html: '<button onclick="return false">Button</button>' },
    { css: '<style>p { color: red; }</style>' },
    { script: '<script>const loaded = true;</script>' },
  ])('rejects fragments that bypass the single-block contract: %j', (fragment) => {
    expect(() => page({ views: [{ ...views[0]!, ...fragment }] })).toThrow(/fragment/i);
  });

  it('rejects empty documents and duplicate view IDs', () => {
    expect(() => page({ views: [] })).toThrow(/view/i);
    expect(() => page({ views: [views[0]!, views[0]!] })).toThrow(/unique/i);
  });

  it.each([false, true])(
    'keeps availability separate from authentication (%s)',
    (authentication) => {
      for (const enabled of [false, true]) {
        const { html } = page({ portalEnabled: enabled, portalAuthentication: authentication });
        expect(html.includes('data-portal-enabled="true"')).toBe(enabled);
        expect(html.includes('data-portal="true"')).toBe(authentication);
        expect(html.includes('id="tab-factory"')).toBe(enabled);
      }
    },
  );

  it('escapes the title and supplies the existing canonical navigation links', () => {
    const { html } = page({ title: '<Postbox> & "control"' });
    expect(html).toContain('&lt;Postbox&gt; &amp; &quot;control&quot;');
    for (const href of [
      '/mission-control',
      '/mission-control#pool',
      '/mission-control#decisions',
      '/factory',
      '/factory#keys',
      '/factory#hosts',
    ])
      expect(html).toContain(`href="${href}"`);
  });

  it('composes trusted shared controls while preserving independent title and heading', () => {
    const { html } = page({
      title: 'Postbox Mission Control',
      heading: 'Mission Control',
      brandHtml: '<span id="identity">Identity</span>',
      actionsHtml: '<button id="refresh">Refresh</button>',
      commonHtml: '<p id="status">Connecting…</p>',
      views: [{ ...views[0]!, className: 'mc-body' }],
    });
    expect(html).toContain('<title>Postbox Mission Control</title>');
    expect(html).toContain('<h1>Mission Control</h1>');
    expect(html).toContain('data-portal-view="kanban" class="mc-body"');
    expect(html).toContain('<span id="identity">Identity</span>');
    for (const key of ['brandHtml', 'actionsHtml', 'commonHtml']) {
      expect(() => page({ [key]: '<p style="color: red">Unsafe</p>' })).toThrow(/fragment/);
    }
  });

  it('applies private portal headers, nosniff, HTML type and the composed CSP', () => {
    const reply = {
      headers: vi.fn().mockReturnThis(),
      header: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
    };
    const document = page();
    expect(applyPortalDocumentHeaders(reply as unknown as FastifyReply, document)).toBe(reply);
    expect(reply.headers).toHaveBeenCalledWith({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    expect(reply.header).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(reply.header).toHaveBeenCalledWith('Content-Security-Policy', document.csp);
    expect(reply.type).toHaveBeenCalledWith('text/html; charset=utf-8');
  });
});

describe('portal navigation hooks', () => {
  it.each([
    ['/mission-control', 'kanban'],
    ['/mission-control#kanban', 'kanban'],
    ['/mission-control#pool', 'pool'],
    ['/mission-control/#decisions', 'decisions'],
    ['/factory', 'factory'],
    ['/factory#keys', 'keys'],
    ['/factory/#hosts', 'hosts'],
    ['/factory#unknown', 'factory'],
    ['/mission-control#unknown', 'kanban'],
    ['/factory#pool', 'factory'],
    ['/mission-control#keys', 'kanban'],
  ] as const)('initializes %s as %s and notifies supplied fragments', (path, selected) => {
    const b = browser(path, {
      views: views.map((view, index) => ({
        ...view,
        script: index
          ? ''
          : 'window.calls = []; window.postboxPortalShell.onNavigate(view => window.calls.push(view));',
      })),
    });
    expect(b.shell.currentView).toBe(selected);
    expect(b.window.calls).toEqual([selected]);
    for (const id of viewIds) {
      expect(b.nodes.get(`view-${id}`)?.hidden).toBe(id !== selected);
      expect(b.nodes.get(`tab-${id}`)?.getAttribute('aria-current')).toBe(
        id === selected ? 'page' : null,
      );
    }
    expect(b.history.pushState).not.toHaveBeenCalled();
    expect(b.history.replaceState).not.toHaveBeenCalled();
  });

  it('activates nested link clicks, preserves MC queries, and restores back/forward exactly once', () => {
    const b = browser('/mission-control?run=r1&task=t1&projectPath=owner%2Frepo');
    const callback = vi.fn();
    b.shell.onNavigate(callback);
    const nested = new Element();
    nested.parentElement = b.nodes.get('tab-pool')!;
    expect(b.click(nested).defaultPrevented).toBe(true);
    expect(b.shell.currentView).toBe('pool');
    expect(b.location.pathname + b.location.search + b.location.hash).toBe(
      '/mission-control?run=r1&task=t1&projectPath=owner%2Frepo#pool',
    );
    expect(b.click(b.nodes.get('tab-keys')!).defaultPrevented).toBe(true);
    expect(b.location.pathname + b.location.hash).toBe('/factory#keys');
    expect(b.shell.currentView).toBe('keys');
    expect(b.history.pushState).toHaveBeenCalledTimes(2);
    b.travel(-1);
    expect(b.shell.currentView).toBe('pool');
    expect(b.location.search).toContain('run=r1');
    b.travel(1);
    expect(b.shell.currentView).toBe('keys');
    expect(callback.mock.calls.map(([view]) => view)).toEqual([
      'kanban',
      'pool',
      'keys',
      'pool',
      'keys',
    ]);
    expect(b.history.pushState).toHaveBeenCalledTimes(2);
  });

  it('handles hash changes, explicit navigation and subscription removal without duplicate callbacks', () => {
    const b = browser('/factory');
    const callback = vi.fn();
    const unsubscribe = b.shell.onNavigate(callback);
    b.changeHash('#hosts');
    b.emit('popstate');
    expect(b.shell.currentView).toBe('hosts');
    expect(b.shell.navigate('hosts')).toBe(true);
    expect(b.history.pushState).not.toHaveBeenCalled();
    expect(b.shell.navigate('decisions')).toBe(true);
    expect(b.location.pathname + b.location.hash).toBe('/mission-control#decisions');
    expect(callback.mock.calls.map(([view]) => view)).toEqual(['factory', 'hosts', 'decisions']);
    unsubscribe();
    b.shell.navigate('kanban');
    expect(callback).toHaveBeenCalledTimes(3);
  });

  it('keeps selection queries and scroll positions through both route families', () => {
    const b = browser('/mission-control?run=r1&task=t1&projectPath=owner%2Frepo');
    const kanban = b.nodes.get('view-kanban')!;
    const wave = new Element();
    kanban.children.push(wave);
    kanban.scrollTop = 70;
    wave.scrollLeft = 145;
    b.window.scrollY = 320;
    const before = vi.fn(() => expect(kanban.hidden).toBe(false));
    const unsubscribe = b.shell.onBeforeNavigate(before);
    b.shell.navigate('hosts');
    unsubscribe();
    expect(before).toHaveBeenCalledOnce();
    expect(b.location.search).toBe('?run=r1&task=t1&projectPath=owner%2Frepo');
    expect(b.window.scrollY).toBe(0);
    // Hidden views can lose their current layout offsets; restore from the saved layout.
    kanban.scrollTop = 0;
    wave.scrollLeft = 0;
    b.window.scrollY = 25;
    b.shell.navigate('kanban');
    expect(b.location.search).toBe('?run=r1&task=t1&projectPath=owner%2Frepo');
    expect(kanban.scrollTop).toBe(70);
    expect(wave.scrollLeft).toBe(145);
    expect(b.window.scrollY).toBe(320);
    b.shell.navigate('hosts');
    expect(b.window.scrollY).toBe(25);
  });

  it.each([
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
    { button: 1 },
    { button: 2 },
    { defaultPrevented: true },
  ])('preserves ordinary browser handling for %j', (properties) => {
    const b = browser();
    const click = b.click(b.nodes.get('tab-pool')!, properties);
    expect(click.defaultPrevented).toBe(properties.defaultPrevented ?? false);
    expect(b.shell.currentView).toBe('kanban');
    expect(b.history.pushState).not.toHaveBeenCalled();
  });

  it.each([
    { href: '/mission-control#pool', target: '_blank' },
    { href: '/mission-control#pool', download: '' },
    { href: 'https://elsewhere.test/mission-control#pool' },
    { href: '/unrelated#pool' },
    { href: '/mission-control#section' },
  ])('leaves unmanaged links native: %j', (attributes) => {
    const b = browser();
    const link = new Element(attributes);
    expect(b.click(link).defaultPrevented).toBe(false);
    expect(b.history.pushState).not.toHaveBeenCalled();
  });

  it('supports ordinary content links to supplied views', () => {
    const b = browser();
    expect(b.click(new Element({ href: '#pool' })).defaultPrevented).toBe(true);
    expect(b.shell.currentView).toBe('pool');
    expect(b.click(new Element({ href: '/factory#hosts' })).defaultPrevented).toBe(true);
    expect(b.shell.currentView).toBe('hosts');
  });

  it('leaves explicit data-selection query changes to normal browser navigation', () => {
    const b = browser('/mission-control?run=one&task=two');
    for (const href of ['/mission-control?run=three#pool', '/mission-control?#pool']) {
      expect(b.click(new Element({ href })).defaultPrevented).toBe(false);
    }
    expect(b.shell.currentView).toBe('kanban');
    expect(b.history.pushState).not.toHaveBeenCalled();
  });

  it('does not intercept a view missing from this document', () => {
    const b = browser('/mission-control', { views: views.slice(0, 3) });
    expect(b.click(b.nodes.get('tab-factory')!).defaultPrevented).toBe(false);
    expect(b.shell.navigate('factory')).toBe(false);
    expect(b.shell.currentView).toBe('kanban');
  });

  it('prefers a supplied view in the pathname family when a hash names an omitted view', () => {
    const b = browser('/factory#keys', { views: [views[0]!, views[3]!] });
    expect(b.shell.currentView).toBe('factory');
    b.changeHash('#hosts');
    expect(b.shell.currentView).toBe('factory');
    expect(b.history.pushState).not.toHaveBeenCalled();
  });

  it('never activates portal views in legacy mode regardless of the authentication marker', () => {
    const b = browser('/factory#keys', { portalEnabled: false, portalAuthentication: true });
    expect(b.shell.currentView).toBe('kanban');
    expect(b.shell.navigate('hosts')).toBe(false);
    expect(b.click(new Element({ href: '/factory#keys' })).defaultPrevented).toBe(false);
    expect(b.documentElement.getAttribute('data-portal')).toBe('true');
    expect(b.history.pushState).not.toHaveBeenCalled();
  });
});

describe('shared theme preference', () => {
  it.each(['light', 'dark', 'invalid', null])(
    'restores %s and persists toggles across documents',
    (theme) => {
      const b = browser('/factory', {}, theme);
      const initial = theme === 'light' ? 'light' : 'dark';
      expect(b.documentElement.getAttribute('data-theme')).toBe(initial);
      b.click(b.nodes.get('btn-theme')!);
      const next = initial === 'light' ? 'dark' : 'light';
      expect(b.documentElement.getAttribute('data-theme')).toBe(next);
      expect(b.localStorage.setItem).toHaveBeenCalledWith('postbox_mc_theme', next);
      expect(
        browser(
          '/mission-control',
          {},
          b.storage.get('postbox_mc_theme')!,
        ).documentElement.getAttribute('data-theme'),
      ).toBe(next);
    },
  );

  it('keeps navigation and theme changes usable when storage throws', () => {
    const b = browser('/mission-control', {}, null, true);
    expect(() => b.click(b.nodes.get('btn-theme')!)).not.toThrow();
    expect(b.documentElement.getAttribute('data-theme')).toBe('light');
    expect(b.shell.navigate('pool')).toBe(true);
  });
});
