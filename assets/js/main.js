// Application shell: navigation, preferences and tool mounting.

import { h, clear, icon } from './core/dom.js';
import { t, languages } from './core/i18n.js';
import { prefs, setPrefs, applyPrefs, onPrefsChange, THEMES, THEME_BY_ID, SIZES } from './core/prefs.js';
import { APP_VERSION } from './core/version.js';
import { initUpdates, refreshUpdateBanner } from './core/update.js';

import { createImages } from './tools/images.js';
import { createCleaner } from './tools/cleaner.js';
import { createSheets } from './tools/sheets.js';
import { createPsref } from './tools/psref.js';
import { createAbout } from './tools/about.js';

const TOOLS = [
  { id: 'images', label: 'Images', description: 'Trim and convert product photos in bulk, or place one inside a fixed canvas.', icon: 'image', create: createImages },
  { id: 'cleaner', label: 'HTML Cleaner', description: 'Clean and normalize product-description HTML safely.', icon: 'fileText', create: createCleaner },
  { id: 'sheets', label: 'Spreadsheets', description: 'Item codes with prices or stock values, and Dragon exports, as the import expects them.', icon: 'table', create: createSheets },
  { id: 'psref', label: 'PSREF', description: 'Full Lenovo specs for a barcode or model code, or two of them side by side.', icon: 'search', create: createPsref },
  // Rarely needed, so it is not in the side list: a small button in the top bar
  // opens it, and #/about still works.
  { id: 'about', label: 'About', description: 'How each tool works, from start to finish.', icon: 'info', create: createAbout, inNav: false },
];

// Where the six-tool addresses of 3.x land now that there are four. Bookmarks
// and anything the About page linked to keep working. A bookmark to the Smart
// Resizer meant placing rather than optimising, so it says so: the second half
// is handed to the tool as if it were carried state.
const LEGACY_IDS = {
  cropper: ['images', { mode: 'optimise' }],
  resizer: ['images', { mode: 'place' }],
  transformer: ['cleaner', null],
  dragon: ['sheets', null],
  price: ['sheets', null],
};

const DEFAULT_TOOL = 'images';

let current = null;
let aboutButton = null;
let currentId = null;

// Work in progress belonging to tools that are not mounted right now.
//
// A tool is torn down whenever you leave it and rebuilt when you return - and
// again in place when the language changes - so without somewhere to put it,
// anything you had entered would go with it.
//
// Each entry is { live, portable }. `live` is the full state and never leaves
// memory; it can hold things no reload could survive, like a decoded image.
// `portable` is the part a tool says can be written down, which is what crosses
// the reload that applying an update performs.
const stashed = new Map();

// Where that portable half waits while the page reloads. Per tab, and consumed
// on the way back in, so it carries work across exactly one reload.
const CARRY_KEY = 'asset-manager-carry-v1';

const navButtons = new Map();
const content = h('main', { class: 'stack', id: 'tool-panel', tabIndex: -1 });

// ---------------------------------------------------------------------------
// Tool mounting
// ---------------------------------------------------------------------------

/** Record both halves of a tool's state, skipping whichever it does not offer. */
function stash(id, tool) {
  const live = tool.getState?.();
  const portable = tool.getPortableState?.();
  if (live || portable) stashed.set(id, { live, portable });
}

/**
 * Write the portable half of the stash where a reload can find it. Called just
 * before applying an update, which reloads the page.
 *
 * Only what a tool says can be written down: the Smart Resizer's image cannot,
 * so it offers nothing and comes back empty on the other side.
 */
function carryThroughReload() {
  // The mounted tool is still running, so it is not in the stash yet.
  if (current && currentId) stash(currentId, current);

  const carry = {};
  for (const [id, entry] of stashed) {
    if (entry.portable) carry[id] = entry.portable;
  }
  if (!Object.keys(carry).length) return;

  try {
    sessionStorage.setItem(CARRY_KEY, JSON.stringify(carry));
  } catch {
    // Private mode, or more than the quota allows. Carrying work is a courtesy,
    // never a precondition for updating.
  }
}

/** Pick up whatever the reload before this one left, and consume it. */
function restoreCarried() {
  let raw = null;
  try {
    raw = sessionStorage.getItem(CARRY_KEY);
    sessionStorage.removeItem(CARRY_KEY);
  } catch {
    return;
  }
  if (!raw) return;

  try {
    const carry = JSON.parse(raw);
    if (!carry || typeof carry !== 'object') return;

    for (const [id, state] of Object.entries(carry)) {
      // Ignore anything naming a tool this build no longer has.
      if (state && TOOLS.some((tool) => tool.id === id)) {
        stashed.set(id, { live: state, portable: state });
      }
    }
  } catch {
    // Corrupt entry; start clean rather than fail to boot.
  }
}

/** The tool a hash names, and whatever that address implies about its state. */
function routeFromHash() {
  const id = window.location.hash.replace(/^#\/?/, '');
  if (TOOLS.some((tool) => tool.id === id)) return { id, hint: null };
  const [legacyId, hint] = LEGACY_IDS[id] ?? [DEFAULT_TOOL, null];
  return { id: legacyId, hint };
}

function mount(id, { focus = false, force = false, hint = null } = {}) {
  const tool = TOOLS.find((entry) => entry.id === id) || TOOLS[0];

  // Clicking the tool you are already on does nothing. `force` is for a
  // language change, which has to rebuild that very tool; a hint is one of the
  // 3.x addresses asking for a particular mode, which also has to take effect.
  if (!force && !hint && currentId === tool.id && current) return;

  // Take the outgoing tool's work with us before it is destroyed, and give the
  // incoming one whatever it left behind last time.
  if (current && currentId) stash(currentId, current);

  current?.destroy?.();
  const carried = stashed.get(tool.id)?.live ?? null;
  current = tool.create(hint ? { ...carried, ...hint } : carried);
  currentId = tool.id;

  clear(content).append(current.el);
  document.title = `${t(tool.label)} — Asset Manager`;

  for (const [key, button] of navButtons) {
    if (key === tool.id) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (tool.id === 'about') aboutButton?.setAttribute('aria-current', 'page');
  else aboutButton?.removeAttribute('aria-current');

  // Focus moves for screen-reader and keyboard users, but `preventScroll` is
  // essential: focusing the panel otherwise scrolls it to the top of the
  // viewport, hiding the tool heading underneath the sticky header.
  if (focus) {
    content.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

/**
 * Re-create the running tool after a language change, so the new strings take
 * effect. The stash carries the work across, exactly as it does for navigation.
 */
function remount() {
  mount(currentId || DEFAULT_TOOL, { force: true });
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function buildNav() {
  const nav = h('nav', { class: 'nav', 'aria-label': t('Application navigation') },
    h('div', { class: 'nav__label' }, t('Asset tools')));

  for (const tool of TOOLS) {
    if (tool.inNav === false) continue;
    const button = h('button', {
      type: 'button',
      class: 'nav__item',
      onClick: () => { window.location.hash = `#/${tool.id}`; },
    },
      icon(tool.icon, 16),
      h('span', { class: 'nav__text' },
        h('span', null, t(tool.label)),
        h('span', { class: 'nav__desc' }, t(tool.description))));

    navButtons.set(tool.id, button);
    nav.append(button);
  }

  return nav;
}

// ---------------------------------------------------------------------------
// Preferences popover
// ---------------------------------------------------------------------------

function buildPrefs() {
  let open = false;

  const panel = h('div', { class: 'pop__panel', role: 'dialog', 'aria-label': t('Preferences') });
  panel.hidden = true;

  const toggle = h('button', {
    type: 'button',
    class: 'btn btn--icon',
    'aria-label': t('Preferences'),
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    onClick: () => setOpen(!open),
  }, icon('settings', 18));

  const root = h('div', { class: 'pop' }, toggle, panel);

  function setOpen(value) {
    open = value;
    panel.hidden = !value;
    toggle.setAttribute('aria-expanded', String(value));
    if (value) render();
  }

  function chip(label, active, onClick, title) {
    return h('button', {
      type: 'button', class: 'chip', 'aria-pressed': String(active),
      title: title || label, onClick,
    }, label);
  }

  // The accent row's changing parts, kept so dragging the colour picker can
  // update them without rebuilding the panel. Rebuilding it replaced the
  // <input type="color"> under the open picker, which closed the picker after
  // the very first colour it reported.
  let accentInput = null;
  let accentCode = null;
  let accentReset = null;

  function currentAccent() {
    const theme = THEME_BY_ID[prefs.theme] || THEME_BY_ID.dark;
    return prefs.accent || theme.vars['--accent-main'];
  }

  function syncAccentRow() {
    const accent = currentAccent();
    if (accentInput.value !== accent) accentInput.value = accent;
    accentCode.textContent = accent;
    accentReset.hidden = !prefs.accent;
  }

  function render() {
    const accent = currentAccent();
    accentInput = h('input', {
      type: 'color', value: accent, 'aria-label': t('Accent colour'),
      onInput: (event) => setPrefs({ accent: event.target.value }),
    });
    accentCode = h('code', null, accent);
    accentReset = h('button', { type: 'button', class: 'link-btn', onClick: () => setPrefs({ accent: null }) }, t('Reset'));
    accentReset.hidden = !prefs.accent;

    clear(panel).append(
      h('section', { class: 'pop__section' },
        h('h3', null, t('Language')),
        h('div', { class: 'grid-2' },
          ...languages().map((language) => chip(
            language.name,
            prefs.lang === language.code,
            () => setPrefs({ lang: language.code }),
          )))),

      h('section', { class: 'pop__section' },
        h('h3', null, t('Theme')),
        h('div', { class: 'grid-3' }, ...THEMES.map((entry) => h('button', {
          type: 'button', class: 'swatch',
          'aria-pressed': String(prefs.theme === entry.id),
          title: t(entry.label), 'aria-label': t(entry.label),
          onClick: () => setPrefs({ theme: entry.id }),
        },
          h('span', {
            class: 'swatch__preview', 'aria-hidden': 'true',
            style: {
              background: entry.vars['--bg-base'],
              boxShadow: `inset 0 0 0 1px ${entry.vars['--bg-border']}, inset 0 -6px 0 -2px ${entry.vars['--accent-main']}`,
            },
          }),
          h('span', { class: 'swatch__label' }, t(entry.label))))),
      ),

      h('section', { class: 'pop__section' },
        h('h3', null, t('Text size')),
        h('div', { class: 'grid-4' }, ...SIZES.map((size) =>
          chip(size.short, prefs.fontScale === size.v, () => setPrefs({ fontScale: size.v }), t(size.label))))),

      h('section', { class: 'pop__section' },
        h('h3', null, t('Accent colour')),
        h('div', { class: 'accent-row' },
          accentInput,
          accentCode,
          accentReset)),
    );
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open) setOpen(false);
  });

  document.addEventListener('pointerdown', (event) => {
    if (open && !root.contains(event.target)) setOpen(false);
  });

  return {
    el: root,
    refresh(changed = []) {
      if (!open) return;
      if (accentCode && changed.length === 1 && changed[0] === 'accent') syncAccentRow();
      else render();
    },
  };
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function boot() {
  applyPrefs();

  const prefsPopover = buildPrefs();

  aboutButton = h('button', {
    type: 'button', class: 'btn btn--icon',
    'aria-label': t('About'), title: t('About'),
    onClick: () => { window.location.hash = '#/about'; },
  }, icon('info', 18));

  const shell = h('div', { class: 'shell' },
    h('header', { class: 'topbar' },
      h('div', { class: 'topbar__brand' },
        h('div', { class: 'topbar__mark' }, icon('layers', 18)),
        h('div', null,
          h('div', { class: 'topbar__title' }, 'Asset Manager'),
          h('div', { class: 'topbar__ver' }, `v${APP_VERSION}`))),
      h('div', { class: 'topbar__spacer' }),
      aboutButton,
      prefsPopover.el),

    h('div', { class: 'update-slot', style: { padding: '0 16px' } }),

    h('div', { class: 'layout' }, buildNav(), content),
  );

  document.body.replaceChildren(shell);

  onPrefsChange((changed) => {
    prefsPopover.refresh(changed);
    // Language changes the strings baked into every tool, so rebuild.
    if (changed.includes('lang')) {
      rebuildNavLabels();
      remount();
      // The banner sits outside the tool panel, so remount does not reach it.
      refreshUpdateBanner();
    }
  });

  window.addEventListener('hashchange', () => {
    const route = routeFromHash();
    mount(route.id, { focus: true, hint: route.hint });
  });

  restoreCarried();
  const opening = routeFromHash();
  mount(opening.id, { hint: opening.hint });
  initUpdates({ beforeReload: carryThroughReload });
}

function rebuildNavLabels() {
  for (const [id, button] of navButtons) {
    const tool = TOOLS.find((entry) => entry.id === id);
    if (!tool) continue;
    const [, textWrap] = button.childNodes;
    if (!textWrap) continue;
    textWrap.childNodes[0].textContent = t(tool.label);
    textWrap.childNodes[1].textContent = t(tool.description);
  }
  document.querySelector('.nav')?.setAttribute('aria-label', t('Application navigation'));
  document.querySelector('.nav__label')?.replaceChildren(t('Asset tools'));
  aboutButton?.setAttribute('aria-label', t('About'));
  aboutButton?.setAttribute('title', t('About'));
}

boot();
