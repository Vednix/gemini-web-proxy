import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { PAGE_INTERCEPTOR_SCRIPT } from '../src/lib/browser-engine.mjs';

// A minimal XMLHttpRequest whose page code (like Gemini's WebChannel) reads responseText inside
// its own readystatechange handler and aborts the long poll once it has a complete frame.
function makeWindow() {
  class FakeXHR {
    constructor() {
      this.listeners = {};
      this.readyState = 0;
      this.status = 0;
      this._text = '';
    }
    open(method, url) {
      this.url = url;
      this.readyState = 1;
    }
    send() {}
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
    dispatch(type) {
      if (type === 'readystatechange' && this.onreadystatechange) this.onreadystatechange();
      for (const fn of this.listeners[type] || []) fn();
    }
    abort() {
      this._text = '';
      this.readyState = 4;
      this.dispatch('readystatechange');
      this.dispatch('loadend');
    }
  }
  Object.defineProperty(FakeXHR.prototype, 'responseText', {
    configurable: true,
    get() {
      return this._text;
    },
  });
  const events = [];
  const window = { XMLHttpRequest: FakeXHR, __geminiChunk: (s) => events.push(JSON.parse(s)) };
  window.window = window;
  vm.runInNewContext(PAGE_INTERCEPTOR_SCRIPT, window);
  return { window, events };
}

test('the reply is captured even when the page aborts the poll inside its own handler', () => {
  const { window, events } = makeWindow();
  const xhr = new window.XMLHttpRequest();
  xhr.open('GET', 'https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream?RID=rpc');
  xhr.onreadystatechange = () => {
    const text = xhr.responseText; // the page reads first...
    if (text.endsWith(']]]')) xhr.abort(); // ...and aborts once the frame is complete
  };
  xhr.send();
  xhr.status = 200;
  xhr.readyState = 3;
  xhr._text = '20\n[[1,["part one';
  xhr.dispatch('readystatechange');
  xhr._text += ' and two"]]]';
  xhr.dispatch('readystatechange');

  const chunks = events.filter((e) => e.kind === 'chunk').map((e) => e.chunk).join('');
  assert.equal(chunks, '20\n[[1,["part one and two"]]]');
  const ends = events.filter((e) => e.kind === 'end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].aborted, true, 'a poll the page closed is not the end of the reply');
  assert.equal(new Set(events.map((e) => e.sid)).size, 1);
});
