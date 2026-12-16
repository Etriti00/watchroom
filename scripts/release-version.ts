// Release tag checks for the extension (hardening 17m). Node built ins only: the release workflow
// runs it before installing anything, so a malformed or mistaken tag never runs dependency code.
//   node scripts/release-version.ts shape <tag>   prints the version, or fails
//   node scripts/release-version.ts match <tag>   also requires apps/extension/package.json to equal it
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const TAG_SHAPE = /^ext-v([0-9]+\.[0-9]+\.[0-9]+)$/

/** The version in a release tag, or an error naming the expected shape. */
export function versionFromTag(tag: string): string {
  const m = TAG_SHAPE.exec(tag)
  if (!m?.[1]) throw new Error('the tag must look like ext-v1.2.3')
  return m[1]
}

/** The tag's version, provided it equals the package version. */
export function versionMatching(tag: string, packageVersion: string): string {
  const version = versionFromTag(tag)
  if (version !== packageVersion)
    throw new Error(`the tag is for ${version} but the extension package is ${packageVersion}`)
  return version
}

function main(args: string[]): number {
  const [command, tag] = args
  try {
    if (command === 'shape' && tag !== undefined) {
      console.log(versionFromTag(tag))
      return 0
    }
    if (command === 'match' && tag !== undefined) {
      const pkgPath = join(import.meta.dirname, '../apps/extension/package.json')
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string }
      console.log(versionMatching(tag, pkg.version))
      return 0
    }
    console.error('usage: node scripts/release-version.ts <shape|match> <tag>')
    return 2
  } catch (err) {
    // The tag itself is never echoed: it can contain shell metacharacters.
    console.error(`::error::${(err as Error).message}`)
    return 1
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1])
  process.exit(main(process.argv.slice(2)))
