import type { createDbClient } from '@web-vg/db'

import {
  MATCH_ROOM_UPDATED_EVENT,
  matchRoomUpdateChannelName,
} from './room-update-channel'

type DbClient = ReturnType<typeof createDbClient>

/**
 * Tells every client watching the room that it changed. Best effort: clients
 * keep a slow poll as fallback, so a failed broadcast only delays an update.
 */
export async function broadcastMatchRoomUpdated(
  client: DbClient,
  roomId: string,
  roomRevision: number,
): Promise<void> {
  const channel = client.channel(matchRoomUpdateChannelName(roomId))

  try {
    // httpSend only adds `Authorization` once the socket has a token, and a
    // server client never connects; without it Realtime rejects the request.
    await client.realtime.setAuth()
    await channel.httpSend(
      MATCH_ROOM_UPDATED_EVENT,
      { roomRevision },
      { timeout: 2_000 },
    )
  } catch {
    // Ignored: the polling fallback picks the change up.
  } finally {
    await client.removeChannel(channel)
  }
}
