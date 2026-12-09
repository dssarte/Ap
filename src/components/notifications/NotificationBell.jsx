import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Bell, Check, Trash2 } from "lucide-react";
import { format } from "date-fns";

// Notifications that open a screen when clicked. Only CAPAR ones for now:
// older ticket notifications carry links to pages that don't exist.
const openableLink = (notif) => (typeof notif?.link === 'string' && notif.link.startsWith('/Capar') ? notif.link : null);

export default function NotificationBell({ userEmail }) {
  const [notifications, setNotifications] = useState([]);
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  useEffect(() => {
  if (!userEmail) {
    setNotifications([]);
    return;
  }

  loadNotifications();

  const unsubscribe = base44.entities.Notification.subscribe((event) => {
    const changedRow = event?.new || event?.old || event?.data;

    if (changedRow?.user_email === userEmail) {
      loadNotifications();
      // A CAPAR moved: refresh the menu badge and the Overview card.
      if (changedRow?.type === 'capar') {
        queryClient.invalidateQueries({ queryKey: ['capar-queue'] });
        queryClient.invalidateQueries({ queryKey: ['capars'] });
      }
    }
  });

  return () => {
    if (typeof unsubscribe === "function") {
      unsubscribe();
    }
  };
}, [userEmail]);

const loadNotifications = async () => {
  if (!userEmail) {
    setNotifications([]);
    return;
  }

  try {
    const allNotifs = await base44.entities.Notification.filter(
      { user_email: userEmail },
      "-created_date",
      20
    );

    setNotifications(Array.isArray(allNotifs) ? allNotifs : []);
  } catch (error) {
    console.error("Failed to load notifications:", error);
    setNotifications([]);
  }
};

  const markAsRead = async (id) => {
    await base44.entities.Notification.update(id, { is_read: true });
    loadNotifications();
  };

  const deleteNotification = async (id) => {
    await base44.entities.Notification.delete(id);
    loadNotifications();
  };

  const markAllAsRead = async () => {
    const unreadIds = notifications.filter(n => !n.is_read).map(n => n.id);
    for (const id of unreadIds) {
      await base44.entities.Notification.update(id, { is_read: true });
    }
    loadNotifications();
  };

  const openNotification = (notif) => {
    const link = openableLink(notif);
    if (!link) return;
    setOpen(false);
    if (!notif.is_read) {
      base44.entities.Notification.update(notif.id, { is_read: true }).then(loadNotifications).catch(() => {});
    }
    navigate(link);
  };

  const unreadCount = notifications.filter(n => !n.is_read).length;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}>
          <Bell className="w-5 h-5" />
          {unreadCount > 0 && (
            <Badge className="absolute -top-1 -right-1 h-5 w-5 flex items-center justify-center p-0 text-xs bg-red-500 hover:bg-red-600">
              {unreadCount > 9 ? '9+' : unreadCount}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[calc(100vw-1rem)] max-w-96 p-0" align="end" sideOffset={10}>
        <div className="flex items-center justify-between p-4 border-b">
          <h3 className="font-semibold text-slate-900">Notifications</h3>
          {unreadCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={markAllAsRead}
              className="text-xs text-[#1fd655] hover:text-[#1bd64d]"
            >
              Mark all read
            </Button>
          )}
        </div>
        <div className="max-h-96 overflow-y-auto">
          {notifications.length === 0 ? (
            <div className="p-8 text-center text-slate-500">
              <Bell className="w-12 h-12 mx-auto mb-2 opacity-30" />
              <p className="text-sm">No notifications</p>
            </div>
          ) : (
            notifications.map((notif) => {
              const link = openableLink(notif);
              const content = (
                <>
                  <p className="font-medium text-sm text-slate-900 mb-1">
                    {notif.title}
                  </p>
                  <p className="text-xs text-slate-600 mb-2">{notif.message}</p>
                  <p className="text-xs text-slate-400">
                    {format(new Date(notif.created_date), 'MMM d, h:mm a')}
                    {link && <span className="ml-2 font-semibold text-emerald-700">Open CAPAR ›</span>}
                  </p>
                </>
              );
              return (
              <div
                key={notif.id}
                className={`p-4 border-b hover:bg-slate-50 transition-colors ${
                  !notif.is_read ? 'bg-blue-50/50' : ''
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    {link ? (
                      <button type="button" onClick={() => openNotification(notif)} className="block w-full text-left">
                        {content}
                      </button>
                    ) : content}
                  </div>
                  <div className="flex gap-1">
                    {!notif.is_read && (
                      <Button
                        variant="ghost"
                        size="icon"
                      onClick={() => markAsRead(notif.id)}
                      className="h-7 w-7"
                      aria-label={`Mark ${notif.title} as read`}
                      >
                        <Check className="w-3 h-3" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => deleteNotification(notif.id)}
                      className="h-7 w-7 text-red-500 hover:text-red-700"
                      aria-label={`Delete notification: ${notif.title}`}
                    >
                      <Trash2 className="w-3 h-3" />
                    </Button>
                  </div>
                </div>
              </div>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
