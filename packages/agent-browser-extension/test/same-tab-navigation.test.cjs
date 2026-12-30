const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

const source = readFileSync(require.resolve('@joyally/agent-browser-extension/iife/navigation.js'), 'utf8');

function fixture() {
  const listeners = new Map();
  let realOpens = 0;
  const context = {
    URL,
    location: { href: 'https://example.com/current' },
    window: { open: () => { realOpens++; } },
    document: {
      addEventListener: (name, handler) => listeners.set(name, handler),
      removeEventListener: name => listeners.delete(name),
      querySelectorAll: () => []
    }
  };
  runInNewContext(source, context);
  // Chrome serializes func without its module closure.
  const call = (name, ...args) => runInNewContext(`(${context.KokoSameTabNavigation[name].toString()})`, context)(...args);
  return { context, listeners, call, realOpens: () => realOpens };
}

test('captures window.open and restores it after a same-tab click', () => {
  const { context, call, realOpens } = fixture();
  const originalOpen = context.window.open;
  call('startSameTabClick');
  context.window.open('/next', '_blank');
  assert.equal(realOpens(), 0);
  assert.equal(call('finishSameTabClick').requestedUrl, 'https://example.com/next');
  assert.equal(context.window.open, originalOpen);
  assert.equal(context.window.__kokoSameTabClick, undefined);
});

test('forces clicked links and submitted forms into the current tab', () => {
  const { listeners, call } = fixture();
  const link = { target: '_blank' };
  const form = { target: '_blank' };
  call('startSameTabClick');
  listeners.get('click')({ type: 'click', target: { closest: () => link } });
  listeners.get('submit')({ type: 'submit', target: form });
  assert.equal(link.target, '_self');
  assert.equal(form.target, '_self');
  call('finishSameTabClick');
  assert.equal(link.target, '_blank');
  assert.equal(form.target, '_blank');
});

test('marked click executes the selected element only', () => {
  const { context, call } = fixture();
  let clicked = 0;
  let removedAttribute = null;
  const element = { isConnected: true, getAttribute: () => 'bound-row',
    closest: () => null, click: () => { clicked++; }, removeAttribute: name => { removedAttribute = name; } };
  context.document.querySelectorAll = selector => {
    assert.equal(selector, '[data-koko-click-marker]');
    return [element];
  };
  assert.equal(call('clickMarkedElement', 'bound-row').success, true);
  assert.equal(clicked, 1);
  assert.equal(removedAttribute, 'data-koko-click-marker');
  assert.throws(() => call('clickMarkedElement', 'other-row'), /changed/);
});

test('the extension package exposes the same navigation functions to module consumers', () => {
  const navigation = require('@joyally/agent-browser-extension/navigation');
  assert.equal(typeof navigation.startSameTabClick, 'function');
  assert.equal(typeof navigation.finishSameTabClick, 'function');
  assert.equal(typeof navigation.clickMarkedElement, 'function');
});
