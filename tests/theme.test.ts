import { build, type Rolldown } from 'vite'
import { describe, expect, it } from 'vitest'

// The build lowers light-dark() to custom properties that only selectors in the stylesheet can
// switch, so the theme button has to be checked against the compiled CSS, not the source.
describe('built stylesheet', () => {
  it('lets the theme button override the system color scheme both ways', async () => {
    const result = await build({ logLevel: 'silent', build: { write: false } })
    const [{ output }] = [result].flat() as Rolldown.RolldownOutput[]
    const css = output
      .flatMap((file) =>
        file.type === 'asset' && file.fileName.endsWith('.css') ? [String(file.source)] : [],
      )
      .join('')
    const rule = (theme: string) =>
      css.match(new RegExp(`:root\\[data-theme=${theme}\\]\\{([^}]*)\\}`))?.[1].split(';')

    expect(rule('light')).toEqual(
      expect.arrayContaining(['--lightningcss-light:initial', '--lightningcss-dark: ']),
    )
    expect(rule('dark')).toEqual(
      expect.arrayContaining(['--lightningcss-light: ', '--lightningcss-dark:initial']),
    )
  }, 30_000)
})
