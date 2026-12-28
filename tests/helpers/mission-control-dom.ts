import { runInNewContext } from 'node:vm';

type DomEvent = {
  type: string;
  target: DomElement;
  currentTarget: DomElement;
  relatedTarget?: DomElement | null;
  key?: string;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
};

/** Models DOM attachment, focus and event delivery; not browser layout evidence. */
export class DomElement {
  readonly dataset: Record<string, string> = {};
  readonly children: Array<DomElement | string> = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: DomEvent) => void>>();
  className = '';
  textContent: string | number = '';
  hidden = false;
  open = false;
  disabled = false;
  href = '';
  target = '';
  rel = '';
  title = '';
  id = '';
  value = '';
  type = '';
  tabIndex = -1;
  scrollLeft = 0;
  parentElement: DomElement | null = null;

  constructor(
    readonly tagName: string,
    readonly ownerDocument: DomDocument,
  ) {}

  get childNodes() {
    return this.children;
  }
  get elements(): DomElement[] {
    return this.children.filter((child) => child instanceof DomElement);
  }
  get childElementCount() {
    return this.elements.length;
  }
  get isConnected(): boolean {
    return this === this.ownerDocument.documentElement || !!this.parentElement?.isConnected;
  }
  get clientWidth() {
    return this.isConnected && !this.hidden ? 320 : 0;
  }
  get scrollWidth() {
    return this.clientWidth;
  }
  get text(): string {
    return (
      String(this.textContent) +
      this.children.map((child) => (typeof child === 'string' ? child : child.text)).join(' ')
    );
  }
  append(...children: Array<DomElement | string>) {
    for (const child of children) {
      if (child instanceof DomElement) {
        child.remove();
        child.parentElement = this;
      }
      this.children.push(child);
    }
  }
  replaceChildren(...children: Array<DomElement | string>) {
    for (const child of [...this.elements]) child.remove();
    this.children.splice(0);
    this.append(...children);
  }
  remove() {
    if (!this.parentElement) return;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  contains(other: DomElement | null | undefined): boolean {
    return !!other && (other === this || this.elements.some((child) => child.contains(other)));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
    if (name.startsWith('data-'))
      this.dataset[
        name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
      ] = String(value);
  }
  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    if (name.startsWith('data-'))
      return (
        this.dataset[
          name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
        ] ?? null
      );
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const value = part.trim();
      const attribute = value.match(/^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
      if (attribute)
        return attribute[2] === undefined
          ? this.getAttribute(attribute[1]!) !== null
          : this.getAttribute(attribute[1]!) === attribute[2];
      if (value.startsWith('.')) return this.className.split(' ').includes(value.slice(1));
      if (value.startsWith('#')) return this.id === value.slice(1);
      return value.toUpperCase() === this.tagName;
    });
  }
  querySelectorAll(selector: string): DomElement[] {
    return this.elements.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): DomElement | null {
    return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
  }
  addEventListener(type: string, listener: (event: DomEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, init: { key?: string; relatedTarget?: DomElement | null } = {}) {
    const event: DomEvent = {
      type,
      target: this,
      currentTarget: this,
      ...init,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
    let node: DomElement | null = event.target;
    const bubbles = ![
      'mouseenter',
      'mouseleave',
      'pointerenter',
      'pointerleave',
      'focus',
      'blur',
    ].includes(type);
    while (node) {
      event.currentTarget = node;
      for (const listener of node.listeners.get(type) ?? []) listener(event);
      node = bubbles && !event.propagationStopped ? node.parentElement : null;
    }
    return event;
  }
  focus() {
    if (this.ownerDocument.activeElement === this) return;
    const previous = this.ownerDocument.activeElement;
    this.ownerDocument.activeElement = this;
    previous?.fire('blur', { relatedTarget: this });
    previous?.fire('focusout', { relatedTarget: this });
    this.fire('focus', { relatedTarget: previous });
    this.fire('focusin', { relatedTarget: previous });
  }
  click() {
    if (this.disabled) return;
    this.focus();
    this.fire('click');
  }
}

class DomDocument {
  readonly documentElement = new DomElement('HTML', this);
  readonly body = new DomElement('BODY', this);
  activeElement: DomElement | null = null;
  constructor() {
    this.documentElement.append(this.body);
  }
  createElement(tagName: string) {
    return new DomElement(tagName.toUpperCase(), this);
  }
  getElementById(id: string) {
    return this.body.querySelector('#' + id);
  }
  querySelectorAll(selector: string) {
    return this.documentElement.querySelectorAll(selector);
  }
  querySelector(selector: string) {
    return this.documentElement.querySelector(selector);
  }
  addEventListener(type: string, listener: (event: DomEvent) => void) {
    this.documentElement.addEventListener(type, listener);
  }
}

export const descendants = (node: DomElement, className: string) =>
  node.querySelectorAll('.' + className);

export async function missionControlBrowser(
  page: string,
  fetchJson: (url: string) => unknown | Promise<unknown>,
  options: { selectedRun?: string } = {},
) {
  const document = new DomDocument();
  document.documentElement.dataset.portal = 'true';
  for (const match of page.matchAll(/\bid="([^"]+)"/g)) {
    if (document.getElementById(match[1]!)) continue;
    const element = document.createElement('div');
    element.id = match[1]!;
    document.body.append(element);
  }
  const node = (id: string) => {
    const element = document.getElementById(id);
    if (!element) throw new Error('Missing fixture element: ' + id);
    return element;
  };
  let poll: () => Promise<void>;
  let onRefresh = () => {};
  const refreshing = (action: () => void) =>
    new Promise<void>((done) => {
      onRefresh = done;
      action();
    });
  const requests: string[] = [];
  await refreshing(() =>
    runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
      URLSearchParams,
      window: {},
      location: {
        pathname: '/mission-control',
        search: options.selectedRun ? '?run=' + encodeURIComponent(options.selectedRun) : '',
      },
      document,
      clearTimeout: () => undefined,
      setTimeout: (callback: () => Promise<void>, delay: number) => {
        if (delay !== 3000 && delay !== 0) throw new Error('Unexpected refresh delay: ' + delay);
        poll = callback;
        onRefresh();
      },
      fetch: async (url: string) => {
        requests.push(url);
        const value = await fetchJson(url);
        return { ok: true, status: 200, json: () => value };
      },
    }),
  );
  return {
    document,
    node,
    requests,
    poll: () => refreshing(() => void poll()),
    refresh: () => refreshing(() => node('btn-refresh').fire('click')),
  };
}
