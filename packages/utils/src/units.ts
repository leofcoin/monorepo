/** Minimal numeric-only adaptation of ethers 6.18.0 utils/maths.ts,
 * utils/units.ts and utils/fixednumber.ts (MIT, Richard Moore).
 * Keeps the same integer, precision, signed 512-bit and decimal rules
 * without importing the unrelated networking dependency. See LICENSE-ethers.
 */
export type Numeric = number | bigint
export type BigNumberish = string | Numeric
const maxValue = Number.MAX_SAFE_INTEGER
const fixedLimit = 1n << 511n
const names = ['wei', 'kwei', 'mwei', 'gwei', 'szabo', 'finney', 'ether']
const zeros = '0000000000000000000000000000000000000000000000000000000000000000'
function argument(message: string, name: string, value: unknown): never {
  throw Object.assign(new TypeError(message + ' (argument="' + name + '", code=INVALID_ARGUMENT)'), {
    code: 'INVALID_ARGUMENT', argument: name, value, shortMessage: message
  })
}
function fault(message: string, operation: string, kind: 'overflow' | 'underflow', value: unknown): never {
  throw Object.assign(new RangeError(message + ' (operation="' + operation + '", fault="' + kind + '", code=NUMERIC_FAULT)'), {
    code: 'NUMERIC_FAULT', operation, fault: kind, value, shortMessage: message
  })
}
export function getBigInt(value: BigNumberish, name?: string): bigint {
  switch (typeof value) {
    case 'bigint': return value
    case 'number':
      if (!Number.isInteger(value)) argument('underflow', name || 'value', value)
      if (value < -maxValue || value > maxValue) argument('overflow', name || 'value', value)
      return BigInt(value)
    case 'string':
      try {
        if (value === '') throw new Error('empty string')
        if (value[0] === '-' && value[1] !== '-') return -BigInt(value.substring(1))
        return BigInt(value)
      } catch (e: any) { argument(`invalid BigNumberish string: ${e.message}`, name || 'value', value) }
  }
  return argument('invalid BigNumberish value', name || 'value', value)
}
export function toBigInt(value: BigNumberish | Uint8Array): bigint {
  if (value instanceof Uint8Array) {
    let result = '0x0'
    const nibbles = '0123456789abcdef'
    for (const v of value) result += nibbles[v >> 4] + nibbles[v & 0x0f]
    return BigInt(result)
  }
  return getBigInt(value)
}
function decimalsFor(unit?: string | Numeric, checkLimit = true): number {
  if (unit == null) return 18
  let decimals: number
  if (typeof unit === 'string') {
    const i = names.indexOf(unit)
    if (i < 0) argument('invalid unit', 'unit', unit)
    decimals = 3 * i
  } else if (typeof unit === 'number' || typeof unit === 'bigint') {
    if (typeof unit === 'number' && !Number.isInteger(unit)) argument('underflow', 'unit', unit)
    if (unit < -maxValue || unit > maxValue) argument('overflow', 'unit', unit)
    decimals = Number(unit)
  } else return argument('invalid numeric value', 'unit', unit)
  if (checkLimit && decimals > 80) argument('invalid FixedNumber decimals (too large)', 'format.decimals', decimals)
  return decimals
}
function checked(value: bigint, operation: string) {
  if (value < -fixedLimit || value >= fixedLimit) fault('overflow', operation, 'overflow', value)
  return value
}
export function formatUnits(value: BigNumberish, unit?: string | Numeric): string {
  const decimals = decimalsFor(unit)
  let val = checked(getBigInt(value, 'value'), 'fromValue')
  let negative = ''
  if (val < 0n) { negative = '-'; val = -val }
  let str = val.toString()
  if (decimals === 0) return negative + str
  while (str.length <= decimals) str = zeros + str
  const index = str.length - decimals
  str = str.substring(0, index) + '.' + str.substring(index)
  while (str[0] === '0' && str[1] !== '.') str = str.substring(1)
  while (str[str.length - 1] === '0' && str[str.length - 2] !== '.') str = str.substring(0, str.length - 1)
  return negative + str
}
export function parseUnits(value: string, unit?: string | Numeric): bigint {
  if (typeof value !== 'string') argument('value must be a string', 'value', value)
  // ethers validates unit aliases/type before parsing and the decimal-range
  // constraint after matching the numeric string. Keep its failure order.
  const decimals = decimalsFor(unit, false)
  const negative = value[0] === '-' ? '-' : '', start = negative ? 1 : 0
  let dot = -1, digits = 0
  // Equivalent decimal grammar, without ethers' ambiguous repeated-digit
  // regex (polynomial backtracking on a long invalid decimal input).
  for (let i = start; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 48 && code <= 57) digits++
    else if (code === 46 && dot === -1) dot = i
    else argument('invalid FixedNumber string value', 'value', value)
  }
  if (!digits) argument('invalid FixedNumber string value', 'value', value)
  if (decimals > 80) argument('invalid FixedNumber decimals (too large)', 'format.decimals', decimals)
  const whole = value.slice(start, dot === -1 ? value.length : dot) || '0'
  let decimal = dot === -1 ? '' : value.slice(dot + 1)
  while (decimal.length < decimals) decimal += zeros
  if (!/^0*$/.test(decimal.substring(decimals))) fault('too many decimals for format', 'fromString', 'underflow', value)
  decimal = decimal.substring(0, decimals)
  return checked(BigInt(negative + whole + decimal), 'fromString')
}
