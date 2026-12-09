import type { PieceId, PlayerId } from '../contracts'

/**
 * Thrown from inside a zone transfer when a card's optional replacement has
 * no answer yet. The reducer catches it, drops everything the action did so
 * far, and asks the card's owner (see `reduceGameState`).
 */
export class OptionalReplacementQuestion extends Error {
  constructor(
    readonly pieceId: PieceId,
    readonly ruleIndex: number,
    readonly ownerPlayerId: PlayerId,
    readonly prompt: string | undefined,
  ) {
    super(`Waiting for ${ownerPlayerId} to decide on a replacement.`)
    this.name = 'OptionalReplacementQuestion'
  }
}
