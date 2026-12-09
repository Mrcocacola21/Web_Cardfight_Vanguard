import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  projectMatchRoomForParticipant,
  submitMatchRoomCommand,
  type MatchRoomCommandSubmission,
  type MatchRoomWithEngineState,
} from '@web-vg/match-session'
import type {
  ActionId,
  BattleId,
  GameState,
  RequestId,
  RequestOptionId,
  ZoneId,
  ZoneSlotId,
} from '@web-vg/rules-core'

import {
  LOCAL_MATCH_PARTICIPANT_ONE_ID,
  LOCAL_MATCH_PLAYER_ONE_ID,
  LOCAL_MATCH_PLAYER_TWO_ID,
  createBeginMulliganCommand,
  createLocalActionId,
  createLocalPrototypeMatchRoom,
  createReadyCommand,
  createStartMatchCommand,
} from '@/features/matches/play/local-match-room'
import {
  buildProjectedMatchBrowserCommandActions,
  buildProjectedMatchRoomClientState,
  createProjectedMatchActionsProjection,
} from '@/features/matches/play/projected-client-state'

import { ProjectedMatchRoomView } from './projected-match-room-view'

describe('ProjectedMatchRoomView', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders the multiplayer match screen from participant projection only', () => {
    const room = createProjectedClientRoom()

    const { container } = render(
      <ProjectedMatchRoomView
        room={room}
        actions={createProjectedMatchActionsProjection(room)}
      />,
    )

    const opponentSide = screen.getByRole('region', { name: 'Opponent side' })

    expect(
      screen.getByRole('heading', { name: 'Vanguard Playmat' }),
    ).toBeVisible()
    expect(screen.getByRole('region', { name: 'Match context' })).toBeVisible()
    expect(screen.getByRole('region', { name: 'Match board' })).toBeVisible()
    expect(container.querySelector('[data-playmat="vanguard"]')).not.toBeNull()
    expect(
      container.querySelectorAll('[data-playmat-circle="vanguard"]').length,
    ).toBeGreaterThan(0)
    expect(screen.getByLabelText('Battle lane')).toBeVisible()
    expect(screen.getByRole('region', { name: 'Battle context' })).toBeVisible()
    expect(screen.getByRole('region', { name: 'Choice request' })).toBeVisible()
    expect(
      screen.getByRole('region', { name: 'Action feedback' }),
    ).toBeVisible()
    expect(screen.getByRole('region', { name: 'Event log' })).toBeVisible()
    expect(
      screen.getByRole('region', { name: 'Available actions' }),
    ).toBeVisible()
    expect(
      within(opponentSide).getAllByText('Hidden card').length,
    ).toBeGreaterThan(0)
    expect(
      within(opponentSide).queryByText('local-catalog:keter:main-g1-a'),
    ).toBeNull()
  })

  it('shows a human request prompt and legal target highlights from projected request data', () => {
    const fullRequestRoom = createProjectedClientRoomWithMulliganRequest()
    const firstRequest = fullRequestRoom.pendingRequests[0]

    expect(firstRequest?.visibilityToViewer).toBe('full')

    if (
      firstRequest === undefined ||
      firstRequest.visibilityToViewer !== 'full'
    ) {
      throw new Error('Expected a full visible mulligan request.')
    }

    const room = {
      ...fullRequestRoom,
      pendingRequests: [
        {
          ...firstRequest,
          eligiblePieces: (firstRequest.eligiblePieces ?? []).slice(0, 1),
        },
      ],
    }

    const { container } = render(
      <ProjectedMatchRoomView
        room={room}
        actions={createProjectedMatchActionsProjection(room)}
      />,
    )

    expect(
      screen.getAllByText(/choose cards to return for mulligan/i).length,
    ).toBeGreaterThan(0)
    expect(screen.queryByText('Request id')).toBeNull()
    expect(screen.queryByText('Visibility')).toBeNull()
    expect(
      screen.getAllByRole('button', { name: /legal target/i }).length,
    ).toBeGreaterThan(0)
    expect(
      container.querySelectorAll('[data-target-state="available"]').length,
    ).toBeGreaterThan(0)
    expect(
      container.querySelectorAll('[data-target-state="unavailable"]').length,
    ).toBeGreaterThan(0)
  })

  it('shows card-script prompts and option labels, and answers with the chosen option', () => {
    const base = createProjectedClientRoom()
    const submitted: unknown[] = []
    const room = {
      ...base,
      pendingRequests: [
        {
          requestId: 'request-script-mode' as RequestId,
          type: 'choose.option' as const,
          responderPlayerId: LOCAL_MATCH_PLAYER_ONE_ID,
          purpose: 'effect',
          visibility: 'public',
          visibilityToViewer: 'full' as const,
          minSelections: 1,
          maxSelections: 1,
          prompt: '[AUTO](VC): When this unit attacks, choose one.',
          options: [
            {
              optionId: 'option:power' as RequestOptionId,
              key: 'power',
              label: '+10000 power',
            },
            {
              optionId: 'option:retire' as RequestOptionId,
              key: 'retire',
            },
          ],
        },
      ],
    }

    render(
      <ProjectedMatchRoomView
        room={room}
        actions={createProjectedMatchActionsProjection(room)}
        onSubmitChoiceResponse={(submission) => submitted.push(submission)}
      />,
    )

    expect(
      screen.getByText('[AUTO](VC): When this unit attacks, choose one.'),
    ).toBeVisible()
    // Label when given, key as a fallback.
    fireEvent.click(screen.getByRole('button', { name: '+10000 power' }))
    expect(screen.getByRole('button', { name: /retire/i })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }))

    expect(submitted).toEqual([
      expect.objectContaining({
        response: expect.objectContaining({
          type: 'answer.option',
          selectedOptionIds: ['option:power'],
        }) as unknown,
      }),
    ])
  })

  it('offers one button per open circle and answers with the slot', () => {
    const base = createProjectedClientRoom()
    const submitted: unknown[] = []
    const room = {
      ...base,
      pendingRequests: [
        {
          requestId: 'request-script-circle' as RequestId,
          type: 'choose.zone' as const,
          responderPlayerId: LOCAL_MATCH_PLAYER_ONE_ID,
          purpose: 'effect',
          visibility: 'public',
          visibilityToViewer: 'full' as const,
          minSelections: 1,
          maxSelections: 1,
          prompt: 'Choose a rear-guard circle for the called card.',
          eligibleZones: [
            {
              zoneId: 'p1-rear' as ZoneId,
              availableSlotIds: [
                'p1-rc-back-left' as ZoneSlotId,
                'p1-rc-back-right' as ZoneSlotId,
              ],
            },
          ],
        },
      ],
    }

    render(
      <ProjectedMatchRoomView
        room={room}
        actions={createProjectedMatchActionsProjection(room)}
        onSubmitChoiceResponse={(submission) => submitted.push(submission)}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Back right' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }))

    expect(submitted).toEqual([
      expect.objectContaining({
        response: expect.objectContaining({
          type: 'answer.zone',
          selectedLocations: [
            { zoneId: 'p1-rear', slotId: 'p1-rc-back-right' },
          ],
        }) as unknown,
      }),
    ])
  })

  it('plays a card by clicking it and then a highlighted circle, submitting the server command', () => {
    const base = createProjectedClientRoom()
    const ownZones = base.board.currentSide?.zones ?? []
    const source = ownZones
      .flatMap((zone) => zone.pieces)
      .find(
        (piece) =>
          piece.pieceId !== undefined && piece.visibility === 'visible',
      )
    const rearGuard = ownZones.find((zone) => zone.kind === 'rear_guard_circle')
    const openSlot = rearGuard?.slotIds.find(
      (slotId) => !rearGuard.pieces.some((piece) => piece.slotId === slotId),
    )

    if (source?.pieceId === undefined || openSlot === undefined) {
      throw new Error('Fixture needs a visible own card and an open circle.')
    }

    const callCommand = {
      kind: 'action' as const,
      submission: {
        expectedRevision: base.engineRevision,
        action: {
          actionId: 'legal:call' as ActionId,
          type: 'card.call' as const,
          actor: {
            kind: 'player' as const,
            playerId: LOCAL_MATCH_PLAYER_ONE_ID,
          },
          pieceId: source.pieceId,
          from: { zoneId: 'hand' as ZoneId },
          to: { zoneId: rearGuard!.zoneId, slotId: openSlot },
        },
      },
    }
    const room = {
      ...base,
      pendingRequests: [],
      legalActions: [
        {
          id: 'call:test',
          kind: 'call' as const,
          label: 'Call test card',
          pieceId: source.pieceId,
          slotId: openSlot,
          command: callCommand,
        },
      ],
    }
    const submitted: unknown[] = []

    const { container } = render(
      <ProjectedMatchRoomView
        room={room}
        actions={createProjectedMatchActionsProjection(
          room,
          buildProjectedMatchBrowserCommandActions(room),
        )}
        onSubmitAction={(action) => submitted.push(action.command?.payload)}
      />,
    )

    const sourceButton = container.querySelector('[data-board-action="source"]')

    expect(sourceButton).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Call here' })).toBeNull()

    fireEvent.click(sourceButton!)

    // The selected card's actions are listed, and the open circle lights up.
    expect(
      screen.getByRole('region', { name: 'Selected card actions' }),
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Call here' }))

    expect(submitted).toEqual([callCommand])

    // On a narrow screen the circle may be far away: dropping the dragged
    // card on the action in the (sticky) bar does the same.
    fireEvent.click(sourceButton!)
    fireEvent.drop(screen.getByRole('button', { name: 'Call test card' }))

    expect(submitted).toEqual([callCommand, callCommand])
  })

  it('plays a card by dragging it onto an open circle', () => {
    const base = createProjectedClientRoom()
    const ownZones = base.board.currentSide?.zones ?? []
    const source = ownZones
      .flatMap((zone) => zone.pieces)
      .find(
        (piece) =>
          piece.pieceId !== undefined && piece.visibility === 'visible',
      )
    const rearGuard = ownZones.find((zone) => zone.kind === 'rear_guard_circle')
    const openSlot = rearGuard?.slotIds.find(
      (slotId) => !rearGuard.pieces.some((piece) => piece.slotId === slotId),
    )

    if (source?.pieceId === undefined || openSlot === undefined) {
      throw new Error('Fixture needs a visible own card and an open circle.')
    }

    const callCommand = {
      kind: 'action' as const,
      submission: {
        expectedRevision: base.engineRevision,
        action: {
          actionId: 'legal:call-drag' as ActionId,
          type: 'card.call' as const,
          actor: {
            kind: 'player' as const,
            playerId: LOCAL_MATCH_PLAYER_ONE_ID,
          },
          pieceId: source.pieceId,
          from: { zoneId: 'hand' as ZoneId },
          to: { zoneId: rearGuard!.zoneId, slotId: openSlot },
        },
      },
    }
    const room = {
      ...base,
      pendingRequests: [],
      legalActions: [
        {
          id: 'call:drag',
          kind: 'call' as const,
          label: 'Call test card',
          pieceId: source.pieceId,
          slotId: openSlot,
          command: callCommand,
        },
      ],
    }
    const submitted: unknown[] = []
    const { container } = render(
      <ProjectedMatchRoomView
        room={room}
        actions={createProjectedMatchActionsProjection(
          room,
          buildProjectedMatchBrowserCommandActions(room),
        )}
        onSubmitAction={(action) => submitted.push(action.command?.payload)}
      />,
    )
    const store = new Map<string, string>()
    const dataTransfer = {
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? '',
      effectAllowed: 'none',
    }

    fireEvent.dragStart(
      container.querySelector('[data-board-action="source"]')!,
      {
        dataTransfer,
      },
    )
    fireEvent.drop(container.querySelector(`[data-slot-id="${openSlot}"]`)!, {
      dataTransfer,
    })

    expect(submitted).toEqual([callCommand])
  })

  it('renders battle context as a visible sequence instead of only log entries', () => {
    const room = createProjectedClientRoom()
    const currentSide = room.board.currentSide
    const attackerZone = currentSide?.battlefieldZones.find(
      (zone) => zone.role === 'vanguard',
    )
    const attacker = attackerZone?.pieces[0]

    expect(currentSide).toBeDefined()
    expect(attackerZone).toBeDefined()
    expect(attacker).toBeDefined()

    if (
      currentSide === undefined ||
      attackerZone === undefined ||
      attacker === undefined
    ) {
      throw new Error('Expected projected attacker fixture.')
    }

    const battleRoom = {
      ...room,
      turn: {
        ...room.turn,
        phase: 'battle' as GameState['turn']['phase'],
      },
      battle: {
        battleId: 'battle-ui-context' as BattleId,
        status: 'guard_requested' as const,
        attackingPlayerId: LOCAL_MATCH_PLAYER_ONE_ID,
        defendingPlayerId: LOCAL_MATCH_PLAYER_TWO_ID,
        attacker: {
          refId: attacker.refId,
          visibility: attacker.visibility,
          ...(attacker.pieceId === undefined
            ? {}
            : { pieceId: attacker.pieceId }),
        },
        attackerZoneId: attackerZone.zoneId,
        target: {
          kind: 'player' as const,
          playerId: LOCAL_MATCH_PLAYER_TWO_ID,
        },
        guardPieces: [],
      },
    }

    render(
      <ProjectedMatchRoomView
        room={battleRoom}
        actions={createProjectedMatchActionsProjection(battleRoom)}
      />,
    )

    const battle = screen.getByRole('region', { name: 'Battle context' })

    expect(within(battle).getByText('Waiting for guard')).toBeVisible()
    expect(within(battle).getByText('Attacker')).toBeVisible()
    expect(within(battle).getByText('Target')).toBeVisible()
    expect(within(battle).getByText('Guard step is open')).toBeVisible()
  })

  it('tells the attacker it is waiting for the defender to guard', () => {
    const room = createProjectedClientRoom()
    const attackerZone = room.board.currentSide?.battlefieldZones.find(
      (zone) => zone.role === 'vanguard',
    )
    const attacker = attackerZone?.pieces[0]

    if (attackerZone === undefined || attacker === undefined) {
      throw new Error('Expected projected attacker fixture.')
    }

    const battleRoom = {
      ...room,
      pendingRequests: [],
      legalActions: [],
      turn: {
        ...room.turn,
        turnPlayerId: LOCAL_MATCH_PLAYER_ONE_ID,
        phase: 'battle' as GameState['turn']['phase'],
      },
      battle: {
        battleId: 'battle-waiting-guard' as BattleId,
        status: 'attack_declared' as const,
        attackingPlayerId: LOCAL_MATCH_PLAYER_ONE_ID,
        defendingPlayerId: LOCAL_MATCH_PLAYER_TWO_ID,
        attacker: {
          refId: attacker.refId,
          visibility: attacker.visibility,
          ...(attacker.pieceId === undefined
            ? {}
            : { pieceId: attacker.pieceId }),
        },
        attackerZoneId: attackerZone.zoneId,
        target: {
          kind: 'player' as const,
          playerId: LOCAL_MATCH_PLAYER_TWO_ID,
        },
        guardPieces: [],
      },
    }

    render(
      <ProjectedMatchRoomView
        room={battleRoom}
        actions={createProjectedMatchActionsProjection(battleRoom)}
      />,
    )

    const context = screen.getByRole('region', { name: 'Match context' })

    expect(
      within(context).getByText(/^Waiting for .+ to guard\.$/),
    ).toBeVisible()
    expect(
      within(context).queryByText('Choose one of your available actions.'),
    ).toBeNull()
  })

  it('shows stale and recovery feedback in player-readable language', () => {
    const room = createProjectedClientRoom()

    render(
      <ProjectedMatchRoomView
        room={room}
        actions={createProjectedMatchActionsProjection(room)}
        feedback={{
          status: 'invalid',
          code: 'stale_room_revision',
          message: 'The client command targeted a stale room revision.',
        }}
        syncStatus={{
          status: 'recovered',
          label: 'Recovered',
        }}
      />,
    )

    expect(screen.getByText('Stale')).toBeVisible()
    expect(
      screen.getByText(/choose again from the refreshed state/i),
    ).toBeVisible()
    expect(screen.getAllByText('Recovered').length).toBeGreaterThan(0)
    expect(screen.getByText('stale_room_revision')).toBeVisible()
  })

  it('keeps canonical engine state out of multiplayer render components', () => {
    const sourcePaths = [
      'src/components/matches/projected-match-room-view.tsx',
      'src/components/matches/match-board.tsx',
      'src/components/matches/available-actions-panel.tsx',
      'src/components/matches/event-log-panel.tsx',
    ]
    const source = sourcePaths
      .map((sourcePath) =>
        readFileSync(path.resolve(process.cwd(), sourcePath), 'utf8'),
      )
      .join('\n')

    expect(source).not.toContain('engineState')
  })
})

function createProjectedClientRoom() {
  const canonicalRoom = createLocalPrototypeMatchRoom('projected-ui-render')
  const projection = projectMatchRoomForParticipant(
    canonicalRoom,
    LOCAL_MATCH_PARTICIPANT_ONE_ID,
  )

  expect(projection.ok).toBe(true)

  if (!projection.ok) {
    throw new Error(projection.message)
  }

  const clientState = buildProjectedMatchRoomClientState({
    projection: projection.projection,
  })

  expect(clientState.ok).toBe(true)

  if (!clientState.ok) {
    throw new Error(clientState.message)
  }

  return clientState.state
}

function createProjectedClientRoomWithMulliganRequest() {
  const room = createLocalPrototypeMatchRoom('projected-ui-mulligan')
  const readyOne = acceptCommand(
    room,
    createReadyCommand(
      LOCAL_MATCH_PLAYER_ONE_ID,
      createLocalActionId(room.revision, 1, 'ready-aichi'),
    ),
  )
  const readyTwo = acceptCommand(
    readyOne,
    createReadyCommand(
      LOCAL_MATCH_PLAYER_TWO_ID,
      createLocalActionId(readyOne.revision, 2, 'ready-kai'),
    ),
  )
  const started = acceptCommand(
    readyTwo,
    createStartMatchCommand(
      createLocalActionId(readyTwo.revision, 3, 'start'),
      readyTwo.engineState.revision,
    ),
  )
  const pending = acceptCommand(
    started,
    createBeginMulliganCommand(
      LOCAL_MATCH_PLAYER_ONE_ID,
      createLocalActionId(started.revision, 4, 'begin-mulligan'),
      started.engineState.revision,
    ),
  )

  return createProjectedClientRoomFromCanonical(pending)
}

function createProjectedClientRoomFromCanonical(
  canonicalRoom: MatchRoomWithEngineState,
) {
  const projection = projectMatchRoomForParticipant(
    canonicalRoom,
    LOCAL_MATCH_PARTICIPANT_ONE_ID,
  )

  expect(projection.ok).toBe(true)

  if (!projection.ok) {
    throw new Error(projection.message)
  }

  const clientState = buildProjectedMatchRoomClientState({
    projection: projection.projection,
  })

  expect(clientState.ok).toBe(true)

  if (!clientState.ok) {
    throw new Error(clientState.message)
  }

  return clientState.state
}

function acceptCommand(
  room: MatchRoomWithEngineState,
  submission: MatchRoomCommandSubmission,
): MatchRoomWithEngineState {
  const result = submitMatchRoomCommand(room, submission, {
    submittedAt: '2026-05-07T00:00:04.000Z',
  })

  expect(result.status).toBe('accepted')

  if (result.status !== 'accepted') {
    throw new Error(`Expected accepted command, received ${result.status}.`)
  }

  return result.room
}
