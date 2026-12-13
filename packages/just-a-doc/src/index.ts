import events from 'node:events'
import fs from 'node:fs'
import { mkdir, readdir, rm, readFile, writeFile, access } from 'node:fs/promises'
import { dirname, join, parse, sep } from 'node:path'
import readline from 'node:readline'
import { globby } from 'globby'
import type { GlobTask } from 'globby'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(fileURLToPath(import.meta.url))
const safeExec = promisify(execFile)

declare type Options = { output: string; input: GlobTask['patterns']; readme: string; monorepo?: boolean }

interface param {
  name: string
  value: string
  description: string
  type: string
}
interface example {
  name: string
  value: string
}

interface link {
  name: string
  url: string
}

interface code {
  value: string
  lines?: []
}

type params = param[]
type examples = example[]
type links = link[]

interface token {
  name: string
  type: string
  description: string
  code: code
  start: Number
  end: Number
  params: params
  examples: examples
  links: links
  lines?: string[]
  value: string
  private: boolean
  return: {}
}

const readLines = async (input: string): Promise<{ tokens: token[]; lines: token[] }> => {
  const tokens = new Array()
  const lines = new Array()
  let lineIndex = 0
  let value = ''
  try {
    const rl = readline.createInterface({
      input: fs.createReadStream(input),
      crlfDelay: Infinity
    })
    let open = false
    let start
    rl.on('line', (line) => {
      lines.push(line)
      lineIndex += 1
      if (open) value += `${line.trim()}\n`
      if (line.includes('/**')) {
        open = true
        start = lineIndex
        value += `${line.trim()}\n`
        if (line.includes('*/')) {
          tokens.push({ start, end: lineIndex, value: value.trim() })
          open = false
          start = 0
          value = ''
        }
      } else if (line.includes('*/')) {
        tokens.push({ start, end: lineIndex, value: value.trim() })
        open = false
        start = 0
        value = ''
      }
    })

    await events.once(rl, 'close')
  } catch (err) {
    console.error(err)
  }
  return { tokens, lines }
}

const generate = async (file, output) => {
  console.log(file)

  const { tokens, lines } = await readLines(file)

  for (let token of tokens) {
    token.lines = token.value.split('\n')
    let codeValue = lines[token.end.toString()]
    token.code = {
      value: (codeValue.endsWith('}') ? codeValue : codeValue.includes('{') ? codeValue + '}' : codeValue).trim(),
      lines: lines[token.end.toString()].split('\n')
    }
    token.params = []
    token.examples = []
    token.links = []
    let value = ''
    let isExample = false

    if (token.code.value.includes(') => {')) {
      token.type = 'arrowFuction'
      token.name = token.code.value.split(/const|let|var|\(/g)[1] || ''
    } else if (token.code.value.includes('=') && !token.code.value.includes(') {')) {
      token.type = 'property'
      token.private = token.code.value.startsWith('#')
      token.name = token.code.value.split('=')[0].trim()
      token.value = token.code.value.split('=')[1].trim()
    } else if (token.code.value.includes('class')) {
      token.type = 'class'
      token.name = token.code.value.split(/class/g)[1].split('{')[0] || ''
    } else if (token.code.value.includes('function(')) {
      token.type = 'function'
      token.name = token.code.value.split('function')[0] || ''
      token.private = token.code.value.startsWith('#')
    } else if (token.code.value.includes(') {')) {
      token.type = 'method'
      token.name = token.code.value.split('(')[0] || ''
      token.private = token.code.value.startsWith('#')
    }

    token.description = token.value.split('@')[0] || ''

    for (let line of token.lines) {
      if (isExample) value += line
      if (isExample && line.includes('`')) {
        token.examples.push({ name: 'example', value })
        value = ''
        isExample = false
      }
      if (line.includes('@') && !isExample) {
        if (line.includes('@link')) {
          const parts = line.split(/(|)/g)
          const name = parts.slice(parts.indexOf('[') + 1, parts.indexOf(']')).join('')
          const url = parts.slice(parts.indexOf('(') + 1, parts.indexOf(')')).join('')

          token.links.push({ name, url })
        }
        if (line.includes('@return')) {
          value = line.slice(line.indexOf('@return') + 7).trim()
          let type = line.match(/{(.*)}/g)?.[0]
          const description = value.replace(type || '', '').trim()
          type = type?.replace(/{|}/g, '') || '__unsuported'

          const name = description.split(' ')[0]
          token.return = {
            name,
            value,
            type,
            description: description.slice(description.indexOf(name) + name.length).trim()
          }
          value = ''
        }
        if (line.includes('@param')) {
          value = line.slice(line.indexOf('@param') + 6).trim()
          let type = line.match(/{(.*)}/g)?.[0]
          const description = value.replace(type || '', '').trim()

          type = type?.replace(/{|}/g, '') || '__unsuported'

          const name = description.split(' ')[0]
          token.params.push({ name, value, type, description: description.split(' ')[1] })
          value = ''
        }
        if (line.includes('@example')) {
          value += line
          if (line.includes('`')) {
            if (line.endsWith('`')) {
              token.examples.push({
                name: 'example',
                value: value
                  .slice(value.indexOf('@example') + 8)
                  .replace(/`/g, '')
                  .trim()
              })
              value = ''
            } else {
              isExample = true
            }
          }
        }
      }
    }
    delete token.lines
    delete token.code.lines
  }
  // try {
  const base = parse(file).base
  await writeFile(
    join(output, base.endsWith('.ts') ? `${base}.js` : base),
    `export default ${JSON.stringify(tokens, null, '\t')}`
  )
  // } catch(error) {
  //   if (error.code === 'ENOENT') await mkdir(output)
  //   await writeFile(join(output, parse(file).base), `export default ${JSON.stringify(tokens, null, '\t')}`)
  // }
}

// declare type token = Token
/**
 * @param {object} options
 * @param {string} options.input
 */
export default async ({ input, output, readme, monorepo }: Options) => {
  const files = await globby(input)
  try {
    await rm(output, { recursive: true })
    await mkdir(output)
  } catch (error) {
    await mkdir(output)
  }

  console.log(files)
  const manifest = Object.create(null)
  const pages = new Array()

  for (const file of files) {
    let outputPath = output
    try {
      if (monorepo) {
        const parts = file.split('/' || '\\')
        const dir = parts[0] === '.' ? parts[2] : parts[1]
        if (!/^[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*$/.test(dir)) throw new Error('Invalid documentation directory')
        outputPath = join(output, dir)

        if (!manifest[dir]) manifest[dir] = []
        manifest[dir].push(parse(file).base.replace(/\\/g, '/'))
        try {
          await access(outputPath)
        } catch (error) {
          await mkdir(outputPath)
        }
      } else {
        pages.push(parse(file).base.replace(/\\/g, '/'))
      }

      await generate(file, outputPath)
    } catch (error) {
      console.warn(error)
    }
  }

  let readmeString = ''

  try {
    readmeString = (await readFile(readme)).toString()
  } catch (error) {}
  const inline = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c')
  const index = (await readFile(join(__dirname, 'templates', 'index.html'))).toString()
  await writeFile(
    join(output, 'index.html'),
    index.replace(/const (manifest|pages|readme) = (?:\[\]|'')/g, (_, field: string) => {
      const data = field === 'manifest' ? manifest : field === 'pages' ? pages : readmeString
      return 'const ' + field + ' = ' + inline(data)
    })
  )
}
