import type {
  ActionId,
  EffectContinuationId,
  PieceId,
  PlayerId,
  RequestId,
  ZoneId,
  ZoneSlotId,
} from '../contracts'
import type { GameEvent } from '../events'
import type {
  ChoosePiecesRequest,
  ChooseZoneRequest,
  GameChoiceRequest,
} from '../requests'
import type {
  EffectContinuationState,
  GameState,
  ScriptContinuationState,
} from '../state'

import type { EffectDefinition, EffectHandlerKey } from './effect'
import type {
  EffectHandler,
  EffectHandlerInput,
  EffectHandlerResult,
  EffectHandlerResumeInput,
  EffectHandlerResumeResult,
} from './handler-registry'
import type {
  EffectResolutionQueueItem,
  EffectResolutionQueueItemId,
} from './resolution-queue'

/** One player decision a typed handler needs. */
export interface HandlerPieceChoice {
  readonly responderPlayerId: PlayerId
  readonly purpose: 'cost' | 'target'
  readonly prompt?: string
  readonly eligiblePieceIds: readonly PieceId[]
  readonly min: number
  readonly max: number
  readonly fromZoneIds?: readonly ZoneId[]
  readonly visibility?: 'public' | 'responder-only'
}

/** A circle the player picks, e.g. where a called card goes. */
export interface HandlerSlotChoice {
  readonly responderPlayerId: PlayerId
  readonly prompt?: string
  readonly zoneId: ZoneId
  readonly availableSlotIds: readonly ZoneSlotId[]
}

export interface HandlerChoices {
  /**
   * Returns the pieces the player chose for `key`. When nothing needs
   * deciding (no eligible piece, or exactly as many as required) it answers
   * without asking. Otherwise the handler stops here and the player is asked.
   */
  pick(key: string, choice: HandlerPieceChoice): readonly PieceId[]
  /**
   * Returns the circle the player chose for `key`, asking only when more
   * than one is open. Undefined when none is open.
   */
  pickSlot(key: string, choice: HandlerSlotChoice): ZoneSlotId | undefined
}

/** Saved answers: chosen piece ids, or one chosen slot id for slot keys. */
type HandlerAnswers = Readonly<Record<string, readonly string[]>>

const SLOT_KEY_PREFIX = 'slot:'

export type ChoiceAwareResolver = (
  input: EffectHandlerInput,
  choices: HandlerChoices,
) => EffectHandlerResult

/** Thrown inside a handler to stop it until the player answers. */
class NeedsChoice extends Error {
  constructor(
    readonly key: string,
    readonly choice: HandlerPieceChoice | HandlerSlotChoice,
  ) {
    super(`Waiting for the player to choose ${key}.`)
    this.name = 'NeedsChoice'
  }
}

const OPERATION_KINDS = ['typed_handler_choice'] as const

/**
 * Wraps a typed handler so it can ask the player instead of picking cards
 * itself. The handler is re-run from its starting state each time an answer
 * arrives, with every earlier answer replayed, so it stays a plain function
 * of (state, answers) and nothing half-applied is ever stored.
 */
export function createChoiceAwareHandler(
  key: EffectHandlerKey,
  definitions: () => readonly EffectDefinition[],
  resolve: ChoiceAwareResolver,
): EffectHandler {
  const run = (
    input: EffectHandlerInput,
    answers: HandlerAnswers,
  ): EffectHandlerResult => {
    const choices: HandlerChoices = {
      pick(choiceKey, choice) {
        const answered = answers[choiceKey]

        if (answered !== undefined) {
          return answered as readonly PieceId[]
        }

        const eligible = Array.from(new Set(choice.eligiblePieceIds))
        const max = Math.min(choice.max, eligible.length)

        if (max <= 0) {
          return []
        }

        if (eligible.length <= choice.min && choice.min === choice.max) {
          return eligible
        }

        throw new NeedsChoice(choiceKey, {
          ...choice,
          eligiblePieceIds: eligible,
          min: Math.min(choice.min, max),
          max,
        })
      },
      pickSlot(choiceKey, choice) {
        const key = SLOT_KEY_PREFIX + choiceKey
        const answered = answers[key]

        if (answered !== undefined) {
          return answered[0] as ZoneSlotId | undefined
        }

        const slots = Array.from(new Set(choice.availableSlotIds))

        if (slots.length <= 1) {
          return slots[0]
        }

        throw new NeedsChoice(key, { ...choice, availableSlotIds: slots })
      },
    }

    try {
      return resolve(input, choices)
    } catch (error) {
      if (!(error instanceof NeedsChoice)) {
        throw error
      }

      return pause(input, key, answers, error)
    }
  }

  return {
    key,
    resolve: (input) => run(input, {}),
    resume(input: EffectHandlerResumeInput): EffectHandlerResumeResult {
      const saved = input.continuation.script

      if (saved?.pendingKey === undefined) {
        return {
          ok: false,
          code: 'invalid_action_reference',
          message: `Continuation ${input.continuation.continuationId} has no pending choice.`,
        }
      }

      const wantsSlot = saved.pendingKey.startsWith(SLOT_KEY_PREFIX)
      const answer = readAnswer(input.response, wantsSlot)

      if (answer === undefined) {
        return {
          ok: false,
          code: 'invalid_response',
          message: wantsSlot
            ? 'This choice expects exactly one circle.'
            : 'This choice expects a selection of cards.',
        }
      }

      const definition = definitions().find(
        (candidate) => candidate.id === input.continuation.effectDefinitionId,
      )

      if (definition === undefined) {
        return {
          ok: false,
          code: 'invalid_action_reference',
          message: `Effect ${input.continuation.effectDefinitionId} is not registered.`,
        }
      }

      return run(
        {
          currentState: input.currentState,
          queueItem: rebuildQueueItem(input.continuation, saved, definition),
          transitionId: input.transitionId,
          startingSequence: input.startingSequence,
          startingTimingWindowSequence: input.startingTimingWindowSequence,
        },
        { ...saved.vars, [saved.pendingKey]: answer },
      )
    },
  }
}

function readAnswer(
  response: EffectHandlerResumeInput['response'],
  wantsSlot: boolean,
): readonly string[] | undefined {
  if (wantsSlot) {
    const slotId =
      response.type === 'answer.zone' && response.selectedLocations.length === 1
        ? response.selectedLocations[0]!.slotId
        : undefined

    return slotId === undefined ? undefined : [slotId]
  }

  return response.type === 'answer.pieces'
    ? response.selectedPieceIds
    : undefined
}

function isSlotChoice(
  choice: HandlerPieceChoice | HandlerSlotChoice,
): choice is HandlerSlotChoice {
  return 'availableSlotIds' in choice
}

function buildRequest(
  needed: NeedsChoice,
  requestId: RequestId,
  context: NonNullable<GameChoiceRequest['context']>,
): GameChoiceRequest {
  const { choice } = needed
  const prompt = choice.prompt === undefined ? {} : { prompt: choice.prompt }

  if (isSlotChoice(choice)) {
    const request: ChooseZoneRequest = {
      requestId,
      type: 'choose.zone',
      responderPlayerId: choice.responderPlayerId,
      purpose: 'effect',
      ...prompt,
      visibility: 'public',
      minSelections: 1,
      maxSelections: 1,
      eligibleZones: [
        { zoneId: choice.zoneId, availableSlotIds: choice.availableSlotIds },
      ],
      context,
    }

    return request
  }

  const request: ChoosePiecesRequest = {
    requestId,
    type: 'choose.pieces',
    responderPlayerId: choice.responderPlayerId,
    purpose: choice.purpose,
    ...prompt,
    visibility: choice.visibility ?? 'public',
    minSelections: choice.min,
    maxSelections: choice.max,
    eligiblePieceIds: choice.eligiblePieceIds,
    ...(choice.fromZoneIds === undefined
      ? {}
      : { fromZoneIds: choice.fromZoneIds }),
    allowPass: choice.min === 0,
    context: {
      ...context,
      relatedPieceIds: Array.from(
        new Set([
          ...(context.relatedPieceIds ?? []),
          ...choice.eligiblePieceIds,
        ]),
      ),
    },
  }

  return request
}

function pause(
  input: EffectHandlerInput,
  handlerKey: EffectHandlerKey,
  answers: HandlerAnswers,
  needed: NeedsChoice,
): EffectHandlerResult {
  const step = Object.keys(answers).length
  const requestId =
    `${input.transitionId}:handler-request:${needed.key}:${step}` as RequestId
  const continuationId =
    `${input.transitionId}:handler-continuation:${needed.key}:${step}` as EffectContinuationId
  const sourceActionId =
    input.queueItem.triggerEvent.sourceActionId ??
    (input.transitionId as unknown as ActionId)
  const sourcePieceId = input.queueItem.sourcePieceId!
  const { choice } = needed
  const request = buildRequest(needed, requestId, {
    sourceActionId,
    effectContinuationId: continuationId,
    relatedPieceIds: [sourcePieceId],
  })
  const script: ScriptContinuationState = {
    handlerKey,
    pc: 0,
    // Slot answers are stored as plain ids next to piece answers.
    vars: answers as ScriptContinuationState['vars'],
    pendingKey: needed.key,
    triggerEventSequence: input.queueItem.triggerEvent.sequence,
  }
  const continuation: EffectContinuationState = {
    continuationId,
    requestId,
    sourceActionId,
    sourcePieceId,
    effectDefinitionId: input.queueItem.effectDefinition.id,
    actorPlayerId: choice.responderPlayerId,
    operationIndex: 0,
    operationKinds: OPERATION_KINDS,
    script,
  }
  const state: GameState = {
    ...input.currentState,
    status: 'awaiting_choice',
    pendingRequests: [request, ...input.currentState.pendingRequests],
    effectContinuations: [
      ...(input.currentState.effectContinuations ?? []),
      continuation,
    ],
  }

  return { ok: true, state, events: [], timingWindows: [] }
}

function rebuildQueueItem(
  continuation: EffectContinuationState,
  saved: ScriptContinuationState,
  definition: EffectDefinition,
): EffectResolutionQueueItem {
  // Handlers read only the source action and sequence of the trigger event.
  const triggerEvent = {
    eventId: `${continuation.continuationId}:trigger`,
    type: 'effect.resolved',
    sequence: saved.triggerEventSequence ?? 0,
    sourceActionId: continuation.sourceActionId,
    origin: { kind: 'system', system: 'automatic-flow' },
    effectDefinitionId: definition.id,
    sourcePieceId: continuation.sourcePieceId,
    operationKinds: [],
  } as unknown as GameEvent

  return {
    itemId:
      `${continuation.continuationId}:item` as EffectResolutionQueueItemId,
    insertionSequence: 0,
    depth: 0,
    effectDefinitionId: definition.id,
    effectDefinition: definition,
    sourceKind: 'direct',
    sourcePieceId: continuation.sourcePieceId,
    triggerEvent,
    timingWindow: {
      sequence: 0,
      point: 'effect.resolve',
      phase: 'after',
    } as unknown as EffectResolutionQueueItem['timingWindow'],
  }
}
