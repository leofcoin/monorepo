import { restoreApprovals, restoreBalances } from './helpers.js'
import Roles, { RolesState } from './roles.js'

export interface TokenState extends RolesState {
  holders: bigint
  balances: { [address: address]: bigint }
  approvals: { [owner: address]: { [operator: address]: bigint } }
  totalSupply: bigint
}

export default class Token extends Roles {
  /**
   * string
   */
  #name: string
  /**
   * String
   */
  #symbol: string
  /**
   * uint
   */
  #holders: bigint = 0n
  /**
   * Object => Object => uint
   */
  #balances: { [address: string]: bigint } = {}
  /**
   * Object => Object => uint
   */
  #approvals: { [owner: string]: { [operator: string]: bigint } } = {}

  #decimals = 18

  #totalSupply: bigint = 0n
  // #blacklist: { [address: string]: boolean } = {}

  constructor(
    name: string,
    symbol: string,
    decimals: number = 18,
    state?: TokenState
  ) {
    if (!name) throw new Error(`name undefined`)
    if (!symbol) throw new Error(`symbol undefined`)

    super(state)

    this.#name = name
    this.#symbol = symbol
    this.#decimals = decimals

    if (state) {
      this.#balances = restoreBalances(state.balances)
      this.#approvals = restoreApprovals(state.approvals)
      this.#holders = BigInt(state.holders)
      this.#totalSupply = BigInt(state.totalSupply)
    }
  }

  // enables snapshotting
  // needs dev attention so nothing breaks after snapshot happens
  // iow everything that is not static needs to be included in the stateObject
  /**
   * @return {Object} {holders, balances, ...}
   */
  get state(): {} {
    return {
      ...super.state,
      holders: this.holders,
      balances: this.balances,
      approvals: { ...this.#approvals },
      totalSupply: this.totalSupply
    }
  }

  get totalSupply(): bigint {
    return this.#totalSupply
  }

  get name(): string {
    return this.#name
  }

  get symbol(): string {
    return this.#symbol
  }

  get holders(): {} {
    return this.#holders
  }

  get balances(): {} {
    return { ...this.#balances }
  }

  get approvals() {
    return Object.fromEntries(
      Object.entries(this.#approvals).map(([owner, approvals]) => [
        owner,
        { ...approvals }
      ])
    )
  }

  get decimals() {
    return this.#decimals
  }

  mint(to: address, amount: bigint) {
    if (!this.hasRole(msg.sender, 'MINT')) throw new Error('not allowed')
    if (!to) throw new Error('address undefined')
    amount = BigInt(amount)
    if (amount <= 0n) throw new Error('amount must be positive')

    this.#totalSupply = this.#totalSupply + amount
    this.#increaseBalance(to, amount)
  }

  burn(from: address, amount: bigint) {
    if (!this.hasRole(msg.sender, 'BURN')) throw new Error('not allowed')
    amount = BigInt(amount)
    if (amount <= 0n) throw new Error('amount must be positive')

    this.#totalSupply = this.#totalSupply - amount

    this.#beforeTransfer(from, from, amount)
    this.#decreaseBalance(from, amount)
  }

  #beforeTransfer(from: address, to: address, amount: bigint) {
    if (!from) throw new Error('address undefined')
    if (!to) throw new Error('address undefined')
    // if (this.#blacklist[from]) throw new Error('address blacklisted')
    // if (this.#blacklist[to]) throw new Error('address blacklisted')
    if (amount <= 0n) throw new Error('amount must be positive')
    if (!this.#balances[from] || this.#balances[from] < amount)
      throw new Error('amount exceeds balance')
  }

  #updateHolders(address: address, previousBalance: bigint) {
    if (this.#balances[address] === 0n) this.#holders -= 1n
    else if (this.#balances[address] !== 0n && previousBalance === 0n)
      this.#holders += 1n
  }

  #increaseBalance(address: address, amount: bigint) {
    if (!this.#balances[address]) this.#balances[address] = 0n

    const previousBalance = this.#balances[address]
    this.#balances[address] = this.#balances[address] + amount
    this.#updateHolders(address, previousBalance)
  }

  #decreaseBalance(address: address, amount: bigint) {
    const previousBalance = this.#balances[address]
    this.#balances[address] = this.#balances[address] - amount
    this.#updateHolders(address, previousBalance)
  }

  balance() {
    return this.#balances[msg.sender] ?? 0n
  }

  balanceOf(address: address): bigint {
    return this.#balances[address] ?? 0n
  }

  setApproval(operator: address, amount: bigint) {
    return this.approve(operator, amount)
  }

  approve(operator: address, amount: bigint) {
    const owner = msg.sender
    if (typeof operator !== 'string' || !operator) throw new Error('operator undefined')
    if (typeof owner !== 'string' || owner in Object.prototype || operator in Object.prototype)
      throw new Error('Invalid approval address')
    amount = BigInt(amount)
    if (amount < 0n) throw new Error('approval amount must be positive')
    const approvals = this.#approvals[owner] ??= {}
    approvals[operator] = amount
  }

  approved(owner: address, operator: address, amount: bigint): boolean {
    return this.allowance(owner, operator) === BigInt(amount)
  }

  allowance(owner: address, operator: address): bigint {
    if (typeof owner !== 'string' || typeof operator !== 'string' || !Object.hasOwn(this.#approvals, owner)) return 0n
    const approvals = this.#approvals[owner]
    return Object.hasOwn(approvals, operator) ? approvals[operator] : 0n
  }

  #transfer(from: address, to: address, amount: bigint) {
    amount = BigInt(amount)
    this.#beforeTransfer(from, to, amount)
    this.#decreaseBalance(from, amount)
    this.#increaseBalance(to, amount)
  }

  transfer(to: address, amount: bigint) {
    this.#transfer(msg.sender, to, amount)
  }

  transferFrom(from: address, to: address, amount: bigint) {
    amount = BigInt(amount)
    const operator = msg.sender
    const allowance = this.allowance(from, operator)
    if (allowance < amount) throw new Error('amount exceeds allowance')
    if (!Object.hasOwn(this.#approvals, from) || !Object.hasOwn(this.#approvals[from], operator))
      throw new Error('amount exceeds allowance')
    const approvals = this.#approvals[from]
    this.#transfer(from, to, amount)
    approvals[operator] = allowance - amount
  }
}
