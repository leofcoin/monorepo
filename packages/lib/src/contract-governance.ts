import { libraryHash } from './genesis-libraries.js'

export const UPGRADE_DELAY = 2
export const VOTE_LIFETIME = 720
export type Vote = { voter: string; implementation: string; height: number }
export type Ballot = { electorate: string; votes: Vote[] }
export type Upgrades = {
  versions: Record<string, string[]>
  ballots: Record<string, Ballot>
}

export function electorate(members: string[]) {
  if (!members.length || members.some(value => typeof value !== 'string' || !value) ||
      new Set(members).size !== members.length) throw new Error('Invalid upgrade electorate')
  return libraryHash(JSON.stringify([...members].sort()))
}

export const quorumThreshold = (validatorCount: number) => {
  if (!Number.isSafeInteger(validatorCount) || validatorCount < 1)
    throw new Error('validator count must be a positive safe integer')
  return Math.floor((2 * validatorCount) / 3) + 1
}

export function checkBallot(ballot: Ballot, height: number) {
  if (!ballot || !/^[a-f0-9]{64}$/.test(ballot.electorate) || !Array.isArray(ballot.votes) || !ballot.votes.length)
    throw new Error('Invalid upgrade ballot')
  const seen = new Set<string>()
  for (const vote of ballot.votes) {
    if (typeof vote.voter !== 'string' || seen.has(vote.voter) || !validImplementation(vote.implementation) ||
        !Number.isSafeInteger(vote.height) || vote.height < 0 || vote.height > height)
      throw new Error('Invalid upgrade vote')
    seen.add(vote.voter)
  }
}

export const validImplementation = (hash: unknown): hash is string =>
  typeof hash === 'string' && /^[A-Z2-7]{32,128}$/.test(hash)

export function recordVote(previous: Ballot | undefined, members: string[], vote: Vote): Ballot {
  if (!members.includes(vote.voter)) throw new Error('Upgrade vote requires a validator')
  const id = electorate(members)
  const votes = previous?.electorate === id
    ? previous.votes.filter(v => vote.height - v.height <= VOTE_LIFETIME) : []
  if (votes.some(v => v.voter === vote.voter && v.implementation === vote.implementation))
    throw new Error('Duplicate upgrade vote')
  return { electorate: id, votes: [...votes.filter(v => v.voter !== vote.voter), vote] }
}

export function requireApproval(ballot: Ballot | undefined, members: string[], implementation: string, height: number) {
  if (!ballot || ballot.electorate !== electorate(members)) throw new Error('Missing current validator approval')
  checkBallot(ballot, height)
  const eligible = new Set(members)
  const approved = ballot.votes.filter(v => eligible.has(v.voter) && v.implementation === implementation &&
    height - v.height <= VOTE_LIFETIME && height - v.height >= UPGRADE_DELAY)
  if (approved.length < quorumThreshold(members.length)) throw new Error('Upgrade quorum or activation delay not met')
}
