import { describe, expect, it } from 'vitest'
import {
  checkBudgets,
  checkIcons,
  checkManifest,
  pngHeader,
  ICON_SIZES,
  scanBundle,
  DATA_COLLECTION_REQUIRED,
  PLACEHOLDER_GECKO_ID,
  type Manifest,
  type ManifestContext,
} from '../lib/extension-policy.ts'

const ctx: ManifestContext = {
  siteMatches: ['https://www.netflix.com/*', 'https://www.youtube.com/*'],
  appOrigins: ['https://watchroom.example'],
  packageVersion: '0.1.0',
  mainWorldScript: 'content-scripts/netflix-main.js',
  detectorScript: 'content-scripts/detect.js',
}

function good(): Manifest {
  return {
    version: '0.1.0',
    minimum_chrome_version: '116',
    permissions: ['storage'],
    host_permissions: ['http://*/*', 'https://*/*'],
    content_scripts: [
      { matches: ['https://watchroom.example/*'], js: ['content-scripts/bridge.js'] },
      {
        matches: ['https://www.netflix.com/*'],
        js: ['content-scripts/netflix-main.js'],
        world: 'MAIN',
      },
      {
        matches: ['https://www.netflix.com/*', 'https://www.youtube.com/*'],
        js: ['content-scripts/player.js'],
      },
      {
        matches: ['http://*/*', 'https://*/*'],
        js: ['content-scripts/detect.js'],
        all_frames: true,
      },
    ],
    browser_specific_settings: {
      gecko: {
        id: PLACEHOLDER_GECKO_ID,
        data_collection_permissions: { required: [...DATA_COLLECTION_REQUIRED] },
      },
    },
  }
}

const player = (m: Manifest) => m.content_scripts![2]!
const detector = (m: Manifest) => m.content_scripts![3]!

describe('checkManifest', () => {
  it('accepts the current shape', () => {
    expect(checkManifest(good(), ctx)).toEqual([])
  })

  it.each<[string, (m: Manifest) => void, RegExp]>([
    ['cookies permission', (m) => m.permissions!.push('cookies'), /permissions must be exactly/],
    ['webRequest', (m) => m.permissions!.push('webRequest'), /permissions must be exactly/],
    ['tabs permission', (m) => m.permissions!.push('tabs'), /permissions must be exactly/],
    ['wider hosts', (m) => (m.host_permissions = ['<all_urls>']), /host_permissions must be/],
    ['file access', (m) => m.host_permissions!.push('file:///*'), /host_permissions must be/],
    ['missing hosts', (m) => delete m.host_permissions, /host_permissions must be/],
    ['detector on all urls', (m) => (detector(m).matches = ['<all_urls>']), /must match exactly/],
    ['detector in the MAIN world', (m) => (detector(m).world = 'MAIN'), /MAIN world/],
    [
      'detector in opaque frames',
      (m) => Object.assign(detector(m), { match_origin_as_fallback: true }),
      /may not use match_origin_as_fallback/,
    ],
    [
      'Firefox updates from elsewhere',
      (m) => Object.assign(m.browser_specific_settings!.gecko!, { update_url: 'https://x.test' }),
      /gecko\.update_url is not allowed/,
    ],
    ['toolbar popup', (m) => (m.action = Object.assign({}, { default_popup: 'a.html' })), /popup/],
    ['developer tools page', (m) => Object.assign(m, { devtools_page: 'a.html' }), /devtools_page/],
    [
      'replaced new tab page',
      (m) => Object.assign(m, { chrome_url_overrides: { newtab: 'a.html' } }),
      /chrome_url_overrides/,
    ],
    ['detector in about:blank', (m) => (detector(m).match_about_blank = true), /about_blank/],
    [
      'another script next to the detector',
      (m) => detector(m).js!.push('content-scripts/player.js'),
      /must be https/,
    ],
    ['all pages for another script', (m) => player(m).matches!.push('https://*/*'), /not a supp/],
    ['optional host permissions', (m) => (m.optional_host_permissions = []), /optional_host/],
    ['optional permissions', (m) => (m.optional_permissions = ['tabs']), /optional_permissions/],
    ['externally connectable', (m) => (m.externally_connectable = {}), /externally_connectable/],
    ['update url', (m) => (m.update_url = 'https://x.test/u.xml'), /update_url/],
    ['key', (m) => (m.key = 'abc'), /key is not allowed/],
    ['weakened CSP', (m) => (m.content_security_policy = {}), /content_security_policy/],
    ['all urls match', (m) => player(m).matches!.push('<all_urls>'), /must be https/],
    ['any host match', (m) => player(m).matches!.push('*://*/*'), /must be https/],
    ['http match', (m) => player(m).matches!.push('http://www.netflix.com/*'), /must be https/],
    [
      'localhost match',
      (m) => player(m).matches!.push('https://localhost/*'),
      /not a supported site/,
    ],
    ['unknown host', (m) => player(m).matches!.push('https://evil.test/*'), /not a supported site/],
    ['MAIN world on another script', (m) => (player(m).world = 'MAIN'), /MAIN world/],
    [
      'MAIN world on the app origin',
      (m) => m.content_scripts![1]!.matches!.push('https://watchroom.example/*'),
      /MAIN world on the app origin/,
    ],
    ['all frames', (m) => (m.content_scripts![0]!.all_frames = true), /all_frames/],
    ['about blank', (m) => (player(m).match_about_blank = true), /match_about_blank/],
    [
      'web accessible resource',
      (m) => (m.web_accessible_resources = [{ matches: ['https://evil.test/*'] }]),
      /web_accessible_resources\[0\] must match only/,
    ],
    [
      'web accessible resource without dynamic url',
      (m) => (m.web_accessible_resources = [{ matches: ['https://www.netflix.com/*'] }]),
      /use_dynamic_url/,
    ],
    ['old chrome', (m) => (m.minimum_chrome_version = '115'), /minimum_chrome_version/],
    ['missing chrome', (m) => delete m.minimum_chrome_version, /minimum_chrome_version/],
    ['version drift', (m) => (m.version = '0.2.0'), /does not equal package.json/],
  ])('rejects %s', (_name, mutate, reason) => {
    const m = good()
    mutate(m)
    const errors = checkManifest(m, ctx)
    expect(errors.length).toBeGreaterThan(0)
    expect(errors.join('\n')).toMatch(reason)
  })

  it.each([
    ['http://watchroom.example', /must be https/],
    ['https://localhost:5173', /loopback/],
    ['https://127.0.0.1', /loopback/],
    ['https://[::1]', /loopback/],
    ['https://app.localhost', /loopback/],
    ['https://watchroom.example/', /exact origin/],
    ['https://watchroom.example/app', /exact origin/],
    ['not a url', /not a URL/],
  ])('rejects the app origin %s', (origin, reason) => {
    const m = good()
    m.content_scripts![0]!.matches = [`${origin}/*`]
    expect(checkManifest(m, { ...ctx, appOrigins: [origin] }).join('\n')).toMatch(reason)
  })

  it('rejects all_frames on a CSS only entry', () => {
    const m = good()
    m.content_scripts!.push({ matches: ['https://www.youtube.com/*'], all_frames: true })
    expect(checkManifest(m, ctx).join('\n')).toMatch(/all_frames/)
  })

  it('accepts a web accessible resource limited to site hosts with a dynamic url', () => {
    const m = good()
    m.web_accessible_resources = [{ matches: ['https://www.youtube.com/*'], use_dynamic_url: true }]
    expect(checkManifest(m, ctx)).toEqual([])
  })
})

describe('checkManifest for Firefox builds (hardening 17m)', () => {
  const firefox = (id: string, required = [...DATA_COLLECTION_REQUIRED]): Manifest => ({
    ...good(),
    browser_specific_settings: { gecko: { id, data_collection_permissions: { required } } },
  })

  it('accepts the placeholder gecko id outside a release', () => {
    expect(checkManifest(firefox(PLACEHOLDER_GECKO_ID), ctx)).toEqual([])
  })

  it('rejects the placeholder gecko id in a release, and accepts a real one', () => {
    expect(checkManifest(firefox(PLACEHOLDER_GECKO_ID), { ...ctx, release: true })).toEqual([
      expect.stringMatching(/gecko id is the placeholder/),
    ])
    expect(checkManifest(firefox('watchroom@real.example'), { ...ctx, release: true })).toEqual([])
  })

  it('declares exactly what the room server receives (issue #30)', () => {
    expect(DATA_COLLECTION_REQUIRED).toEqual([
      'websiteActivity',
      'browsingActivity',
      'personalCommunications',
    ])
    // Order does not matter; anything else does.
    expect(
      checkManifest(
        firefox('a@b.example', ['personalCommunications', 'websiteActivity', 'browsingActivity']),
        ctx,
      ),
    ).toEqual([])
    for (const wrong of [
      ['none'],
      ['websiteActivity'],
      ['websiteActivity', 'browsingActivity'],
      [...DATA_COLLECTION_REQUIRED, 'none'],
      [...DATA_COLLECTION_REQUIRED, 'personallyIdentifyingInfo'],
      ['websiteActivity', 'websiteActivity', 'browsingActivity'],
      [],
    ])
      expect(checkManifest(firefox('a@b.example', wrong), ctx)).toEqual([
        expect.stringMatching(/data_collection_permissions/),
      ])
  })

  it('rejects a manifest without the declaration', () => {
    const m = good()
    m.browser_specific_settings = { gecko: { id: 'a@b.example' } }
    expect(checkManifest(m, ctx)).toEqual([expect.stringMatching(/data_collection_permissions/)])
  })

  it('rejects a manifest without a gecko block, in and outside a release', () => {
    const m = good()
    delete m.browser_specific_settings
    for (const release of [false, true])
      expect(checkManifest(m, { ...ctx, release })).toEqual([
        expect.stringMatching(/gecko is missing/),
      ])
  })

  it('rejects optional categories, which would need a runtime consent request', () => {
    const m = firefox('a@b.example')
    m.browser_specific_settings!.gecko!.data_collection_permissions!.optional = [
      'technicalAndInteraction',
    ]
    expect(checkManifest(m, ctx)).toEqual([expect.stringMatching(/optional must be absent/)])
  })

  it('rejects a gecko block without an id', () => {
    const m = good()
    m.browser_specific_settings = {
      gecko: { data_collection_permissions: { required: [...DATA_COLLECTION_REQUIRED] } },
    }
    expect(checkManifest(m, ctx)).toEqual([expect.stringMatching(/gecko id is missing/)])
  })
})

describe('scanBundle', () => {
  const probe = 'try{return Function(``),!0}catch{return!1}'
  const allow = [{ rule: 'function-constructor', file: 'a.js', text: probe, reason: 'test' }]

  it.each([
    ['localhost', 'fetch("http://localhost:8787")'],
    ['localhost', 'ws://127.0.0.1:7880'],
    ['remote-import', 'import("https://cdn.test/x.js")'],
    ['remote-importScripts', "importScripts('http://cdn.test/x.js')"],
    ['remote-script-src', '<script src="https://cdn.test/x.js">'],
    ['eval', 'x=eval(code)'],
    ['function-constructor', 'new Function("a", body)'],
    ['function-constructor', 'f=Function(body)'],
    ['eval', '(0,eval)(code)'],
    ['eval', 'globalThis.eval(code)'],
    ['function-constructor', 'window.Function(code)'],
    ['function-constructor', 'new self.Function("a", body)'],
    ['function-constructor', 'Function`return this`'],
    ['remote-import', 'import("//cdn.test/x.js")'],
    ['script-element', 'document.createElement("script")'],
    ['localhost', 'http://[::1]:8787'],
  ])('flags %s', (rule, source) => {
    expect(scanBundle('b.js', source, allow).map((f) => f.rule)).toContain(rule)
  })

  it('does not flag lookalike identifiers', () => {
    expect(scanBundle('b.js', 'isFunction(x);evaluate(y);retrieval(z);myFunction`a`', [])).toEqual(
      [],
    )
  })

  it('accepts an allowlisted occurrence only in its own file', () => {
    expect(scanBundle('a.js', `x;${probe};y`, allow)).toEqual([])
    expect(scanBundle('b.js', `x;${probe};y`, allow)).toHaveLength(1)
  })

  it('still flags a second occurrence outside the allowlisted text', () => {
    expect(scanBundle('a.js', `${probe};Function(evil)`, allow)).toHaveLength(1)
  })
})

describe('checkBudgets', () => {
  const budgets = { 'player.js': { gzipKB: 40 } }

  it('passes exactly at the budget and fails one byte over', () => {
    expect(checkBudgets({ 'player.js': 40 * 1024 }, budgets).errors).toEqual([])
    expect(checkBudgets({ 'player.js': 40 * 1024 + 1 }, budgets).errors[0]).toMatch(/over its/)
  })

  it('requires a budget for every file and a file for every budget', () => {
    expect(checkBudgets({ 'new.js': 10 }, budgets).errors).toEqual([
      'new.js has no budget',
      'budget for player.js matches no built file',
    ])
  })
})

/** A minimal PNG: signature, then an IHDR chunk with the given size and colour type. */
function png(width: number, height: number, colorType = 6): Uint8Array {
  const ihdr = new Uint8Array(25)
  const v = new DataView(ihdr.buffer)
  v.setUint32(0, 13)
  ihdr.set([0x49, 0x48, 0x44, 0x52], 4) // IHDR
  v.setUint32(8, width)
  v.setUint32(12, height)
  ihdr[16] = 8 // bit depth
  ihdr[17] = colorType
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  // Only the header is read, so no image data or CRCs follow: this is not a decodable PNG.
  return new Uint8Array([...sig, ...ihdr])
}

describe('pngHeader', () => {
  it('reads the size and colour type', () => {
    expect(pngHeader(png(128, 96, 6))).toEqual({ width: 128, height: 96, colorType: 6 })
  })

  it('rejects files that are not PNG', () => {
    expect(pngHeader(new TextEncoder().encode('<svg></svg>'))).toBeNull()
    const badLength = png(16, 16)
    badLength[11] = 14 // IHDR must be 13 bytes long
    expect(pngHeader(badLength)).toBeNull()
    expect(pngHeader(new Uint8Array(10))).toBeNull()
  })
})

describe('checkIcons (store icons)', () => {
  const icons = Object.fromEntries(ICON_SIZES.map((s) => [String(s), `icon/${s}.png`]))
  const files = new Map(ICON_SIZES.map((s) => [`icon/${s}.png`, png(s, s)]))
  const read = (f: string) => files.get(f) ?? null
  // The toolbar button's icons are passed separately: a default parameter would turn an explicit
  // `undefined` back into `i`, hiding the case where the button has no icons.
  const withIcons = (
    i: Record<string, string> | undefined,
    action: Record<string, string> | undefined,
  ): Manifest => ({ icons: i, action: { default_icon: action } })

  it('accepts every size as a square RGBA PNG, also used by the toolbar button', () => {
    expect(ICON_SIZES).toEqual([16, 32, 48, 128])
    expect(checkIcons(withIcons(icons, icons), read)).toEqual([])
  })

  it('requires the icons, each size, and the toolbar button to use them', () => {
    expect(checkIcons(withIcons(undefined, undefined), read)).toEqual([
      expect.stringMatching(/icons must name 16, 32, 48, 128/),
      expect.stringMatching(/action.default_icon must equal icons/),
    ])
    const { '48': _dropped, ...without48 } = icons
    expect(checkIcons(withIcons(without48, without48), read)).toContainEqual(
      expect.stringMatching(/icons must name 16, 32, 48, 128/),
    )
    expect(checkIcons(withIcons(icons, undefined), read)).toEqual([
      expect.stringMatching(/action.default_icon must equal icons/),
    ])
  })

  it('rejects a missing file, a wrong size, and an icon without transparency', () => {
    const bad = new Map(files)
    bad.delete('icon/16.png')
    bad.set('icon/32.png', png(48, 48))
    bad.set('icon/128.png', png(128, 128, 2))
    expect(checkIcons(withIcons(icons, icons), (f) => bad.get(f) ?? null)).toEqual([
      'icon icon/16.png is missing or not a PNG',
      'icon icon/32.png is 48x48, expected 32x32',
      'icon icon/128.png has no alpha channel (PNG colour type 2, expected 6)',
    ])
  })
})

describe('wildcards and credentials', () => {
  it('refuses an app origin with a wildcard', () => {
    expect(checkManifest(good(), { ...ctx, appOrigins: ['https://*'] }).join()).toMatch(/wildcard/)
  })

  it.each(['document.cookie', "['requestHeaders']", "['extraHeaders']"])('flags %s', (code) => {
    expect(scanBundle('background.js', code, []).map((f) => f.rule)).toEqual(['credential-access'])
  })
})
