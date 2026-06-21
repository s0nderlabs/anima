// Release-safety invariant: every PUBLISHED (non-private) package must be in the
// changesets `fixed` version-lock group, and the group must not reference dead
// packages. release.yml's workspace-pin step + the verify-published-deps step
// assume all @s0nderlabs/anima-* packages share ONE version; a package missing
// from the fixed group can be bumped out of lockstep and ship a version-skewed
// set (the v0.21.x sibling-skew class). This test was added after the group was
// found stale (listed the dead `anima-harness`, missing gateway/telegram/webapp/
// relay). Pure file reads, no 0G.
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dir, '..', '..')

function publishedPackageNames(): string[] {
  const pkgsDir = join(REPO_ROOT, 'packages')
  const names: string[] = []
  for (const dir of readdirSync(pkgsDir)) {
    const pkgJsonPath = join(pkgsDir, dir, 'package.json')
    let pkg: { name?: string; private?: boolean }
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    } catch {
      continue
    }
    if (pkg.name && !pkg.private) names.push(pkg.name)
  }
  return names.sort()
}

function changesetFixedGroup(): string[] {
  const cfg = JSON.parse(readFileSync(join(REPO_ROOT, '.changeset', 'config.json'), 'utf8')) as {
    fixed?: string[][]
  }
  const groups = cfg.fixed ?? []
  // The repo uses a single fixed group spanning all packages.
  expect(groups.length).toBe(1)
  return [...groups[0]].sort()
}

describe('changesets fixed version-lock group covers every published package', () => {
  test('fixed group === set of non-private packages/* (no missing, no dead entries)', () => {
    const published = publishedPackageNames()
    const fixed = changesetFixedGroup()

    const missingFromGroup = published.filter(p => !fixed.includes(p))
    const deadInGroup = fixed.filter(p => !published.includes(p))

    expect(missingFromGroup).toEqual([])
    expect(deadInGroup).toEqual([])
    expect(fixed).toEqual(published)
  })

  test('every published package name follows the @s0nderlabs/anima* convention', () => {
    for (const name of publishedPackageNames()) {
      expect(name.startsWith('@s0nderlabs/anima')).toBe(true)
    }
  })
})
