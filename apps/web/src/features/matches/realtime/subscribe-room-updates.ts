'use client'

import { REALTIME_SUBSCRIBE_STATES } from '@supabase/supabase-js'

import { createSupabaseBrowserClient } from '@/lib/supabase/browser'

import {
  MATCH_ROOM_UPDATED_EVENT,
  matchRoomUpdateChannelName,
  readMatchRoomUpdatedPayload,
} from './room-update-channel'

export interface RoomUpdateSubscriptionHandlers {
  readonly onUpdate: (roomRevision: number) => void
  readonly onConnectionChange: (connected: boolean) => void
}

/** Returns an unsubscribe function, or undefined when push is unavailable. */
export type SubscribeToRoomUpdates = (
  roomId: string,
  handlers: RoomUpdateSubscriptionHandlers,
) => (() => void) | undefined

export const subscribeToRoomUpdates: SubscribeToRoomUpdates = (
  roomId,
  handlers,
) => {
  let client: ReturnType<typeof createSupabaseBrowserClient>

  try {
    client = createSupabaseBrowserClient()
  } catch {
    // No Supabase config (tests, misconfigured env): polling still works.
    return undefined
  }

  const channel = client
    .channel(matchRoomUpdateChannelName(roomId))
    .on('broadcast', { event: MATCH_ROOM_UPDATED_EVENT }, (message) => {
      const payload = readMatchRoomUpdatedPayload(message.payload)

      if (payload !== undefined) {
        handlers.onUpdate(payload.roomRevision)
      }
    })
    .subscribe((status) => {
      handlers.onConnectionChange(
        status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED,
      )
    })

  return () => {
    handlers.onConnectionChange(false)
    void client.removeChannel(channel)
  }
}
