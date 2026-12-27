import codecs, { pqH2HashCodecs } from './codecs.js'
import type { CodecEntry } from './codecs.js'

type CodecMap = Record<string, { hashAlg: string; codec: number }>

const registry: CodecMap = {}

const addCodec = (codecInput: CodecEntry) => {
  const { hashAlg, codec, name } = codecInput
  const numeric = typeof codec === 'string' ? parseInt(codec, 16) : codec
  const reserved = pqH2HashCodecs.find(entry => entry.name === name || entry.codec === numeric)
  if (reserved || name.startsWith('pq-h2-research-')) {
    if (!reserved || reserved.name !== name || reserved.codec !== numeric || reserved.hashAlg !== hashAlg)
      throw new Error('reserved PQ hash codec collision')
    if (Object.entries(registry).some(([other, entry]) => other !== name && entry.codec === numeric))
      throw new Error('reserved PQ hash codec alias')
    if (!Object.hasOwn(registry, name))
      Object.defineProperty(registry, name, { value: Object.freeze({ hashAlg, codec: numeric }), enumerable: true })
    return
  }
  if (!registry[name])
    registry[name] = {
      hashAlg,
      codec: typeof codec === 'string' ? parseInt(codec, 16) : codec
    }
}

for (const codec of codecs) {
  addCodec(codec)
}

const getCodecByName = (name: string) => registry[name]

const getCodecName = (codec: number): string | undefined => {
  return Object.keys(registry).reduce<string | undefined>((p, c) => {
    return registry[c].codec === codec ? c : p
  }, undefined)
}

const getCodec = (name: string | number): number => {
  if (typeof name === 'number') return name
  return getCodecByName(name).codec
}

const getHashAlg = (name: string | number): string => {
  if (typeof name === 'number') return getCodecByName(getCodecName(name)!).hashAlg
  return getCodecByName(name).hashAlg
}

const isCodec = (codec: any): boolean => {
  return codec.codec !== undefined && !!codec.hashAlg
}

const validateCodec = (codec: any) => {
  if (codec.codec === undefined || codec.hashAlg === undefined || codec.name === undefined)
    throw new Error(`invalid codecInput: ${codec}`)
}

const utils = {
  isCodec,
  addCodec,
  getCodec,
  getHashAlg,
  getCodecName,
  validateCodec,
  codecs: registry
}

export default utils
