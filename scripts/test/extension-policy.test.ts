import { describe, expect, it } from 'vitest'
import {
  checkBudgets,
  checkManifest,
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
  allFramesScripts: [],
}

function good(): Manifest {
  return {
    version: '0.1.0',
    minimum_chrome_version: '116',
    permissions: ['storage'],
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

describe('checkManifest', () => {
  it('accepts the current shape', () => {
    expect(checkManifest(good(), ctx)).toEqual([])
  })

  it.each<[string, (m: Manifest) => void, RegExp]>([
    ['cookies permission', (m) => m.permissions!.push('cookies'), /permissions must be exactly/],
    ['host permissions', (m) => (m.host_permissions = ['<all_urls>']), /host_permissions/],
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
