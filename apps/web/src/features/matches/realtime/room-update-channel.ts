/**
 * Push sync for match rooms. After the server persists a room change it
 * broadcasts only the new room revision on a per-room channel; clients that
 * see a newer revision fetch their own projected snapshot through the normal
 * authenticated route. The broadcast carries no game state, so a public
 * channel reveals nothing a player could not already infer.
 */
export const MATCH_ROOM_UPDATED_EVENT = 'room-updated'

export function matchRoomUpdateChannelName(roomId: string): string {
  return `match-room-updates:${roomId}`
}

export interface MatchRoomUpdatedPayload {
  readonly roomRevision: number
}

export function readMatchRoomUpdatedPayload(
  payload: unknown,
): MatchRoomUpdatedPayload | undefined {
  if (typeof payload !== 'object' || payload === null) {
    return undefined
  }

  const roomRevision = (payload as { roomRevision?: unknown }).roomRevision

  return typeof roomRevision === 'number' && Number.isSafeInteger(roomRevision)
    ? { roomRevision }
    : undefined
}
