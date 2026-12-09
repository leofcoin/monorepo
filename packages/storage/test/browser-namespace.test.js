import assert from 'node:assert/strict'
import test from 'node:test'
import Storage from '@leofcoin/storage'

const a = `pq-${'a'.repeat(64)}`
const b = `pq-${'b'.repeat(64)}`
const reserved = '__leofcoin_browser_namespaces_v1__'
const notFound = () => new DOMException('Not found', 'NotFoundError')

function directory() {
  const children = new Map()
  return {
    children,
    async getDirectoryHandle(name, options = {}) {
      if (!children.has(name) && options.create) children.set(name, { kind: 'directory', ...directory() })
      const child = children.get(name)
      if (!child) throw notFound()
      if (child.kind !== 'directory') throw new DOMException('Not a directory', 'TypeMismatchError')
      return child
    },
    async getFileHandle(name, options = {}) {
      if (!children.has(name) && options.create) {
        let bytes = new Uint8Array()
        children.set(name, {
          kind: 'file',
          async getFile() { return { arrayBuffer: async () => bytes.slice().buffer, size: bytes.length } },
          async createWritable() {
            return { async write(value) { bytes = new Uint8Array(value) }, async close() {} }
          }
        })
      }
      const child = children.get(name)
      if (!child) throw notFound()
      if (child.kind !== 'file') throw new DOMException('Not a file', 'TypeMismatchError')
      return child
    },
    async removeEntry(name) {
      if (!children.has(name)) throw notFound()
      children.delete(name)
    },
    async *keys() { yield* children.keys() }
  }
}

let version = 0
async function browserStore(root) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => root } } })
  try {
    return (await import(new URL(`../exports/browser-store.js?namespace-test=${version++}`, import.meta.url))).default
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor)
    else delete globalThis.navigator
  }
}

test('namespace options reject malformed values before opening storage', async () => {
  const root = directory(), BrowserStore = await browserStore(root)
  for (const namespace of ['', null, false, 'pq-', `pq-${'A'.repeat(64)}`, `pq-${'a'.repeat(63)}`,
    `pq-${'a'.repeat(64)}/..`, '../pq', `pq-${'a'.repeat(65)}`]) {
    assert.throws(() => new Storage('block', 'root', { browserNamespace: namespace }), /Browser namespace/)
    await assert.rejects(new BrowserStore().init('block', 'root', 1, false, true, namespace), /Browser namespace/)
  }
  assert.equal(root.children.size, 0)
  await assert.rejects(new Storage('block', 'root', { browserNamespace: a }).init(), /unavailable in Node.js/)
})

test('browser store isolates namespace, store name and existing flat data on clear', async () => {
  const root = directory(), BrowserStore = await browserStore(root)
  const flat = new BrowserStore(), first = new BrowserStore(), second = new BrowserStore(), other = new BrowserStore()
  await flat.init('block', '.leofcoin/peach')
  await flat.put('record', 'flat')
  await first.init('block', 'ignored-a', 1, false, true, a)
  await second.init('block', 'ignored-b', 1, false, true, b)
  await other.init('state', 'ignored-a', 1, false, true, a)
  await first.put('record', 'first')
  await second.put('record', 'second')
  await other.put('record', 'state')
  const reopened = new BrowserStore()
  await reopened.init('block', 'different-root', 1, false, true, a)
  assert.equal(new TextDecoder().decode(await reopened.get('record')), 'first')
  await first.clear()
  assert.equal(await reopened.has('record'), false)
  assert.equal(new TextDecoder().decode(await second.get('record')), 'second')
  assert.equal(new TextDecoder().decode(await other.get('record')), 'state')
  assert.equal(new TextDecoder().decode(await flat.get('record')), 'flat')
  assert.ok(root.children.has('block'))
})

test('an existing unowned namespace directory is never reused or cleared', async () => {
  const root = directory(), BrowserStore = await browserStore(root)
  const legacy = await root.getDirectoryHandle(reserved, { create: true })
  await legacy.getFileHandle('existing-record', { create: true })
  await assert.rejects(new BrowserStore().init('block', 'root', 1, false, true, a), /not initialized/)
  await assert.rejects(new BrowserStore().init(reserved), /reserved/)
  assert.ok(legacy.children.has('existing-record'))
})
