import { relative, sep } from 'node:path'

// A pending version might already be awaiting approval on npm. Automatic
// runs only own new versions introduced by this merge; manual retries opt in.
export const versionChanges = (workspaces, root, run) => {
  const changes = run('git', ['diff', '--name-status', '--no-renames', 'HEAD^', 'HEAD', '--', 'packages/*/package.json'])
  const status = new Map(changes.split('\n').filter(Boolean).map(line => {
    const [kind, path] = line.split('\t')
    return [path, kind]
  }))
  return workspaces.filter(({ manifest, manifestPath }) => {
    const path = relative(root, manifestPath).split(sep).join('/')
    if (!status.has(path)) return false
    if (status.get(path) === 'A') return true
    const before = JSON.parse(run('git', ['show', `HEAD^:${path}`]))
    return before.private === true || before.name !== manifest.name || before.version !== manifest.version
  })
}

export const planStage = (items, filter = '') => {
  const available = items.filter(({ workspace }) => !workspace.manifest.private)
  const selected = filter ? new Set(filter.split(',').map((name) => name.trim())) : null
  for (const name of selected ?? []) {
    if (!available.some(({ workspace }) => workspace.manifest.name === name)) {
      throw new Error(`Unknown public workspace: ${name || '(empty)'}`)
    }
  }
  const candidates = available.filter(({ workspace }) => !selected || selected.has(workspace.manifest.name))
  const pending = new Map(
    candidates
      .filter(({ workspace, registry }) => !registry?.versions?.includes(workspace.manifest.version))
      .filter(({ state }) => state === 'pending' || state === 'unpublished')
      .map((item) => [item.workspace.manifest.name, item]),
  )
  const ordered = []
  const visiting = new Set()

  const visit = (item) => {
    const name = item.workspace.manifest.name
    if (ordered.includes(item)) return
    if (visiting.has(name)) throw new Error(`Circular workspace dependency involving ${name}`)
    visiting.add(name)
    const manifest = item.workspace.manifest
    for (const dependencies of [
      manifest.dependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ]) {
      for (const dependency of Object.keys(dependencies ?? {})) {
        if (pending.has(dependency)) visit(pending.get(dependency))
      }
    }
    visiting.delete(name)
    ordered.push(item)
  }

  for (const item of pending.values()) visit(item)
  return { ordered, skipped: candidates.filter((item) => !ordered.includes(item)) }
}

const h3Release = ({ name, version }) =>
  /^\d+\.\d+\.\d+-h3\.\d+$/.test(version) && name.startsWith('@leofcoin/')

// Validate what npm actually packs, not just what exists in the checkout.
// A cold checkout has no generated exports. Fail the complete H3 batch before
// uploading any stage if even one explicit entry is absent from its tarball.
export const assertPackedH3Entries = (manifest, packed) => {
  const { name, version } = manifest
  if (packed?.name !== name || packed?.version !== version || !Array.isArray(packed.files))
    throw new Error(`Invalid npm pack metadata for ${name}@${version}`)
  const files = new Set(packed.files.map(({ path }) => path))
  const localTargets = value => typeof value === 'string' ? [value] :
    value && typeof value === 'object' ? Object.values(value).flatMap(localTargets) : []
  const entries = [manifest.main, manifest.module, manifest.types, manifest.typings,
    ...localTargets(manifest.bin), ...localTargets(manifest.exports)]
    .filter(Boolean).map(path => path.replace(/^\.\//, ''))
  if (!entries.length || entries.some(path => path.includes('*') || !files.has(path)))
    throw new Error(`Incomplete npm pack for ${name}@${version}: ${entries.filter(path => path.includes('*') || !files.has(path)).join(', ') || 'no entry points'}`)
  if (!files.has('package.json') || [...files].some(path => path.startsWith('node_modules/')))
    throw new Error(`Invalid npm package contents for ${name}@${version}`)
}

export const stagePackages = ({ ordered, skipped }, run, dryRun = false) => {
  if (!dryRun) for (const { workspace } of ordered) {
    if (!h3Release(workspace.manifest)) continue
    const [packed] = JSON.parse(run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', workspace.directory]))
    assertPackedH3Entries(workspace.manifest, packed)
  }
  const results = skipped.map(({ workspace, state, registry }) => ({
    package: workspace.manifest.name,
    version: workspace.manifest.version,
    status: registry?.versions?.includes(workspace.manifest.version) ? 'already public' : state,
  }))
  for (const { workspace } of ordered) {
    const { name, version } = workspace.manifest
    let status = 'planned'
    if (!dryRun) {
      console.log(`\nStaging ${name}@${version}...`)
      try {
        // An H3 prerelease is an explicitly isolated network release. Never
        // allow a CI stage approval to promote it to the stable npm tag.
        const h3Tag=h3Release(workspace.manifest)
          ? ['--tag','h3-lfc-testnet'] : []
        run('npm', ['stage', 'publish', workspace.directory, '--access', 'public', '--provenance', ...h3Tag], {
          stdio: 'inherit',
        })
        status = 'staged'
      } catch (error) {
        if (error.signal || error.code) throw error
        console.error(`Failed to stage ${name}@${version}: ${error.message}`)
        status = 'failed'
      }
    }
    results.push({ package: name, version, status })
  }
  return results
}

export const stageSummary = (results) => {
  const failed = results.filter(({ status }) => status === 'failed')
  return [
    '## npm staging',
    '',
    '| Package | Version | Result |',
    '| --- | --- | --- |',
    ...results.map((row) => `| ${row.package} | ${row.version} | ${row.status} |`),
    '',
    ...(failed.length
      ? [
          'Check npm for existing stages and publisher permissions before approving the batch.',
          `Retry missing packages with the packages input: \`${failed.map((row) => row.package).join(',')}\``,
        ]
      : ['Review staged versions on npm before approving. Staging does not publish to the registry.']),
    '',
  ].join('\n')
}
