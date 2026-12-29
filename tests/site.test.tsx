// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Site } from '../src/ui/Site'

const DARK = '(prefers-color-scheme: dark)'
const COMPACT = '(max-width: 1000px)'
const matching = new Set<string>()
const listeners = new Map<string, Set<() => void>>()

function setMedia(query: string, matches: boolean) {
  if (matches) matching.add(query)
  else matching.delete(query)
  act(() => listeners.get(query)?.forEach((listener) => listener()))
}

let root: Root | undefined

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return matching.has(query)
    },
    addEventListener: (_: string, listener: () => void) => {
      if (!listeners.has(query)) listeners.set(query, new Set())
      listeners.get(query)!.add(listener)
    },
    removeEventListener: (_: string, listener: () => void) => listeners.get(query)?.delete(listener),
  }))
  matching.clear()
  listeners.clear()
  delete document.documentElement.dataset.theme
  document.body.innerHTML = '<div id="root"></div>'
})

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.unstubAllGlobals()
})

function render() {
  act(() => {
    root = createRoot(document.getElementById('root')!)
    root.render(<Site />)
  })
}

const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!
const click = (element: HTMLElement) => act(() => element.click())
const headerOrder = () => [...find('header').children].map((child) => child.id || child.className)
const menuOpen = () => find('#menu').getAttribute('aria-expanded') === 'true'
const dispatch = (target: EventTarget, event: Event) => act(() => void target.dispatchEvent(event))

describe('header', () => {
  it('keeps the DOM order, and so the tab order, equal to the visual order', () => {
    render()
    expect(headerOrder()).toEqual(['brand', 'nav', 'tools'])
    setMedia(COMPACT, true)
    expect(headerOrder()).toEqual(['brand', 'tools', 'nav'])
  })

  it('closes the menu on an outside tap, which Safari reports without any blur', () => {
    setMedia(COMPACT, true)
    render()
    click(find('#menu'))
    dispatch(find('#nav a'), new Event('pointerdown', { bubbles: true }))
    expect(menuOpen()).toBe(true)
    dispatch(find('h1'), new Event('pointerdown', { bubbles: true }))
    expect(menuOpen()).toBe(false)
  })

  it('closes the menu on Escape even when focus is outside the header', () => {
    setMedia(COMPACT, true)
    render()
    click(find('#menu'))
    dispatch(document.body, new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(menuOpen()).toBe(false)
    expect(document.activeElement).toBe(find('#menu'))
  })

  it('closes the menu when focus leaves the header, not when it is only lost', () => {
    setMedia(COMPACT, true)
    render()
    click(find('#menu'))
    act(() => find('#menu').focus())
    act(() => find('#menu').blur())
    expect(menuOpen()).toBe(true)
    act(() => find('#menu').focus())
    act(() => find('.hero .button').focus())
    expect(menuOpen()).toBe(false)
  })

  it('closes the menu when the window widens past the collapsed layout', () => {
    setMedia(COMPACT, true)
    render()
    click(find('#menu'))
    setMedia(COMPACT, false)
    expect(menuOpen()).toBe(false)
    setMedia(COMPACT, true)
    expect(menuOpen()).toBe(false)
  })

  it('subscribes to each media query once, however often the header renders', () => {
    const added = vi.fn()
    const matchMedia = window.matchMedia
    vi.stubGlobal('matchMedia', (query: string) => {
      const media = matchMedia(query)
      return {
        get matches() {
          return media.matches
        },
        addEventListener: (type: string, listener: () => void) => {
          added(query)
          media.addEventListener(type, listener)
        },
        removeEventListener: media.removeEventListener,
      }
    })
    setMedia(COMPACT, true)
    render()
    click(find('#menu'))
    click(find('.tools [lang]'))
    expect(added.mock.calls.flat().sort()).toEqual([COMPACT, DARK].sort())
  })

  it('follows the system color scheme until the theme button is used', () => {
    render()
    const theme = () => find('.tools button:nth-of-type(2)')
    expect(document.documentElement.dataset.theme).toBeUndefined()
    setMedia(DARK, true)
    expect(theme().getAttribute('aria-label')).toBe('Mode clair')
    expect(document.documentElement.dataset.theme).toBeUndefined()
    click(theme())
    expect(document.documentElement.dataset.theme).toBe('light')
    setMedia(DARK, false)
    setMedia(DARK, true)
    expect(theme().getAttribute('aria-label')).toBe('Mode sombre')
  })
})

describe('content', () => {
  const copy = () =>
    [
      document.title,
      document.body.textContent,
      ...[...document.querySelectorAll('[aria-label], [title]')].flatMap((element) => [
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
      ]),
    ].join('\n')

  it('switches language without em dashes in either one', () => {
    render()
    expect(document.documentElement.lang).toBe('fr')
    expect(copy()).not.toContain('—')
    click(find('.tools [lang]'))
    expect(document.documentElement.lang).toBe('en')
    expect(find('h1').textContent).toContain('Your Linky usage')
    expect(copy()).not.toContain('—')
    expect(readFileSync('index.html', 'utf8')).not.toContain('—')
  })

  it('switches period and says the trend direction in words', () => {
    render()
    const change = () => find('.change').textContent
    expect(change()).toBe('En baisse de 12 %')
    const week = find('.periods button:nth-of-type(2)')
    click(week)
    expect(week.getAttribute('aria-pressed')).toBe('true')
    expect(change()).toBe('En baisse de 8 %')
    click(find('.tools [lang]'))
    expect(change()).toBe('Down 8 %')
  })

  it('only styles hover where a pointer can hover', () => {
    const css = readFileSync('src/ui/styles.css', 'utf8')
    const ungated = css.replace(/@media \(hover: hover\)[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '')
    expect(ungated).not.toBe(css)
    expect(ungated).not.toContain(':hover')
  })
})

describe('routing', () => {
  it.each([
    ['/', true],
    ['/dashboard', false],
  ])('renders %s with the public site: %s', async (path, isSite) => {
    history.replaceState(null, '', path)
    vi.resetModules()
    await act(async () => void (await import('../src/ui/main')))
    expect(document.querySelector('.preview') !== null).toBe(isSite)
    expect(document.querySelector('.placeholder') !== null).toBe(!isSite)
  })
})
