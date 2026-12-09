import { describe, expect, it } from 'vitest'

import {
  STANDARD_FORMAT_ID,
  type GameChoiceRequest,
  type GameChoiceResponse,
  type GameId,
  type GameState,
  type PlayerId,
} from '@web-vg/rules-core'
import type {
  CardId,
  DeckId,
  DeckSnapshot,
  GameplayCard,
  UserId,
} from '@web-vg/shared'

import { createFixedMatchRoomClock } from './clock'
import { createDeckBackedGameState } from './deck-bootstrap'
import { listParticipantLegalActions } from './legal-actions'
import {
  advanceMandatoryMatchRoomFlow,
  createMatchRoom,
  defaultMatchRoomEngineAdapters,
  initializeMatchRoom,
  resolveMatchRoomTimeout,
  submitMatchRoomCommand,
  type AcceptedMatchRoomCommandResult,
  type MatchRoomCommandSubmission,
  type MatchRoomId,
  type MatchRoomParticipantId,
} from './match-room'

/**
 * A whole match played through the same server path the app uses (room
 * commands, mandatory flow, engine-checked legal actions) by two simple
 * bots, until one player takes their sixth damage.
 */

type Room = AcceptedMatchRoomCommandResult['room']

const PLAYER_1 = 'player-autoplay-1' as PlayerId
const PLAYER_2 = 'player-autoplay-2' as PlayerId
const PARTICIPANT_1 = 'participant-autoplay-1' as MatchRoomParticipantId
const PARTICIPANT_2 = 'participant-autoplay-2' as MatchRoomParticipantId
const PARTICIPANTS: Readonly<Record<string, MatchRoomParticipantId>> = {
  [PLAYER_1]: PARTICIPANT_1,
  [PLAYER_2]: PARTICIPANT_2,
}

const CARDS = {
  starter: 'autoplay:g0-starter' as CardId,
  g1: 'autoplay:g1' as CardId,
  g2: 'autoplay:g2' as CardId,
  g3: 'autoplay:g3' as CardId,
  critical: 'autoplay:critical' as CardId,
  draw: 'autoplay:draw' as CardId,
  heal: 'autoplay:heal' as CardId,
}

const adapter = defaultMatchRoomEngineAdapters[0]!
const MAX_STEPS = 4000

describe('autoplay: a full match through the room server path', () => {
  it('plays from ready to a sixth-damage defeat with guards, boosts and triggers', () => {
    const stats = { guards: 0, boosts: 0, triggers: 0, rides: 0, calls: 0 }
    let room = startRoom()

    for (let step = 0; step < MAX_STEPS; step += 1) {
      room = advanceMandatoryMatchRoomFlow(room).room

      if (room.status === 'completed') {
        break
      }

      const state = room.engineState
      const request = state.pendingRequests[0]
      const submission =
        request === undefined
          ? chooseAction(state, stats)
          : respondTo(state, request, stats)

      expect(
        submission,
        `no move at turn ${state.turn.turnNumber} ${state.turn.phase}`,
      ).toBeDefined()

      const result = submitMatchRoomCommand(room, submission!)

      if (result.status !== 'accepted') {
        throw new Error(
          `Bot move rejected at step ${step} (${state.turn.phase}): ${result.message}`,
        )
      }

      room = result.room
    }

    const final = room.engineState
    const loser = final.players.find((player) => player.status === 'defeated')

    expect(room.status).toBe('completed')
    expect(final.status).toBe('completed')
    expect(loser).toBeDefined()
    expect(zoneSize(final, loser!.playerId, 'damage')).toBeGreaterThanOrEqual(6)
    expect(stats.rides).toBeGreaterThanOrEqual(3)
    expect(stats.calls).toBeGreaterThan(0)
    expect(stats.boosts).toBeGreaterThan(0)
    expect(stats.guards).toBeGreaterThan(0)
    expect(stats.triggers).toBeGreaterThan(0)
  })

  it('resolves an unanswered guard request through the server timeout path', () => {
    const clock = createFixedMatchRoomClock('2026-12-08T10:00:00.000Z')
    let room = startRoom()

    // Play until the first guard choice is waiting.
    for (let step = 0; step < MAX_STEPS; step += 1) {
      room = advanceMandatoryMatchRoomFlow(room, { clock }).room
      const state = room.engineState
      const request = state.pendingRequests[0]

      if (request?.type === 'battle.guard_select') {
        break
      }

      const submission =
        request === undefined
          ? chooseAction(state, undefined)
          : respondTo(state, request, undefined)
      const result = submitMatchRoomCommand(room, submission!, { clock })

      if (result.status !== 'accepted') {
        throw new Error(result.message)
      }

      room = result.room
    }

    const guardRequest = room.engineState.pendingRequests[0]
    const deadline = room.clock.activeRequest

    expect(guardRequest?.type).toBe('battle.guard_select')
    expect(deadline?.requestId).toBe(guardRequest?.requestId)

    const early = resolveMatchRoomTimeout(room, {
      checkedAt: '2026-12-08T10:00:01.000Z',
    })

    expect(early.status).toBe('not_due')

    const late = resolveMatchRoomTimeout(room, {
      checkedAt: new Date(
        Date.parse(deadline!.deadlineAt) + 1000,
      ).toISOString(),
    })

    expect(late.status).toBe('accepted')

    if (late.status !== 'accepted') {
      return
    }

    // Running out of time loses the match for the player who had to answer.
    expect(late.room.status).toBe('completed')
    expect(late.room.engineState.pendingRequests).toEqual([])
    expect(
      late.room.engineState.players.find(
        (player) => player.playerId === guardRequest?.responderPlayerId,
      )?.status,
    ).toBe('defeated')
  })
})

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------

interface Stats {
  guards: number
  boosts: number
  triggers: number
  rides: number
  calls: number
}

function chooseAction(
  state: GameState,
  stats: Stats | undefined,
): MatchRoomCommandSubmission | undefined {
  for (const playerId of [PLAYER_1, PLAYER_2]) {
    const actions = listParticipantLegalActions(state, playerId, adapter)

    if (actions.length === 0) {
      continue
    }

    const handSize = zoneSize(state, playerId, 'hand')
    const pick =
      actions.find((action) => action.kind === 'guard_step') ??
      actions.find((action) => action.kind === 'boost') ??
      actions.find((action) => action.kind === 'ride') ??
      (handSize > 3
        ? actions.find((action) => action.kind === 'call')
        : undefined) ??
      actions.find(
        (action) =>
          action.kind === 'attack' && isVanguard(state, action.targetPieceId),
      ) ??
      actions.find((action) => action.kind === 'end_phase')

    if (pick === undefined) {
      continue
    }

    if (stats !== undefined) {
      if (pick.kind === 'boost') stats.boosts += 1
      if (pick.kind === 'ride') stats.rides += 1
      if (pick.kind === 'call') stats.calls += 1
    }

    return {
      source: { kind: 'participant', participantId: PARTICIPANTS[playerId]! },
      command: pick.command,
    }
  }

  // Legal actions never list turn end; the client offers it in the end phase.
  if (state.turn.phase === 'end' && state.battle === undefined) {
    const playerId = state.turn.turnPlayerId

    return {
      source: { kind: 'participant', participantId: PARTICIPANTS[playerId]! },
      command: {
        kind: 'action',
        submission: {
          expectedRevision: state.revision,
          action: {
            actionId: `autoplay-end-turn-${state.revision}` as never,
            type: 'turn.end_turn',
            actor: { kind: 'player', playerId },
          },
        },
      },
    }
  }

  return undefined
}

function respondTo(
  state: GameState,
  request: GameChoiceRequest,
  stats: Stats | undefined,
): MatchRoomCommandSubmission {
  const response = buildResponse(state, request, stats)

  return {
    source: {
      kind: 'participant',
      participantId: PARTICIPANTS[request.responderPlayerId]!,
    },
    command: {
      kind: 'choice_response',
      submission: {
        expectedRevision: state.revision,
        response: {
          ...response,
          requestId: request.requestId,
          responderPlayerId: request.responderPlayerId,
        } as GameChoiceResponse,
      },
    },
  }
}

type ResponseBody = DistributiveOmit<
  GameChoiceResponse,
  'requestId' | 'responderPlayerId'
>

function buildResponse(
  state: GameState,
  request: GameChoiceRequest,
  stats: Stats | undefined,
): ResponseBody {
  switch (request.type) {
    case 'mulligan.select_cards':
      return {
        type: 'answer.mulligan',
        returnedPieceIds: [],
        shuffledDeckPieceIds: request.currentDeckPieceIds,
      }
    case 'battle.guard_select': {
      // Guard with one card once the defender is in danger.
      const danger = zoneSize(state, request.responderPlayerId, 'damage') >= 3
      const guardian = request.eligiblePieceIds[0]

      if (danger && guardian !== undefined) {
        if (stats !== undefined) stats.guards += 1
        return { type: 'answer.guard', selectedPieceIds: [guardian] }
      }

      return { type: 'answer.pass', reason: 'pass' }
    }
    case 'trigger.resolve':
      if (stats !== undefined) stats.triggers += 1
      return {
        type: 'answer.trigger',
        ...firstOf('powerTargetPieceIds', request.powerEligiblePieceIds, true),
        ...firstOf('criticalTargetPieceId', request.criticalEligiblePieceIds),
        ...firstOf('standTargetPieceId', request.standEligiblePieceIds),
        ...firstOf('healTargetPieceId', request.healEligiblePieceIds),
      } as ResponseBody
    case 'choose.pieces':
      return {
        type: 'answer.pieces',
        selectedPieceIds: request.eligiblePieceIds.slice(
          0,
          request.minSelections,
        ),
      }
    case 'confirm.boolean':
      return { type: 'answer.boolean', accepted: true }
    case 'choose.option':
      return {
        type: 'answer.option',
        selectedOptionIds: [request.options[0]!.optionId],
      }
    case 'choose.zone': {
      const zone = request.eligibleZones[0]!
      const slotId = zone.availableSlotIds?.[0]

      return {
        type: 'answer.zone',
        selectedLocations: [
          slotId === undefined
            ? { zoneId: zone.zoneId }
            : { zoneId: zone.zoneId, slotId },
        ],
      }
    }
    default:
      return { type: 'answer.pass', reason: 'pass' }
  }
}

function firstOf(
  key: string,
  eligible: readonly string[] | undefined,
  asList = false,
): Record<string, unknown> {
  const first = eligible?.[0]

  if (first === undefined) {
    return {}
  }

  return { [key]: asList ? [first] : first }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

function startRoom(): Room {
  const bootstrap = createDeckBackedGameState({
    gameId: 'game-autoplay' as GameId,
    formatId: STANDARD_FORMAT_ID,
    startingPlayerId: PLAYER_1,
    openingHandSize: 5,
    players: [playerInput(PLAYER_1, 0, 'p1'), playerInput(PLAYER_2, 1, 'p2')],
  })

  if (!bootstrap.ok) {
    throw new Error(bootstrap.message)
  }

  const created = createMatchRoom({
    roomId: 'room-autoplay' as MatchRoomId,
    formatId: STANDARD_FORMAT_ID,
    hostParticipantId: PARTICIPANT_1,
    createdAt: '2026-12-08T09:59:00.000Z',
    participants: [PARTICIPANT_1, PARTICIPANT_2].map((participantId, seat) => ({
      participantId,
      seat,
      userId: `user-autoplay-${seat}` as UserId,
      submittedDeckId: `deck-autoplay-${seat}` as DeckId,
    })),
  })
  let room: Room = initializeMatchRoom(created, {
    initialState: bootstrap.state,
    initializedAt: '2026-12-08T09:59:01.000Z',
    playerBindings: [
      { participantId: PARTICIPANT_1, playerId: PLAYER_1 },
      { participantId: PARTICIPANT_2, playerId: PLAYER_2 },
    ],
  }) as Room

  for (const playerId of [PLAYER_1, PLAYER_2]) {
    room = accept(room, {
      source: { kind: 'participant', participantId: PARTICIPANTS[playerId]! },
      command: {
        kind: 'action',
        submission: {
          expectedRevision: room.engineState.revision,
          action: {
            actionId: `autoplay-ready-${playerId}` as never,
            type: 'match.ready',
            actor: { kind: 'player', playerId },
          },
        },
      },
    })
  }

  return accept(room, {
    source: { kind: 'system', source: 'autoplay-test' },
    command: {
      kind: 'action',
      submission: {
        expectedRevision: room.engineState.revision,
        action: {
          actionId: 'autoplay-start' as never,
          type: 'match.start',
          actor: { kind: 'system', system: 'match-setup' },
        },
      },
    },
  })
}

function accept(room: Room, submission: MatchRoomCommandSubmission): Room {
  const result = submitMatchRoomCommand(room, submission)

  if (result.status !== 'accepted') {
    throw new Error(result.message)
  }

  return result.room
}

function playerInput(playerId: PlayerId, seat: number, runtimeKey: string) {
  return {
    playerId,
    seat,
    runtimeKey,
    deckSnapshot: deckSnapshot(`deck-autoplay-${seat}` as DeckId),
    cardDefinitions: catalog(),
    validation: { isValid: true, source: 'autoplay-fixture', errorCount: 0 },
  }
}

function deckSnapshot(deckId: DeckId): DeckSnapshot {
  return {
    deckId,
    formatId: STANDARD_FORMAT_ID,
    revision: 1,
    completeness: 'complete',
    sections: [
      {
        section: 'main',
        entries: [
          { cardId: CARDS.g1, count: 13 },
          { cardId: CARDS.g2, count: 11 },
          { cardId: CARDS.g3, count: 6 },
          { cardId: CARDS.critical, count: 8 },
          { cardId: CARDS.draw, count: 4 },
          { cardId: CARDS.heal, count: 4 },
        ],
      },
      {
        section: 'ride',
        entries: [
          { cardId: CARDS.starter, count: 1 },
          { cardId: CARDS.g1, count: 1 },
          { cardId: CARDS.g2, count: 1 },
          { cardId: CARDS.g3, count: 1 },
        ],
      },
    ],
  }
}

function catalog(): readonly GameplayCard[] {
  return [
    card(CARDS.starter, 0, 6000, 10000),
    card(CARDS.g1, 1, 8000, 10000),
    card(CARDS.g2, 2, 10000, 5000),
    card(CARDS.g3, 3, 13000, 0, { keywords: ['twin-drive'] }),
    card(CARDS.critical, 0, 5000, 15000, { triggerType: 'critical' }),
    card(CARDS.draw, 0, 5000, 15000, { triggerType: 'draw' }),
    card(CARDS.heal, 0, 5000, 15000, { triggerType: 'heal' }),
  ]
}

function card(
  cardId: CardId,
  grade: GameplayCard['grade'],
  power: number,
  shield: number,
  options: {
    readonly triggerType?: GameplayCard['triggerType']
    readonly keywords?: readonly string[]
  } = {},
): GameplayCard {
  return {
    cardId,
    name: `Autoplay ${cardId}`,
    cardType:
      options.triggerType === undefined ? 'normal-unit' : 'trigger-unit',
    grade,
    nation: 'autoplay-nation' as GameplayCard['nation'],
    power,
    shield,
    critical: 1,
    ...(options.triggerType === undefined
      ? {}
      : { triggerType: options.triggerType }),
    keywords: (options.keywords ?? []) as GameplayCard['keywords'],
    effectRefs: [],
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function zoneSize(state: GameState, playerId: PlayerId, kind: string): number {
  return state.zones
    .filter((zone) => zone.ownerPlayerId === playerId && zone.kind === kind)
    .reduce((total, zone) => total + zone.occupants.length, 0)
}

function isVanguard(state: GameState, pieceId: string | undefined): boolean {
  return state.zones.some(
    (zone) =>
      zone.kind === 'vanguard_circle' &&
      zone.occupants.some((occupant) => occupant.pieceId === pieceId),
  )
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never
