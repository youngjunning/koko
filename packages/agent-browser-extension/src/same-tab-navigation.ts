/** Functions passed directly to chrome.scripting.executeScript in the page's MAIN world. */
export function startSameTabClick() {
  const page = window as typeof window & { __kokoSameTabClick?: { finish(): string | null } };
  if (page.__kokoSameTabClick) throw new Error('A same-tab click is already pending.');
  const originalOpen = window.open;
  const targets = new Map<Element, string>();
  let requestedUrl: string | null = null;
  const captureOpen = (value?: string | URL) => {
    const url = new URL(String(value || ''), location.href).href;
    if (requestedUrl && requestedUrl !== url) throw new Error('Click requested multiple destinations.');
    requestedUrl = url;
    return null;
  };
  const forceSameTab = (event: Event) => {
    const anchor = (event.target as Element | null)?.closest?.('a[href]');
    if (anchor && !targets.has(anchor)) {
      targets.set(anchor, (anchor as HTMLAnchorElement).target);
      (anchor as HTMLAnchorElement).target = '_self';
    }
    if (event.type === 'submit') {
      const form = event.target as HTMLFormElement | null;
      if (form && !targets.has(form)) {
        targets.set(form, form.target);
        form.target = '_self';
      }
    }
  };
  window.open = captureOpen as typeof window.open;
  document.addEventListener('click', forceSameTab, true);
  document.addEventListener('submit', forceSameTab, true);
  page.__kokoSameTabClick = { finish() {
    document.removeEventListener('click', forceSameTab, true);
    document.removeEventListener('submit', forceSameTab, true);
    window.open = originalOpen;
    for (const [target, previous] of targets) (target as HTMLAnchorElement | HTMLFormElement).target = previous;
    delete page.__kokoSameTabClick;
    return requestedUrl;
  } };
  return { success: true };
}

export function finishSameTabClick() {
  const page = window as typeof window & { __kokoSameTabClick?: { finish(): string | null } };
  if (!page.__kokoSameTabClick) throw new Error('Same-tab click guard is missing.');
  return { requestedUrl: page.__kokoSameTabClick.finish() };
}

export function clickMarkedElement(marker: string) {
  const target = [...document.querySelectorAll('[data-koko-click-marker]')].find(element =>
    element.getAttribute('data-koko-click-marker') === marker);
  if (!target?.isConnected) throw new Error('Marked click target changed.');
  const anchorHref = target.closest('a[href]')?.getAttribute('href') || null;
  try { (target as HTMLElement).click(); }
  finally { target.removeAttribute('data-koko-click-marker'); }
  return { success: true, anchorHref };
}
