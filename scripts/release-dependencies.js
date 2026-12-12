/** A registry install must not depend on private or local-only workspaces. */
export function assertPublishableWorkspaceGraph(manifests) {
  const byName = new Map()
  for (const manifest of manifests) {
    if (!manifest?.name) continue
    if (byName.has(manifest.name)) throw new Error(`Duplicate workspace name: ${manifest.name}`)
    byName.set(manifest.name, manifest)
  }
  for (const manifest of byName.values()) {
    if (manifest.private === true) continue
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [name, specifier] of Object.entries(manifest[field] ?? {})) {
        // npm aliases can otherwise hide a dependency on a private workspace.
        const target = typeof specifier === 'string' && specifier.startsWith('npm:')
          ? specifier.slice(4).match(/^(@[^/]+\/[^@]+|[^@]+)(?:@|$)/)?.[1]
          : name
        if (byName.get(target)?.private === true)
          throw new Error(`${manifest.name} ${field} references private workspace ${target}; bundle it or publish a public dependency first`)
        if (typeof specifier !== 'string' || /^(?:file:|link:|workspace:|\.\.?\/|\/)/.test(specifier))
          throw new Error(`${manifest.name} ${field}.${name} is not a registry-installable dependency`)
      }
    }
  }
}
