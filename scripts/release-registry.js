import semver from 'semver'

// npm view defaults to the mutable latest tag. Never compare the version of
// one release against the gitHead or manifest of another.
export const registryBaseline = (name, read) => {
  const tagged = read(name)
  if (!tagged) return undefined
  const versions = [...new Set([tagged.version].concat(tagged.versions ?? []))]
  const version = semver.maxSatisfying(versions, '*') ?? tagged.version
  const metadata = version === tagged.version ? tagged : read(`${name}@${version}`)
  if (!version || metadata?.version !== version) {
    throw new Error(`Cannot resolve npm baseline for ${name}@${version}`)
  }
  return { ...metadata, versions, publishedAt: metadata.time?.[version] ?? tagged.time?.[version] }
}
