const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInContext } = require('node:vm');
const { JSDOM } = require('jsdom');
const domApi = require('@joyally/agent-browser-extension/dom');

function page(html) {
  const window = new JSDOM(html, { url: 'https://example.com/task' }).window;
  window.Element.prototype.getClientRects = () => [{ width: 100, height: 30 }];
  Object.assign(globalThis, { document: window.document, location: window.location,
    Node: window.Node, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLOptionElement: window.HTMLOptionElement, InputEvent: window.InputEvent, Event: window.Event });
  return window.document;
}

test('a later capture never reuses an element ref in the same page', () => {
  page('<button>First</button><button>Second</button>');
  const first = domApi.capture();
  const second = domApi.capture();
  const firstRefs = first.entries.filter(entry => entry.id).map(entry => entry.id);
  const secondRefs = second.entries.filter(entry => entry.id).map(entry => entry.id);
  assert.equal(firstRefs.length, 2);
  assert.equal(secondRefs.length, 2);
  assert.equal(firstRefs.some(ref => secondRefs.includes(ref)), false);
  assert.throws(() => domApi.act({ ...first.entries.find(entry => entry.id), token: first.token,
    url: first.url }, 'click', {}), /new snapshot/);
});

test('browser DOM mode captures normal text values, keeps credentials private and rejects stale refs', () => {
  const document = page('<main><h1>Tasks</h1><label for="q">Search</label><input id="q" value="query-value">' +
    '<label for="empty">Empty</label><input id="empty">' +
    '<label for="secret">Password</label><input id="secret" type="password" value="private-secret">' +
    Array.from({ length: 520 }, (_, i) => `<button>Item ${i}</button>`).join('') + '</main>');
  const snapshot = domApi.capture();
  const input = snapshot.entries.find(entry => entry.name === 'Search');
  assert.equal(input.name, 'Search');
  assert.equal(input.value, 'query-value');
  assert.equal(input.filled, true);
  assert.equal(snapshot.entries.find(entry => entry.name === 'Empty').filled, false);
  assert.equal(snapshot.entries.find(entry => entry.name === 'Password').value, '');
  assert.equal(JSON.stringify(snapshot).includes('private-secret'), false);
  assert.ok(snapshot.entries.some(entry => entry.name === 'Item 519'));
  document.querySelector('input').value = 'changed-value';
  assert.throws(() => domApi.act({ ...input, token: snapshot.token, url: snapshot.url }, 'type', { text: 'x' }), /semantics changed \(value\)/);
  const next = domApi.capture();
  const currentInput = next.entries.find(entry => entry.name === 'Search');
  document.querySelector('input').setAttribute('aria-label', 'Changed');
  assert.throws(() => domApi.act({ ...currentInput, token: next.token, url: next.url }, 'type', { text: 'x' }), /semantics changed \(name\)/);
});
test('typing replaces an existing value by default and appends only when explicitly requested', () => {
  const document = page('<label for="reference">Reference</label><input id="reference" value="old-value">');
  let snapshot = domApi.capture();
  let input = snapshot.entries.find(entry => entry.role === 'textbox');
  domApi.act({ ...input, token: snapshot.token, url: snapshot.url }, 'type', { text: 'new-value' });
  assert.equal(document.querySelector('input').value, 'new-value');

  snapshot = domApi.capture();
  input = snapshot.entries.find(entry => entry.role === 'textbox');
  domApi.act({ ...input, token: snapshot.token, url: snapshot.url }, 'type', { text: '-suffix', clear: false });
  assert.equal(document.querySelector('input').value, 'new-value-suffix');
});

test('a focusable application wrapper preserves dialog body text and actionable buttons', () => {
  page('<div id="first-main-content" tabindex="0"><div role="dialog" aria-labelledby="title">' +
    '<div id="title" role="heading">Notice</div><div class="modal-body">' +
    '<div>The requested operation needs manual review.</div></div>' +
    '<div><button>Cancel</button><button>Continue</button></div></div>' +
    '<div hidden>Hidden internal note</div><input type="password" value="private-secret"></div>');
  const snapshot = domApi.capture();
  assert.ok(snapshot.entries.some(entry => entry.text === 'The requested operation needs manual review.'));
  assert.ok(snapshot.entries.some(entry => entry.role === 'button' && entry.name === 'Continue' && entry.id));
  assert.equal(JSON.stringify(snapshot).includes('Hidden internal note'), false);
  assert.equal(JSON.stringify(snapshot).includes('private-secret'), false);
});

test('generic snapshots expose scrollable content in every view and scroll only its fresh ref', () => {
  const document = page('<main><div id="terms" aria-label="Terms" style="height:100px;overflow-y:auto">' +
    '<p>First notice</p><button>Inside</button><p>Last notice</p></div>' +
    '<section id="other" role="region" aria-label="Other notice" style="height:100px;overflow-y:scroll">Other text</section>' +
    '<div id="hidden" style="height:100px;overflow-y:hidden">Hidden overflow</div>' +
    '<div id="fitting" style="height:100px;overflow-y:auto">Fitting content</div></main>');
  const terms = document.querySelector('#terms');
  const hidden = document.querySelector('#hidden');
  const other = document.querySelector('#other');
  const fitting = document.querySelector('#fitting');
  for (const [element, scrollHeight] of [[terms, 380], [other, 380], [hidden, 380], [fitting, 100]]) {
    Object.defineProperties(element, { clientHeight: { value: 100 }, scrollHeight: { value: scrollHeight } });
  }
  let top = 0;
  Object.defineProperty(terms, 'scrollTop', { get: () => top, set: value => { top = Math.max(0, Math.min(280, value)); } });
  terms.scrollBy = ({ top: delta }) => { terms.scrollTop += delta; };
  for (const view of ['full', 'interactive', 'compact']) {
    const snapshot = domApi.capture({ view });
    const scroll = snapshot.entries.find(entry => entry.name === 'Terms');
    assert.ok(scroll.id);
    assert.deepEqual({ top: scroll.scroll.top, maxTop: scroll.scroll.maxTop, atBottom: scroll.scroll.atBottom },
      { top: 0, maxTop: 280, atBottom: false });
    assert.ok(snapshot.entries.some(entry => entry.name === 'Inside'));
    assert.ok(snapshot.entries.some(entry => entry.name === 'Other notice' && entry.role === 'region' && entry.id));
    assert.equal(snapshot.entries.some(entry => entry.name === 'Hidden overflow' && entry.scroll), false);
    assert.equal(snapshot.entries.some(entry => entry.name === 'Fitting content' && entry.scroll), false);
  }
  const snapshot = domApi.capture();
  const entry = snapshot.entries.find(item => item.name === 'Terms');
  const spec = { ...entry, token: snapshot.token, url: snapshot.url };
  assert.throws(() => domApi.act(spec, 'click', {}), /only supports scrolling/);
  assert.deepEqual(domApi.act(spec, 'scroll', { direction: 'down', amount: 140 }),
    { success: true, before: 0, after: 140, atEnd: false });
  assert.equal(other.scrollTop, 0);
  assert.deepEqual(domApi.act(spec, 'scroll', { direction: 'down', amount: 140 }),
    { success: true, before: 140, after: 280, atEnd: true });
  const refreshed = domApi.capture();
  assert.equal(refreshed.entries.find(item => item.name === 'Terms').scroll.atBottom, true);
});

test('visual targets use only connected controls from the latest capture', () => {
  const document = page('<button>First</button><button>Second</button>');
  Object.assign(globalThis, { window: document.defaultView });
  for (const button of document.querySelectorAll('button')) {
    button.getBoundingClientRect = () => ({ left: 10, top: 20, right: 110, bottom: 50 });
  }
  const snapshot = domApi.capture();
  document.querySelectorAll('button')[1].remove();
  assert.deepEqual(domApi.visualTargets().targets.map(target => target.id),
    [snapshot.entries.find(entry => entry.name === 'First').id]);
});

test('a visually selected ref rejects a control that moved before the click', () => {
  const document = page('<button>Continue</button>');
  Object.assign(globalThis, { window: document.defaultView });
  const button = document.querySelector('button');
  let left = 10;
  button.getBoundingClientRect = () => ({ left, top: 20, right: left + 100, bottom: 50,
    width: 100, height: 30 });
  const snapshot = domApi.capture();
  const visualBounds = domApi.visualTargets().targets[0];
  left = 100;
  let clicks = 0;
  button.addEventListener('click', () => clicks++);
  assert.throws(() => domApi.act({ ...snapshot.entries.find(entry => entry.id), token: snapshot.token,
    url: snapshot.url, visualBounds }, 'click', {}), /moved since the visual snapshot/);
  assert.equal(clicks, 0);
});

test('focusable and clickable wrappers preserve nested login fields', () => {
 page('<div tabindex="0"><input placeholder="Account" value="account-value"><div style="cursor:pointer"><input type="password" placeholder="Password" value="private-secret"><input type="checkbox" aria-label="Privacy"></div></div>');
 const result=domApi.capture();
 assert.ok(result.entries.some(e=>e.role==='textbox' && e.name==='Account' && e.value==='account-value'));
 assert.ok(result.entries.some(e=>e.role==='textbox' && e.name==='Password' && e.value===''));
 assert.ok(result.entries.some(e=>e.role==='checkbox' && e.name==='Privacy'));
 assert.equal(JSON.stringify(result).includes('private-secret'),false);
});


test('transport omission of null expanded state preserves a tab ref, while real state changes block it', () => {
  const document = page('<div role="tab" aria-label="Member login"></div>');
  const snapshot = domApi.capture();
  const entry = snapshot.entries.find(item => item.role === 'tab');
  const spec = { ...entry, token: snapshot.token, url: snapshot.url };
  delete spec.expanded; // Observed Chrome transport result: undefined, live DOM: null.
  let clicked = 0;
  document.querySelector('[role=tab]').addEventListener('click', () => clicked++);
  assert.deepEqual(domApi.act(spec, 'click', {}), { success: true });
  assert.equal(clicked, 1);
  const next = domApi.capture();
  const current = next.entries.find(item => item.role === 'tab');
  document.querySelector('[role=tab]').setAttribute('aria-expanded', 'true');
  assert.throws(() => domApi.act({ ...current, token: next.token, url: next.url }, 'click', {}), /semantics changed \(expanded\)/);
  assert.equal(clicked, 1);
});

test('a checkbox may use its own associated label hit target, but an unrelated overlay blocks it', () => {
  const document = page('<label><input type="checkbox" aria-label="Privacy"><span>Privacy</span></label><div id="overlay">Overlay</div>');
  let target = document.querySelector('span');
  document.elementFromPoint = () => target;
  const capture = () => {
    const snapshot = domApi.capture();
    return { ...snapshot.entries.find(entry => entry.role === 'checkbox'), token: snapshot.token, url: snapshot.url };
  };
  assert.equal(domApi.act(capture(), 'click', {}).success, true);
  assert.equal(document.querySelector('input').checked, true);
  target = document.querySelector('#overlay');
  assert.throws(() => domApi.act(capture(), 'click', {}), /occluded/);
  assert.equal(document.querySelector('input').checked, true);
});

test('a ref from an earlier capture cannot act after refs are rebuilt', () => {
  const document = page('<button id="first">Continue</button>');
  const old = domApi.capture();
  const oldEntry = old.entries.find(entry => entry.name === 'Continue');
  const replacement = document.createElement('button');
  replacement.textContent = 'Continue';
  document.querySelector('button').replaceWith(replacement);
  const current = domApi.capture();
  assert.notEqual(old.token, current.token);
  let clicks = 0;
  replacement.addEventListener('click', () => clicks++);
  assert.throws(() => domApi.act({ ...oldEntry, token: old.token, url: old.url }, 'click', {}), /Page changed|snapshot/);
  assert.equal(clicks, 0);
});

test('a button moved between same-name business rows invalidates its old context', () => {
  const document = page('<table><tbody><tr><td>Order A</td><td><button>Process</button></td></tr>' +
    '<tr><td>Order B</td><td><button>Process</button></td></tr></tbody></table>');
  const snapshot = domApi.capture();
  const button = document.querySelector('button');
  const entry = snapshot.entries.find(item => item.role === 'button');
  let clicks = 0;
  button.addEventListener('click', () => clicks++);
  document.querySelectorAll('tr')[1].querySelector('td:last-child').replaceChildren(button);
  assert.throws(() => domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {}), /context changed/);
  assert.equal(clicks, 0);
});

test('nested interactive controls survive snapshot pruning without duplicate button text', () => {
  page('<div role="button" aria-label="Search panel"><input aria-label="Record number"><button>Search</button></div>');
  const entries = domApi.capture().entries;
  assert.ok(entries.some(entry => entry.role === 'textbox' && entry.name === 'Record number'));
  assert.ok(entries.some(entry => entry.role === 'button' && entry.name === 'Search'));
  assert.equal(entries.filter(entry => entry.text === 'Search').length, 0);
});

test('visible dialogs isolate compact and interactive snapshots from the background', () => {
  const document = page('<main><h1>Browse records</h1><p>Background context</p><button>Continue on page</button>' +
    '<div id="viewport" aria-label="Records viewport" style="height:120px;overflow-y:auto">' +
    '<button id="visible-record">Visible record</button><button id="offscreen-record">Offscreen record</button>' +
    '<div id="record-detail" role="dialog" aria-label="Record details" tabindex="0">' +
    '<button aria-label="Close details">×</button><button>Select</button><p>Detail description</p></div></div></main>');
  const viewport = document.querySelector('#viewport');
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, value: 120 },
    scrollHeight: { configurable: true, value: 800 },
    clientWidth: { configurable: true, value: 400 },
    scrollWidth: { configurable: true, value: 400 }
  });
  viewport.getBoundingClientRect = () => ({ left: 0, right: 400, top: 0, bottom: 120, width: 400, height: 120 });
  document.querySelector('#visible-record').getBoundingClientRect = () =>
    ({ left: 10, right: 110, top: 10, bottom: 40, width: 100, height: 30 });
  document.querySelector('#offscreen-record').getBoundingClientRect = () =>
    ({ left: 10, right: 110, top: 500, bottom: 530, width: 100, height: 30 });
  document.querySelector('#record-detail').getBoundingClientRect = () =>
    ({ left: 120, right: 380, top: 10, bottom: 110, width: 260, height: 100 });
  for (const button of document.querySelectorAll('#record-detail button'))
    button.getBoundingClientRect = () => ({ left: 140, right: 240, top: 50, bottom: 80, width: 100, height: 30 });

  for (const view of ['interactive', 'compact']) {
    const entries = domApi.capture({ view }).entries;
    assert.deepEqual(entries.slice(0, 3).map(entry => [entry.role, entry.name]), [
      ['dialog', 'Record details'], ['button', 'Close details'], ['button', 'Select']
    ]);
    assert.deepEqual(entries.filter(entry => entry.id).map(entry => entry.name), ['Close details', 'Select']);
    assert.doesNotMatch(JSON.stringify(entries), /Browse records|Background context|Continue on page|Records viewport|Visible record|Offscreen record/);
    assert.equal(entries.filter(entry => entry.role === 'dialog' && entry.name === 'Record details').length, 1);
    assert.equal(entries.filter(entry => entry.text === 'Select').length, 0);
    assert.ok(entries.some(entry => entry.text === 'Detail description' || entry.context?.includes('Detail description')));
  }
  const full = domApi.capture({ view: 'full' }).entries;
  assert.deepEqual(full.slice(0, 3).map(entry => [entry.role, entry.name]), [
    ['dialog', 'Record details'], ['button', 'Close details'], ['button', 'Select']
  ]);
  for (const name of ['Browse records', 'Continue on page', 'Visible record', 'Offscreen record'])
    assert.ok(full.some(entry => entry.name === name), name);
  assert.ok(full.some(entry => entry.name === 'Records viewport' && entry.id && entry.scroll));
  assert.ok(full.some(entry => entry.text === 'Background context'));
  assert.equal(full.filter(entry => entry.role === 'dialog' && entry.name === 'Record details').length, 1);
});

for (const view of ['interactive', 'compact']) {
  test(`${view} snapshots isolate native dialogs and alertdialogs without leaking outside context`, () => {
    for (const overlay of ['<dialog open aria-label="Notice">', '<div role="alertdialog" aria-label="Notice">']) {
      page('<section><p>Outside context</p><button>Background action</button>' + overlay +
        '<button>Acknowledge</button>' + (overlay.startsWith('<dialog') ? '</dialog>' : '</div>') + '</section>');
      const entries = domApi.capture({ view }).entries;
      assert.deepEqual(entries.filter(entry => entry.id).map(entry => entry.name), ['Acknowledge']);
      assert.equal(entries.filter(entry => ['dialog', 'alertdialog'].includes(entry.role)).length, 1);
      assert.doesNotMatch(JSON.stringify(entries), /Outside context|Background action/);
    }
  });

  test(`${view} snapshots ignore hidden and scroll-clipped dialogs`, () => {
    const document = page('<main><button>Background action</button>' +
      '<div role="dialog" hidden><button>Hidden action</button></div>' +
      '<div role="alertdialog" aria-hidden="true"><button>Aria hidden action</button></div>' +
      '<div role="dialog" style="display:none"><button>Display hidden action</button></div>' +
      '<div role="dialog" style="visibility:hidden"><button>Visibility hidden action</button></div>' +
      '<div hidden><div role="dialog"><button>Hidden ancestor action</button></div></div>' +
      '<dialog><button>Closed action</button></dialog>' +
      '<div id="viewport" aria-label="Viewport" style="overflow-y:auto"><div id="clipped" role="dialog" aria-label="Clipped dialog">' +
      '<button>Clipped action</button></div></div></main>');
    const viewport = document.querySelector('#viewport');
    Object.defineProperties(viewport, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
    viewport.getBoundingClientRect = () => ({ left: 0, right: 300, top: 0, bottom: 100, width: 300, height: 100 });
    for (const element of document.querySelectorAll('#clipped, #clipped button'))
      element.getBoundingClientRect = () => ({ left: 0, right: 200, top: 300, bottom: 350, width: 200, height: 50 });
    const entries = domApi.capture({ view }).entries;
    assert.deepEqual(entries.filter(entry => entry.role === 'button').map(entry => entry.name), ['Background action']);
    assert.ok(entries.some(entry => entry.name === 'Viewport' && entry.scroll));
    assert.equal(entries.some(entry => ['dialog', 'alertdialog'].includes(entry.role)), false);
  });

  test(`${view} snapshots keep the innermost visible dialog and full keeps its ancestors once`, () => {
    page('<section><p>Background context</p><button>Background action</button>' +
      '<div role="dialog" aria-label="Outer dialog"><button>Outer action</button>' +
      '<div role="alertdialog" aria-label="Inner dialog"><button>Inner action</button></div></div></section>');
    const entries = domApi.capture({ view }).entries;
    assert.deepEqual(entries.map(entry => [entry.role, entry.name]), [
      ['alertdialog', 'Inner dialog'], ['button', 'Inner action']
    ]);
    assert.doesNotMatch(JSON.stringify(entries), /Background context|Background action|Outer dialog|Outer action/);
    const full = domApi.capture({ view: 'full' }).entries;
    for (const name of ['Inner dialog', 'Outer dialog', 'Inner action', 'Outer action', 'Background action'])
      assert.equal(full.filter(entry => entry.name === name).length, 1, name);
  });

  test(`${view} snapshots retain all visible sibling dialogs in the existing priority order`, () => {
    page('<button>Background action</button>' +
      '<div role="dialog" aria-label="First dialog" style="z-index:20"><button>First action</button></div>' +
      '<div role="alertdialog" aria-label="Lower dialog" style="z-index:5"><button>Lower action</button></div>' +
      '<div role="dialog" aria-label="Later dialog" style="z-index:20"><button>Later action</button></div>');
    const entries = domApi.capture({ view }).entries;
    assert.deepEqual(entries.map(entry => entry.name), [
      'Later dialog', 'Later action', 'First dialog', 'First action', 'Lower dialog', 'Lower action'
    ]);
    assert.equal(new Set(entries.filter(entry => entry.id).map(entry => entry.id)).size, 3);
  });

  test(`${view} dialog isolation respects scoped roots and scoped descendants`, () => {
    page('<section id="background"><button>Background action</button></section>' +
      '<section id="workspace"><button>Workspace action</button>' +
      '<div id="overlay" role="dialog" aria-label="Scoped dialog"><button>Dialog action</button></div></section>');
    const names = scope => domApi.capture({ view, scope }).entries.map(entry => entry.name);
    assert.deepEqual(names('#background'), ['Background action']);
    assert.deepEqual(names('#workspace'), ['Scoped dialog', 'Dialog action']);
    assert.deepEqual(names('#overlay'), ['Scoped dialog', 'Dialog action']);
    assert.deepEqual(names('#overlay button'), ['Dialog action']);
    assert.deepEqual(names('#background, #workspace'), ['Scoped dialog', 'Dialog action']);
    assert.deepEqual(names('#missing'), []);
    assert.deepEqual(domApi.capture({ view, maxDepth: 0 }).entries.map(entry => entry.name), ['Scoped dialog']);
  });

  test(`${view} isolated snapshots retain dialog scroll controls and page-wide challenge detection`, () => {
    const document = page('<main><p>Visible captcha</p><div hidden>Hidden captcha</div>' +
      '<div role="dialog" aria-label="Details"><div id="content" aria-label="Detail viewport" style="overflow-y:auto">' +
      '<p>Detail text</p><button>Continue</button></div></div></main>');
    Object.defineProperties(document.querySelector('#content'), { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
    const snapshot = domApi.capture({ view });
    assert.ok(snapshot.entries.some(entry => entry.name === 'Detail viewport' && entry.id && entry.scroll));
    assert.ok(snapshot.entries.some(entry => entry.name === 'Continue' && entry.id));
    assert.ok(snapshot.entries.some(entry => entry.text === 'Detail text' || entry.context?.includes('Detail text')));
    assert.doesNotMatch(JSON.stringify(snapshot.entries), /captcha/i);
    assert.equal(snapshot.challengeVisible, true);
    document.querySelector('main > p').textContent = 'Background text';
    assert.equal(domApi.capture({ view }).challengeVisible, false);
  });
}

test('the browser DOM IIFE isolates dialogs while full retains the background', () => {
  const dom = new JSDOM('<main><p>Background text</p><button>Background action</button>' +
    '<div role="dialog" aria-label="Notice"><p>Dialog text</p><button>Acknowledge</button></div></main>',
    { url: 'https://example.com/task', runScripts: 'outside-only' });
  const { window } = dom;
  window.Element.prototype.getClientRects = () => [{ width: 100, height: 30 }];
  try {
    runInContext(readFileSync(require.resolve('@joyally/agent-browser-extension/iife/dom.js'), 'utf8'), dom.getInternalVMContext());
    for (const view of ['interactive', 'compact']) {
      const entries = window.KokoBrowserDom.capture({ view }).entries;
      assert.deepEqual(Array.from(entries.filter(entry => entry.id), entry => entry.name), ['Acknowledge']);
      assert.equal(entries.filter(entry => entry.role === 'dialog').length, 1);
      assert.doesNotMatch(JSON.stringify(entries), /Background text|Background action/);
    }
    const full = window.KokoBrowserDom.capture({ view: 'full' }).entries;
    assert.ok(full.some(entry => entry.name === 'Background action'));
    assert.ok(full.some(entry => entry.text === 'Background text'));
  } finally {
    window.close();
  }
});

test('a pointer-styled label inside a native button is not exposed as a second control', () => {
  page('<button class="confirm" style="cursor:pointer"><span style="cursor:pointer">确 认</span></button>');
  const controls = domApi.capture().entries.filter(entry => entry.id);
  assert.equal(controls.length, 1);
  assert.equal(controls[0].role, 'button');
  assert.equal(String(controls[0].name).replace(/\s+/g, ''), '确认');
});

test('a generic business card also binds a repeated action to nearby text', () => {
  const document = page('<div><span>Order A</span><button>Process</button></div>' +
    '<div><span>Order B</span><button>Process</button></div>');
  const snapshot = domApi.capture();
  const button = document.querySelector('button');
  const entry = snapshot.entries.find(item => item.role === 'button');
  document.querySelectorAll('div')[1].append(button);
  assert.throws(() => domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {}), /context changed/);
});

test('same-name buttons swapped between cards in one section reject the old ref', () => {
  const document = page('<section><div>Order A <button>Process</button></div><div>Order B <button>Process</button></div></section>');
  const snapshot = domApi.capture();
  const [first, second] = document.querySelectorAll('button');
  const entry = snapshot.entries.find(item => item.role === 'button');
  let clicks = 0;
  first.addEventListener('click', () => clicks++);
  const [a, b] = document.querySelectorAll('section > div');
  a.append(second);
  b.append(first);
  assert.throws(() => domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {}), /context changed/);
  assert.equal(clicks, 0);
});

test('a countdown change does not invalidate an otherwise unchanged control', () => {
  const document = page('<section><span>0:05</span><button>Query</button></section>');
  const snapshot = domApi.capture();
  const entry = snapshot.entries.find(item => item.role === 'button');
  document.querySelector('span').textContent = '0:04';
  let clicks = 0;
  document.querySelector('button').addEventListener('click', () => clicks++);
  assert.equal(domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {}).success, true);
  assert.equal(clicks, 1);
});

test('reusing one card for another business identity invalidates a ref', () => {
  const document = page('<section><div><span>Order A</span><button>Process</button></div></section>');
  const snapshot = domApi.capture();
  const entry = snapshot.entries.find(item => item.role === 'button');
  document.querySelector('span').textContent = 'Order B';
  assert.throws(() => domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {}), /context changed/);
});

test('long pages can be observed by scope or interactive view without CDP', () => {
  page('<main>' + Array.from({ length: 3001 }, (_, i) => `<p>Status ${i}</p>`).join('') +
    '<section id="task"><span>Order A</span><button>Process</button></section></main>');
  assert.throws(() => domApi.capture(), /snapshot limit exceeded/);
  const scoped = domApi.capture({ scope: '#task' });
  assert.ok(scoped.entries.some(entry => entry.name === 'Process'));
  const interactive = domApi.capture({ view: 'interactive' });
  assert.ok(interactive.entries.some(entry => entry.name === 'Process' && /Order A/.test(entry.context)));
  assert.ok(interactive.entries.length < 100);
  const compact = domApi.capture({ view: 'compact' });
  assert.ok(compact.entries.some(entry => entry.name === 'Process'));
  assert.ok(compact.entries.some(entry => entry.text === 'Order A'));
  assert.ok(compact.entries.length < 100);
});

test('invalid snapshot scopes fail with stable CSS guidance', () => {
  page('<main><button>Process</button></main>');
  for (const scope of ['« ‹ 2027年3月', '[ref=@e48]', '@e21']) {
    assert.throws(() => domApi.capture({ scope }), error => {
      assert.equal(error.name, 'Error');
      assert.equal(error.message, 'Snapshot scope must be a valid CSS selector.');
      return true;
    });
  }
});

test('hidden validation templates do not block automation, visible challenges do in every view', () => {
  const document = page('<script>captcha()</script><div hidden>验证码</div><div style="display:none">短信验证</div><button>Continue</button>');
  for (const view of ['full', 'compact', 'interactive']) assert.equal(domApi.capture({ view }).challengeVisible, false);
  document.body.insertAdjacentHTML('beforeend', '<p>请输入验证码</p>');
  for (const view of ['full', 'compact', 'interactive']) {
    assert.equal(domApi.capture({ view }).challengeVisible, true);
    assert.equal(domApi.capture({ view, scope: 'button' }).challengeVisible, true);
  }
});

test('readonly fields and disabled fieldsets cannot be mutated', () => {
  const document = page('<input aria-label="Reference" readonly value="original"><fieldset disabled><legend><button>Help</button></legend><button>Submit</button></fieldset>');
  let snapshot = domApi.capture();
  const field = snapshot.entries.find(e => e.name === 'Reference');
  assert.throws(() => domApi.act({ ...field, token: snapshot.token, url: snapshot.url }, 'type', { text: 'changed', clear: true }), /read-only/);
  assert.equal(document.querySelector('input').value, 'original');
  snapshot = domApi.capture();
  assert.equal(snapshot.entries.find(e => e.name === 'Submit').disabled, true);
  assert.equal(snapshot.entries.find(e => e.name === 'Help' && e.role === 'button').disabled, false);
});

test('selects reject ambiguous labels and disabled optgroups, while index chooses duplicate values exactly', () => {
  const document = page('<select aria-label="Route"><option value="a">Same</option><option value="a">Same</option><optgroup disabled><option value="b">Blocked</option></optgroup></select>');
  function select(input) {
    const snapshot = domApi.capture();
    const entry = snapshot.entries.find(e => e.role === 'combobox');
    return domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'select', input);
  }
  assert.throws(() => select({ label: 'Same' }), /ambiguous/);
  assert.throws(() => select({ value: 'b' }), /unavailable/);
  assert.throws(() => select({}), /exactly one/);
  assert.throws(() => select({ index: -1 }), /exactly one/);
  select({ index: 1 });
  assert.equal(document.querySelector('select').selectedIndex, 1);
});


test('pointer date cells expose a full-date ref in every snapshot view', () => {
  for (const view of ['full', 'interactive', 'compact']) {
    const document = page('<table><tr><td title="2027年3月17日" style="cursor:pointer"><div>17</div></td>' +
      '<td title="2027年4月17日" style="cursor:pointer">17</td><td>18</td></tr></table>');
    const snapshot = domApi.capture({ view });
    const entry = snapshot.entries.find(item => item.name === '2027年3月17日');
    assert.ok(entry?.id);
    assert.equal(entry.role, 'clickable');
    assert.ok(snapshot.entries.some(item => item.name === '2027年4月17日' && item.id));
    assert.equal(snapshot.entries.some(item => item.role === 'cell' && item.id), false);
    let clicks = 0;
    document.querySelector('td').addEventListener('click', () => clicks++);
    domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {});
    assert.equal(clicks, 1);
  }
});

test('ARIA date grid cells stay actionable when the site leaves the cursor at auto', () => {
  for (const view of ['full', 'interactive', 'compact']) {
    const document = page('<table role="grid"><tr role="row"><td role="gridcell" title="2027-03-17" class="calendar-cell"><div>17</div></td>' +
      '<td role="gridcell" title="2027-03-18" aria-disabled="true"><div>18</div></td></tr></table>');
    const snapshot = domApi.capture({ view });
    const day = snapshot.entries.find(entry => entry.id && entry.name === '2027-03-17');
    assert.ok(day?.id, view);
    assert.equal(day.role, 'clickable');
    let clicks = 0;
    document.querySelector('[title="2027-03-17"]').addEventListener('click', () => clicks++);
    domApi.act({ ...day, token: snapshot.token, url: snapshot.url }, 'click', {});
    assert.equal(clicks, 1);

    const refreshed = domApi.capture({ view });
    const disabled = refreshed.entries.find(entry => entry.id && entry.name === '2027-03-18');
    assert.equal(disabled?.disabled, true);
    assert.throws(() => domApi.act({ ...disabled, token: refreshed.token, url: refreshed.url }, 'click', {}), /disabled/);
  }
});

test('date refs reject a changed full-date title before clicking', () => {
  const document = page('<table><tr><td title="2027-03-17" style="cursor:pointer">17</td></tr></table>');
  const snapshot = domApi.capture();
  const entry = snapshot.entries.find(item => item.name === '2027-03-17');
  assert.ok(entry?.id);
  document.querySelector('td').title = '2027-04-17';
  assert.throws(() => domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {}), /semantics changed/);
});

test('pointer grid cells preserve explicit names, disabled state and hidden filtering', () => {
  page('<div role="grid"><div role="gridcell" title="2027-03-17" style="cursor:pointer" aria-disabled="true">17</div>' +
    '<div role="gridcell" title="2027-03-18" style="cursor:pointer" aria-label="Preferred date">18</div>' +
    '<div role="gridcell" title="2027-03-19" style="cursor:pointer" hidden>19</div></div>');
  const snapshot = domApi.capture();
  const entry = snapshot.entries.find(item => item.name === '2027-03-17');
  assert.ok(entry?.id);
  assert.equal(entry.disabled, true);
  assert.throws(() => domApi.act({ ...entry, token: snapshot.token, url: snapshot.url }, 'click', {}), /disabled/);
  assert.ok(snapshot.entries.some(item => item.name === 'Preferred date'));
  assert.equal(snapshot.entries.some(item => item.name === '2027-03-19'), false);
});


test('a pointer day inside a plain date cell inherits its full-date title', () => {
  for (const view of ['full', 'interactive', 'compact']) {
    const document = page('<table><tr><td title="2027年3月17日"><div style="cursor:pointer">17</div></td>' +
      '<td title="2027年4月17日"><div style="cursor:pointer">17</div></td></tr></table>');
    const snapshot = domApi.capture({ view });
    const day = snapshot.entries.find(entry => entry.id && entry.name === '2027年3月17日');
    assert.ok(day?.id, view);
    assert.ok(snapshot.entries.some(entry => entry.id && entry.name === '2027年4月17日'));
    let clicks = 0;
    document.querySelector('td > div').addEventListener('click', () => clicks++);
    domApi.act({ ...day, token: snapshot.token, url: snapshot.url }, 'click', {});
    assert.equal(clicks, 1);
  }
});

test('a child day ref rejects a changed ancestor date even when day text stays the same', () => {
  const document = page('<table><tr><td title="2027-03-17"><div style="cursor:pointer">17</div></td></tr></table>');
  const snapshot = domApi.capture();
  const day = snapshot.entries.find(entry => entry.id && entry.name === '2027-03-17');
  assert.ok(day?.id);
  document.querySelector('td').title = '2027-04-17';
  let clicks = 0;
  document.querySelector('div').addEventListener('click', () => clicks++);
  assert.throws(() => domApi.act({ ...day, token: snapshot.token, url: snapshot.url }, 'click', {}), /semantics changed/);
  assert.equal(clicks, 0);
});

test('calendar naming preserves native buttons, explicit names and non-date cells', () => {
  const document = page('<table><tr><td title="2027-03-17"><button aria-label="Choose departure">17</button></td>' +
    '<td title="2027-03-18" style="cursor:pointer" aria-labelledby="label">18</td>' +
    '<td title="Price" style="cursor:pointer">19</td>' +
    '<td title="2027-03-20" style="cursor:pointer">Special offer</td></tr></table><span id="label">Choose return</span>');
  // jsdom has no layout-derived innerText; emulate the rendered text for pointer controls.
  for (const element of document.querySelectorAll('td')) Object.defineProperty(element, 'innerText', { get() { return this.textContent; } });
  const snapshot = domApi.capture();
  assert.ok(snapshot.entries.some(entry => entry.role === 'button' && entry.name === 'Choose departure'));
  assert.ok(snapshot.entries.some(entry => entry.id && entry.name === 'Choose return'));
  assert.ok(snapshot.entries.some(entry => entry.id && entry.name === '19'));
  assert.ok(snapshot.entries.some(entry => entry.id && entry.name === 'Special offer'));
  assert.equal(snapshot.entries.some(entry => entry.id && entry.name === '2027-03-20'), false);
});
