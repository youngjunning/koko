import { computeAccessibleName, getRole, isInaccessible } from 'dom-accessibility-api';

export type DomAction = 'click' | 'type' | 'select' | 'scroll';
export interface DomActionInput { text?: string; clear?: boolean; credential?: boolean; value?: string; label?: string; index?: number; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number }
export interface ElementDescription { role: string; name: string; checked: boolean; disabled: boolean; selected: boolean; expanded: string | null; value: string; filled: boolean }
export interface ScrollState { top: number; maxTop: number; left: number; maxLeft: number; atBottom: boolean; atRight: boolean }
export interface DomEntry extends Partial<ElementDescription> { id?: string; text?: string; context?: string; scroll?: ScrollState; depth: number }
export interface CaptureOptions { scope?: string; view?: 'full' | 'interactive' | 'compact'; maxDepth?: number }
export interface DomSnapshot { url: string; token: string; entries: DomEntry[]; frames: { url: string; visible: boolean }[]; challengeVisible: boolean; truncated?: boolean }
export interface ElementSpec extends ElementDescription { id: string; token: string; url: string; visualBounds?: VisualTarget }
export interface VisualTarget { id: string; x: number; y: number; width: number; height: number }


// Browser-safe DOM-derived ARIA view. It does not use CDP or native AX.
const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio',
  'switch', 'option', 'menuitem', 'tab', 'slider', 'spinbutton', 'clickable', 'focusable']);
const STRUCTURAL = new Set(['heading', 'main', 'navigation', 'form', 'dialog', 'alertdialog', 'alert', 'status',
  'table', 'row', 'cell', 'columnheader', 'rowheader', 'list', 'listitem', 'group', 'region']);
const OMIT = new Set(['script', 'style', 'noscript', 'template', 'svg']);
const MAX_ENTRIES = 3000;
const FULL_DATE_TITLE = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日)$/;
let snapshotToken = '';
// Keep refs unique across captures in one content-script lifetime. The model only sees @e IDs,
// so reusing an ID in a later snapshot could make a stale ref select a different element.
let nextElementId = 0;
interface ElementContext { container: HTMLElement | null; position: number; path: string; text: string }
let elements = new Map<string, { element: HTMLElement; context: ElementContext; role: string; scrollOnly: boolean }>();

function clean(value: unknown, max = 180) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function visible(element: HTMLElement) {
  return !isInaccessible(element) &&
    (element.getClientRects().length > 0 || element.ownerDocument.defaultView?.getComputedStyle(element).display === 'contents');
}

function roleOf(element: HTMLElement) {
  const role = getRole(element);
  const numericText = String(element.textContent || '').replace(/\s+/g, '').trim();
  const ariaDateCell = role === 'gridcell' && FULL_DATE_TITLE.test(element.getAttribute('title') || '') &&
    /^\d{1,2}$/.test(numericText);
  // Cells in date pickers can be pointer controls despite their structural role.
  if (ariaDateCell || ['cell', 'gridcell'].includes(role || '') &&
      element.ownerDocument.defaultView?.getComputedStyle(element).cursor === 'pointer') return 'clickable';
  return role || (element.matches('input:not([type=hidden])') ? 'textbox' :
    element.hasAttribute('tabindex') ? 'focusable' :
      element.ownerDocument.defaultView?.getComputedStyle(element).cursor === 'pointer' ? 'clickable' : '');
}

// Pointer cursors are commonly inherited by labels inside native controls.
// Exposing both the control and its styled child creates two refs for one click.
function insideInteractiveControl(element: HTMLElement) {
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const role = roleOf(parent);
    if (INTERACTIVE.has(role) && role !== 'focusable') return true;
  }
  return false;
}

function scrollState(element: HTMLElement): ScrollState | null {
  if (element === document.body || element === document.documentElement) return null;
  const vertical = element.clientHeight > 0 && element.scrollHeight - element.clientHeight > 2;
  const horizontal = element.clientWidth > 0 && element.scrollWidth - element.clientWidth > 2;
  if (!vertical && !horizontal) return null;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  const canScrollY = vertical && /^(auto|scroll|overlay)$/.test(style?.overflowY || '');
  const canScrollX = horizontal && /^(auto|scroll|overlay)$/.test(style?.overflowX || '');
  if (!canScrollY && !canScrollX) return null;
  const maxTop = canScrollY ? element.scrollHeight - element.clientHeight : 0;
  const maxLeft = canScrollX ? element.scrollWidth - element.clientWidth : 0;
  return { top: canScrollY ? element.scrollTop : 0, maxTop,
    left: canScrollX ? element.scrollLeft : 0, maxLeft,
    atBottom: !canScrollY || element.scrollTop >= maxTop - 2,
    atRight: !canScrollX || element.scrollLeft >= maxLeft - 2 };
}

function outsideScrollableViewport(element: HTMLElement | null) {
  if (!element) return false;
  const bounds = element.getBoundingClientRect();
  if (bounds.width <= 0 && bounds.height <= 0) return false;
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (!scrollState(parent)) continue;
    const viewport = parent.getBoundingClientRect();
    if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom ||
        bounds.right <= viewport.left || bounds.left >= viewport.right) return true;
  }
  return false;
}

function visibleDialogRoots(roots: HTMLElement[]) {
  const candidates = [...document.querySelectorAll<HTMLElement>('dialog,[role="dialog"],[role="alertdialog"]')]
    .filter(element => visible(element) && !outsideScrollableViewport(element) &&
      roots.some(root => root === element || root.contains(element)));
  return candidates
    .filter(candidate => !candidates.some(other => other !== candidate && candidate.contains(other)))
    .sort((left, right) => {
      const leftZ = Number.parseInt(left.ownerDocument.defaultView?.getComputedStyle(left).zIndex || '', 10) || 0;
      const rightZ = Number.parseInt(right.ownerDocument.defaultView?.getComputedStyle(right).zIndex || '', 10) || 0;
      if (leftZ !== rightZ) return rightZ - leftZ;
      return left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1;
    });
}

// A role and name alone cannot distinguish identical controls in different rows.
// The context fingerprint stays in this page; an interactive view may expose nearby text for disambiguation.
function contextOf(element: HTMLElement): ElementContext {
  const semantic = element.closest<HTMLElement>('tr,[role="row"],li,[role="listitem"],fieldset,[role="group"],form,[role="form"],[role="dialog"],article,section');
  let container: HTMLElement | null = semantic;
  for (let parent = element.parentElement, depth = 0; parent && parent !== document.body && depth < 5;
    parent = parent.parentElement, depth++) {
    if (semantic && !semantic.contains(parent)) break;
    const text = clean(parent.innerText || parent.textContent, 500);
    if (text && text !== clean(element.innerText || element.textContent, 500)) {
      container = parent;
      break;
    }
  }
  if (!container) return { container: null, position: -1, path: '', text: '' };
  const parent = container.parentElement;
  const position = parent ? [...parent.children].indexOf(container) : -1;
  const path = [];
  for (let current: HTMLElement | null = element; current && current !== container; current = current.parentElement) {
    const owner: HTMLElement | null = current.parentElement;
    if (!owner) break;
    path.unshift([...owner.children].indexOf(current));
  }
  // Clocks and countdowns are volatile page state, not a business identity.
  const text = clean(container.innerText || container.textContent, 500)
    .replace(/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g, '<time>');
  return { container, position, path: path.join('.'), text };
}

function describe(element: HTMLElement, role = roleOf(element)): ElementDescription {
  const accessibleName = computeAccessibleName(element);
  const cell = element.closest('td,[role="cell"],[role="gridcell"]');
  const title = cell?.getAttribute('title') || '';
  // A numeric day repeats across months; use its rendered full-date title.
  // Keep explicit ARIA/label names authoritative and leave ordinary cells alone.
  const dateTitle = role === 'clickable' && cell &&
    FULL_DATE_TITLE.test(title) &&
    /^\d{1,2}$/.test(accessibleName || clean(element.textContent)) &&
    !element.hasAttribute('aria-label') && !element.hasAttribute('aria-labelledby') ? title : '';
  const name = clean(dateTitle || accessibleName || element.getAttribute('placeholder') ||
    (element.matches('input,textarea') ? '' : element.innerText), 140);
  const textValue = element instanceof HTMLTextAreaElement ||
    element instanceof HTMLInputElement && !/^(?:button|checkbox|file|hidden|image|password|radio|reset|submit)$/i.test(element.type);
  const value = element instanceof HTMLSelectElement ? clean(element.selectedOptions[0]?.label, 120) :
    textValue ? clean(element.value, 180) : '';
  const filled = element instanceof HTMLTextAreaElement ? element.value.length > 0 :
    element instanceof HTMLInputElement && !/^(?:button|checkbox|file|hidden|image|radio|reset|submit)$/i.test(element.type) ?
      element.value.length > 0 : false;
  return { role, name, checked: element instanceof HTMLInputElement && element.checked === true || element.getAttribute('aria-checked') === 'true',
    disabled: element.matches(':disabled') || !!element.closest('[inert],[aria-disabled="true"]'),
    selected: element instanceof HTMLOptionElement && element.selected === true || element.getAttribute('aria-selected') === 'true',
    expanded: element.getAttribute('aria-expanded'), value, filled };
}

function nearControl(node: Node) {
  for (let parent = node.parentElement, depth = 0; parent && depth < 2; parent = parent.parentElement, depth++) {
    if (parent.localName === 'main' || parent.localName === 'body') return false;
    if (parent.querySelector('button,a,input,select,textarea,[role="button"],[role="link"],[role="checkbox"],[role="radio"]')) return true;
  }
  return false;
}

export function capture(options: CaptureOptions = {}): DomSnapshot {
  const { scope, view = 'full', maxDepth } = options;
  if (!['full', 'interactive', 'compact'].includes(view)) throw new Error('Unknown snapshot view.');
  if (maxDepth !== undefined && (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 20)) throw new Error('Invalid snapshot depth.');
  if (scope !== undefined && (typeof scope !== 'string' || !scope.trim() || scope.length > 300)) throw new Error('Invalid snapshot scope.');
  let scopedRoots: HTMLElement[] | undefined;
  if (scope) {
    try {
      scopedRoots = [...document.querySelectorAll<HTMLElement>(scope)].filter(root =>
        !root.parentElement?.closest(scope)).slice(0, 20);
    } catch {
      throw new Error('Snapshot scope must be a valid CSS selector.');
    }
  }
  snapshotToken = crypto.randomUUID();
  elements = new Map<string, { element: HTMLElement; context: ElementContext; role: string; scrollOnly: boolean }>();
  const entries: DomEntry[] = [];
  let truncated = false;
  let challengeVisible = false;
  const challenge = /验证码|captcha|滑块|短信校验|短信验证|验证挑战/i;
  const roots = scopedRoots || [document.body];
  const priorityRoots = visibleDialogRoots(roots);
  const overlayOnly = view !== 'full' && priorityRoots.length > 0;
  const prioritySet = new Set(priorityRoots);
  function visit(node: Node, depth: number, inControl = false, priority = false): void {
    if (entries.length >= MAX_ENTRIES) {
      if (view === 'full') throw new Error('DOM snapshot limit exceeded; narrow the scope or use a compact view.');
      truncated = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const value = clean(node.textContent);
      if (challenge.test(value)) challengeVisible = true;
      if (value && !inControl && view !== 'interactive' &&
          (view === 'full' || !outsideScrollableViewport(node.parentElement) && nearControl(node)))
        entries.push({ text: value, depth: Math.min(depth, 6) });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (!priority && prioritySet.has(element)) return;
    if (OMIT.has(element.localName) || element.hidden || element.getAttribute('aria-hidden') === 'true' || !visible(element)) return;
    const scroll = scrollState(element);
    const observedRole = roleOf(element);
    const role = observedRole === 'clickable' && insideInteractiveControl(element)
      ? (scroll ? 'scrollable' : '') : observedRole || (scroll ? 'scrollable' : '');
    const interactive = INTERACTIVE.has(role);
    const structural = STRUCTURAL.has(role);
    const actionable = interactive || !!scroll;
    const clipped = view !== 'full' && outsideScrollableViewport(element);
    if (!clipped && (actionable || structural &&
        (view === 'full' || ['heading', 'dialog', 'alert', 'alertdialog', 'status'].includes(role)))) {
      const info = describe(element, role);
      if (challenge.test(info.name)) challengeVisible = true;
      const entry: DomEntry = { ...info, depth: Math.min(depth, 6) };
      if (scroll) entry.scroll = scroll;
      if (actionable) {
        if (nextElementId >= Number.MAX_SAFE_INTEGER) throw new Error('DOM ref space exhausted; reload the page.');
        entry.id = String(++nextElementId);
        const context = contextOf(element);
        if (view === 'interactive' && context.text &&
            (!overlayOnly || priorityRoots.some(root => context.container && root.contains(context.container))))
          entry.context = context.text.slice(0, 160);
        elements.set(entry.id, { element, context, role, scrollOnly: !interactive });
      }
      entries.push(entry);
    }
    const childDepth = depth + (structural ? 1 : 0);
    // Focusable wrappers (for example an application root) still contain page prose.
    const childInControl = inControl || (interactive && role !== 'focusable') || role === 'heading';
    if (maxDepth === undefined || childDepth <= maxDepth) {
      for (const child of element.childNodes) visit(child, childDepth, childInControl, priority);
      if (element.shadowRoot) for (const child of element.shadowRoot.childNodes) visit(child, depth + 1, childInControl, priority);
    }
  }
  for (const root of priorityRoots) visit(root, 0, false, true);
  if (!overlayOnly) for (const root of roots) visit(root, 0);
  const frames = [...document.querySelectorAll('iframe')].filter(frame => frame.src).slice(0, 30).map(frame => {
    const bounds = frame.getBoundingClientRect();
    return { url: frame.src, visible: frame.getClientRects().length > 0 && bounds.width > 0 && bounds.height > 0 };
  });
  // A narrowed or truncated snapshot must not hide a challenge elsewhere on the page.
  if (!challengeVisible && (scope || maxDepth !== undefined || truncated || overlayOnly)) {
    const inspect = (node: Node): boolean => {
      if (node.nodeType === Node.TEXT_NODE) return challenge.test(clean(node.textContent));
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      const element = node as HTMLElement;
      if (OMIT.has(element.localName) || !visible(element)) return false;
      return challenge.test(element.getAttribute('aria-label') || element.getAttribute('placeholder') || '') ||
        [...element.childNodes, ...element.shadowRoot?.childNodes || []].some(inspect);
    };
    challengeVisible = inspect(document.body);
  }
  const result: DomSnapshot = { url: location.href, token: snapshotToken, entries, frames, challengeVisible, ...(truncated ? { truncated } : {}) };
  if (JSON.stringify(result).length > 700000) throw new Error('DOM snapshot message limit exceeded; inspect the page manually.');
  return result;
}

/** Geometry for the current capture, used only to annotate a viewport screenshot. */
export function visualTargets(): { targets: VisualTarget[]; viewportWidth: number; viewportHeight: number } {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const targets = [...elements].flatMap(([id, { element }]) => {
    if (!element.isConnected || !visible(element)) return [];
    const rect = element.getBoundingClientRect();
    const width = Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0);
    const height = Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0);
    if (width < 4 || height < 4) return [];
    return [{ id, x: Math.max(rect.left, 0), y: Math.max(rect.top, 0), width, height }];
  });
  return { targets, viewportWidth, viewportHeight };
}

export function act(spec: ElementSpec, action: DomAction, input: DomActionInput) {
  if (spec.token !== snapshotToken || spec.url !== location.href) throw new Error('Page changed; take a new snapshot.');
  const observed = elements.get(spec.id);
  const element = observed?.element;
  if (!element || !element.isConnected || !visible(element)) throw new Error('Element disappeared; take a new snapshot.');
  const current = describe(element, roleOf(element) || (scrollState(element) ? 'scrollable' : ''));
  // Chrome extension transport can omit null properties. Both mean no ARIA state.
  const changed = (['role', 'name', 'disabled', 'checked', 'selected', 'expanded', 'value', 'filled'] as const)
    .filter(field => field === 'expanded'
      ? (current[field] ?? null) !== (spec[field] ?? null)
      : current[field] !== spec[field]);
  if (changed.length) throw new Error(`Element semantics changed (${changed.join(', ')}); take a new snapshot.`);
  const context = contextOf(element);
  if (!observed || context.container !== observed.context.container || context.position !== observed.context.position ||
      context.path !== observed.context.path ||
      context.text !== observed.context.text) throw new Error('Element context changed; take a new snapshot.');
  if (spec.visualBounds) {
    const rect = element.getBoundingClientRect();
    const prior = spec.visualBounds;
    if (Math.abs(Math.max(rect.left, 0) - prior.x) > 12 || Math.abs(Math.max(rect.top, 0) - prior.y) > 12 ||
      Math.abs(Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0) - prior.width) > 12 ||
      Math.abs(Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0) - prior.height) > 12)
      throw new Error('Element moved since the visual snapshot; take a new snapshot.');
  }
  if (current.disabled) throw new Error('Element is disabled.');
  if (observed.scrollOnly && action !== 'scroll') throw new Error('Scrollable region only supports scrolling.');
  if (action === 'click' && typeof document.elementFromPoint === 'function') {
    element.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    const box = element.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const ownLabelHit = element instanceof HTMLInputElement && /^(checkbox|radio)$/.test(element.type) &&
      [...element.labels || []].some(label => top && label.contains(top));
    if (top && top !== element && !element.contains(top) && !ownLabelHit)
      throw new Error('Element is occluded; inspect the page again.');
  }
  // Scrolling does not select a new business object. Keep the observed container so an Agent can
  // continue scrolling it while every call still revalidates its semantics, context and live state.
  if (action !== 'scroll') elements.clear();
  if (action === 'click') element.click();
  else if (action === 'type') {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) ||
        (/^(?:password|hidden|file)$/i.test(element.type) && !input.credential))
      throw new Error('Input cannot be filled by a generic action.');
    if (element.readOnly) throw new Error('Input is read-only.');
    if (typeof input.text !== 'string') throw new Error('Input text must be a string.');
    const setter = Object.getOwnPropertyDescriptor(element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!;
    setter.call(element, input.clear === false ? element.value + input.text : input.text);
    element.dispatchEvent(new InputEvent('input', { bubbles: true, data: input.text, inputType: 'insertText' }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (action === 'select') {
    if (!(element instanceof HTMLSelectElement)) throw new Error('Element is not a select control.');
    const selectors = [input.value, input.label, input.index].filter(value => value !== undefined);
    if (selectors.length !== 1 || input.index !== undefined && (!Number.isInteger(input.index) || input.index < 0))
      throw new Error('Select requires exactly one valid value, label or index.');
    const matches = [...element.options].filter((candidate, index) =>
      input.value !== undefined ? candidate.value === input.value :
        input.label !== undefined ? candidate.label === input.label : index === input.index);
    if (matches.length > 1) throw new Error('Select option is ambiguous; choose a unique value or index.');
    const option = matches[0];
    if (!option || option.disabled || option.parentElement?.matches('optgroup:disabled')) throw new Error('Select option is unavailable.');
    element.selectedIndex = option.index;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (action === 'scroll') {
    const scroll = scrollState(element);
    if (observed.scrollOnly && !scroll) throw new Error('Scrollable region changed; take a new snapshot.');
    const delta = Math.min(Math.max(Number(input.amount) || 300, 1), 1500);
    const direction = input.direction || 'down';
    if (observed.scrollOnly && ((direction === 'up' || direction === 'down') && !scroll?.maxTop ||
      (direction === 'left' || direction === 'right') && !scroll?.maxLeft))
      throw new Error('Scrollable region cannot scroll in that direction.');
    const before = direction === 'up' || direction === 'down' ? element.scrollTop : element.scrollLeft;
    if (direction === 'down') element.scrollTop += delta;
    else if (direction === 'up') element.scrollTop -= delta;
    else if (direction === 'right') element.scrollLeft += delta;
    else if (direction === 'left') element.scrollLeft -= delta;
    const after = direction === 'up' || direction === 'down' ? element.scrollTop : element.scrollLeft;
    const state = scrollState(element);
    return { success: true, before, after, atEnd: direction === 'up' ? after <= 2 : direction === 'left' ? after <= 2 :
      direction === 'right' ? state?.atRight ?? false : state?.atBottom ?? false };
  } else throw new Error('Unsupported DOM action.');
  return { success: true };
}
