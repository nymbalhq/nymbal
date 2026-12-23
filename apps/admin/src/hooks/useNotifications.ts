import { create } from 'zustand'
import type { BellNotification } from '@/types'

interface NotificationsStore {
  notifications: BellNotification[]
  unreadCount: number
  pushNotification: (n: Omit<BellNotification, 'id' | 'at' | 'read'>) => void
  markAllRead: () => void
  clearAll: () => void
}

export const useNotifications = create<NotificationsStore>((set) => ({
  notifications: [],
  unreadCount: 0,

  pushNotification: (n) => {
    const notification: BellNotification = {
      ...n,
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      read: false,
    }
    set((state) => ({
      notifications: [notification, ...state.notifications].slice(0, 50),
      unreadCount: state.unreadCount + 1,
    }))
  },

  markAllRead: () => {
    set((state) => ({
      notifications: state.notifications.map((n) => ({ ...n, read: true })),
      unreadCount: 0,
    }))
  },

  clearAll: () => {
    set({ notifications: [], unreadCount: 0 })
  },
}))
