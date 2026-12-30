import { describe, expect, it } from 'vitest';
import { planFastTask, siteSearchBase } from '../src/main/engine/fastpath';

describe('fast path: site searches and maps', () => {
  it('maps site names to their search result pages', () => {
    expect(siteSearchBase('YouTube')).toBe('https://www.youtube.com/results?search_query=');
    expect(siteSearchBase('google  maps')).toBe('https://www.google.com/maps/search/?api=1&query=');
    expect(siteSearchBase('unknown')).toBeNull();
  });

  it('plans site-scoped searches without falling back to a generic web search', () => {
    expect(planFastTask('Search YouTube for lofi beats')).toEqual([
      { name: 'open', args: { target: 'https://www.youtube.com/results?search_query=lofi%20beats' } },
    ]);
    expect(planFastTask('search for cats on youtube')).toEqual([
      { name: 'open', args: { target: 'https://www.youtube.com/results?search_query=cats' } },
    ]);
    expect(planFastTask('amazon search for usb c cable')).toEqual([
      { name: 'open', args: { target: 'https://www.amazon.com/s?k=usb%20c%20cable' } },
    ]);
    expect(planFastTask('search wikipedia for Alan Turing.')).toEqual([
      { name: 'open', args: { target: 'https://en.wikipedia.org/w/index.php?search=Alan%20Turing' } },
    ]);
    expect(planFastTask('search github for vite')).toEqual([
      { name: 'open', args: { target: 'https://github.com/search?q=vite' } },
    ]);
    expect(planFastTask('search reddit for mechanical keyboards')).toEqual([
      { name: 'open', args: { target: 'https://www.reddit.com/search/?q=mechanical%20keyboards' } },
    ]);
  });

  it('plans directions and map lookups', () => {
    expect(planFastTask('Directions to 1600 Amphitheatre Parkway')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/maps/search/?api=1&query=1600%20Amphitheatre%20Parkway' } },
    ]);
    expect(planFastTask('google maps for coffee near me')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/maps/search/?api=1&query=coffee%20near%20me' } },
    ]);
    expect(planFastTask('map of Paris')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/maps/search/?api=1&query=Paris' } },
    ]);
    expect(planFastTask('directions to Rome and then click the first link')).toBeNull();
  });

  it('rejects messy site searches', () => {
    expect(planFastTask('search youtube for a/b')).toBeNull();
    expect(planFastTask('search youtube for https://example.com')).toBeNull();
    expect(planFastTask('search amazon for x')).toBeNull();
    expect(planFastTask('search youtube for cats and then click the first video')).toBeNull();
    expect(planFastTask('maps')).toBeNull();
  });
});

describe('fast path: shortcuts, repeats and waits', () => {
  it('plans common editing and browser shortcuts as local key presses', () => {
    expect(planFastTask('save')).toEqual([{ name: 'key', args: { combo: 'ctrl+s' } }]);
    expect(planFastTask('Save the document')).toEqual([{ name: 'key', args: { combo: 'ctrl+s' } }]);
    // Ambiguous "save the file" tasks still go to the agent, which can locate the right file/window.
    expect(planFastTask('Save the file')).toBeNull();
    expect(planFastTask('copy')).toEqual([{ name: 'key', args: { combo: 'ctrl+c' } }]);
    expect(planFastTask('paste')).toEqual([{ name: 'key', args: { combo: 'ctrl+v' } }]);
    expect(planFastTask('select all')).toEqual([{ name: 'key', args: { combo: 'ctrl+a' } }]);
    expect(planFastTask('undo')).toEqual([{ name: 'key', args: { combo: 'ctrl+z' } }]);
    expect(planFastTask('refresh the page')).toEqual([{ name: 'key', args: { combo: 'f5' } }]);
    expect(planFastTask('open a new tab')).toEqual([{ name: 'key', args: { combo: 'ctrl+t' } }]);
    expect(planFastTask('close the tab')).toEqual([{ name: 'key', args: { combo: 'ctrl+w' } }]);
    expect(planFastTask('next window')).toEqual([{ name: 'key', args: { combo: 'alt+tab' } }]);
    expect(planFastTask('close this window')).toEqual([{ name: 'key', args: { combo: 'alt+f4' } }]);
    expect(planFastTask('go back')).toEqual([{ name: 'key', args: { combo: 'alt+left' } }]);
    // Still an ordinary typed sentence, not a shortcut.
    expect(planFastTask('say save')).toEqual([{ name: 'type', args: { text: 'save' } }]);
  });

  it('plans multi-step shortcut sequences', () => {
    expect(planFastTask('select all and copy')).toEqual([
      { name: 'key', args: { combo: 'ctrl+a' } },
      { name: 'key', args: { combo: 'ctrl+c' } },
    ]);
  });

  it('supports repeated key presses without AI', () => {
    expect(planFastTask('press down 3 times')).toEqual([{ name: 'key', args: { combo: 'down', repeat: 3 } }]);
    expect(planFastTask('tap tab twice')).toEqual([{ name: 'key', args: { combo: 'tab', repeat: 2 } }]);
    expect(planFastTask('press ctrl+s')).toEqual([{ name: 'key', args: { combo: 'ctrl+s' } }]);
    expect(planFastTask('press down once')).toBeNull();
    expect(planFastTask('press notakey 3 times')).toBeNull();
  });

  it('accepts "wait for" durations and decimals', () => {
    expect(planFastTask('wait for 2 seconds')).toEqual([{ name: 'wait', args: { ms: 2000 } }]);
    expect(planFastTask('wait 1.5s')).toEqual([{ name: 'wait', args: { ms: 1500 } }]);
    expect(planFastTask('wait')).toEqual([{ name: 'wait', args: { ms: 800 } }]);
    expect(planFastTask('wait 10 seconds')).toEqual([{ name: 'wait', args: { ms: 3000 } }]);
  });

  it('keeps rejecting tasks that need the AI agent', () => {
    expect(planFastTask('Open Microsoft Paint and draw a circle.')).toBeNull();
    expect(planFastTask('start a new document')).toBeNull();
    expect(planFastTask('open the file in notepad')).toBeNull();
    expect(planFastTask('send an email to Bob and say hello')).toBeNull();
    expect(planFastTask('Explain this screen')).toBeNull();
    expect(planFastTask('')).toBeNull();
  });
});
