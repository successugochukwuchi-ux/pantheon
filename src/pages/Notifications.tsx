import React, { useState, useEffect } from 'react';
import { collection, query, where, getDocs, updateDoc, doc, writeBatch, deleteDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { useAuth } from '../contexts/AuthContext';
import { Card, CardContent } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Bell, Newspaper, CheckCircle, BookOpen, AlertCircle, Trash2, Check, X } from 'lucide-react';
import { cn } from '../lib/utils';
import { Notification, Announcement } from '../types';
import { useNavigate } from 'react-router-dom';
import { useTitle } from '../hooks/useTitle';
import { toast } from 'sonner';

export default function Notifications() {
  useTitle('Notifications');
  const navigate = useNavigate();
  const { user, profile } = useAuth();
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [readAnnouncements, setReadAnnouncements] = useState<string[]>([]);
  const [clearedAnnouncements, setClearedAnnouncements] = useState<string[]>([]);

  useEffect(() => {
    try {
      const savedRead = localStorage.getItem(`read_announcements_${user?.uid}`);
      if (savedRead) {
        const parsed = JSON.parse(savedRead);
        setReadAnnouncements(Array.isArray(parsed) ? parsed : []);
      }
    } catch {
      setReadAnnouncements([]);
    }

    try {
      const savedCleared = localStorage.getItem(`cleared_announcements_${user?.uid}`);
      if (savedCleared) {
        const parsed = JSON.parse(savedCleared);
        setClearedAnnouncements(Array.isArray(parsed) ? parsed : []);
      }
    } catch {
      setClearedAnnouncements([]);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;

    // Specific notifications
    const q = query(
      collection(db, 'notifications'),
      where('userId', '==', user.uid)
    );

    getDocs(q).then((snapshot) => {
      const notifs = snapshot.docs
        .map(doc => ({ id: doc.id, ...doc.data() } as Notification));
      setNotifications(notifs);
    }).catch((err) => {
      console.error("Error fetching notifications:", err);
    });

    // General announcements
    getDocs(collection(db, 'announcements')).then((snapshot) => {
      const allAnn = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Announcement));
      
      // Filter based on user profile
      const userUni = (profile?.At || 'futo').toLowerCase().trim();
      const filtered = allAnn.filter(ann => {
        // University restriction check: if announcement has At, it must match user's At
        if (ann.At && (!profile || ann.At.toLowerCase().trim() !== userUni)) {
          return false;
        }

        if (ann.targetType === 'all') return true;
        if (ann.targetType === 'uid' && ann.targetValue === user.uid) return true;
        if (!profile) return false;
        if (ann.targetType === 'level' && ann.targetValue === profile.level) return true;
        if (ann.targetType === 'academicLevel' && ann.targetValue === profile.academicLevel) return true;
        if (ann.targetType === 'department' && ann.targetValue === profile.department) return true;
        if (ann.targetType === 'level_dept') {
          return ann.targetValue === `${profile.academicLevel}_${profile.department}`;
        }
        return false;
      });
      setAnnouncements(filtered);
    }).catch((err) => {
      console.error("Error fetching announcements:", err);
    });
  }, [user, profile]);

  const allMessages = [
    ...notifications.map(n => ({ ...n, isAnnouncement: false })),
    ...announcements
      .filter(a => !clearedAnnouncements.includes(a.id))
      .map(a => ({
        id: a.id,
        title: a.title,
        message: a.message,
        type: a.type,
        isRead: readAnnouncements.includes(a.id),
        createdAt: a.createdAt,
        isAnnouncement: true,
        link: undefined as string | undefined
      }))
  ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const markAsRead = async (id: string, isAnnouncement: boolean) => {
    if (isAnnouncement) {
      if (!readAnnouncements.includes(id)) {
        const next = [...readAnnouncements, id];
        setReadAnnouncements(next);
        localStorage.setItem(`read_announcements_${user?.uid}`, JSON.stringify(next));
      }
      return;
    }
    try {
      await updateDoc(doc(db, 'notifications', id), { isRead: true });
      setNotifications(prev => prev.map(n => (n.id === id ? { ...n, isRead: true } : n)));
    } catch (err) {
      console.error('Error marking notification as read:', err);
    }
  };

  const markAllAsRead = async () => {
    if (!user) return;
    
    try {
      const unread = notifications.filter(n => !n.isRead);
      for (let i = 0; i < unread.length; i += 400) {
        const batch = writeBatch(db);
        unread.slice(i, i + 400).forEach(n => {
          batch.update(doc(db, 'notifications', n.id), { isRead: true });
        });
        await batch.commit();
      }
      if (unread.length > 0) {
        setNotifications(prev => prev.map(n => ({ ...n, isRead: true })));
      }

      // Announcements
      const unreadAnnIds = announcements.filter(a => !readAnnouncements.includes(a.id)).map(a => a.id);
      if (unreadAnnIds.length > 0) {
        const next = [...new Set([...readAnnouncements, ...unreadAnnIds])];
        setReadAnnouncements(next);
        localStorage.setItem(`read_announcements_${user?.uid}`, JSON.stringify(next));
      }
    } catch (err) {
      console.error('Error marking all notifications as read:', err);
      toast.error('Failed to mark all read');
    }
  };

  const clearAllNotifications = async () => {
    if (!user) return;
    
    try {
      // 1. Delete specific notifications in chunks <= 400
      for (let i = 0; i < notifications.length; i += 400) {
        const batch = writeBatch(db);
        notifications.slice(i, i + 400).forEach(n => {
          batch.delete(doc(db, 'notifications', n.id));
        });
        await batch.commit();
      }
      if (notifications.length > 0) {
        setNotifications([]);
      }

      // 2. Hide current announcements
      const currentAnnIds = announcements.map(a => a.id);
      if (currentAnnIds.length > 0) {
        const nextCleared = [...new Set([...clearedAnnouncements, ...currentAnnIds])];
        setClearedAnnouncements(nextCleared);
        localStorage.setItem(`cleared_announcements_${user.uid}`, JSON.stringify(nextCleared));
      }
      
      toast.success('Notification history cleared');
    } catch (err) {
      console.error('Error clearing notifications:', err);
      toast.error('Failed to clear notifications');
    }
  };

  const deleteNotification = async (id: string, isAnnouncement: boolean) => {
    if (isAnnouncement) {
      const nextCleared = [...new Set([...clearedAnnouncements, id])];
      setClearedAnnouncements(nextCleared);
      localStorage.setItem(`cleared_announcements_${user?.uid}`, JSON.stringify(nextCleared));
      toast.success('Announcement hidden');
      return;
    }
    try {
      await deleteDoc(doc(db, 'notifications', id));
      setNotifications(prev => prev.filter(n => n.id !== id));
      toast.success('Notification deleted');
    } catch (err) {
      console.error('Error deleting notification:', err);
      toast.error('Failed to delete notification');
    }
  };

  const getIcon = (type: string) => {
    switch (type) {
      case 'news': return <Newspaper className="h-4 w-4 text-blue-500" />;
      case 'verification': return <CheckCircle className="h-4 w-4 text-green-500" />;
      case 'material': return <BookOpen className="h-4 w-4 text-purple-500" />;
      default: return <AlertCircle className="h-4 w-4 text-orange-500" />;
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight">Notifications</h1>
          <p className="text-muted-foreground">Stay updated with the latest activity.</p>
        </div>
        <div className="flex items-center gap-2">
          {allMessages.some(n => !n.isRead) && (
            <Button variant="outline" size="sm" onClick={markAllAsRead} className="gap-2">
              <Check className="h-4 w-4" /> Mark all read
            </Button>
          )}
          {allMessages.length > 0 && (
            <Button variant="ghost" size="sm" onClick={clearAllNotifications} className="gap-2 text-destructive hover:text-destructive hover:bg-destructive/10">
              <Trash2 className="h-4 w-4" /> Clear history
            </Button>
          )}
        </div>
      </div>

      <div className="grid gap-4">
        {allMessages.length > 0 ? (
          allMessages.map(notif => (
            <Card key={notif.id} className={cn("transition-colors group", !notif.isRead && "border-primary/50 bg-primary/5")}>
              <CardContent className="p-6">
                <div className="flex gap-4">
                  <div className="mt-1 p-2 rounded-full bg-background border">
                    {getIcon(notif.type)}
                  </div>
                  <div className="flex-1 space-y-1">
                    <div className="flex items-center justify-between">
                      <div className="flex flex-col">
                        <h3 className={cn("font-semibold", !notif.isRead && "text-primary")}>{notif.title}</h3>
                        {notif.isAnnouncement && <Badge variant="secondary" className="w-fit text-[8px] h-3 px-1 mt-0.5">Announcement</Badge>}
                      </div>
                      <div className="flex items-center gap-4">
                        <span className="text-xs text-muted-foreground">{new Date(notif.createdAt).toLocaleDateString()}</span>
                        <Button variant="ghost" size="icon" onClick={() => deleteNotification(notif.id, notif.isAnnouncement)} className="h-6 w-6 opacity-0 group-hover:opacity-100 transition-opacity">
                          <X className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                    <p className="text-sm text-muted-foreground">{notif.message}</p>
                    <div className="flex items-center justify-between mt-4">
                      {notif.link ? (
                        <Button
                          variant="link"
                          size="sm"
                          className="p-0 h-auto"
                          onClick={async () => {
                            await markAsRead(notif.id, notif.isAnnouncement);
                            if (notif.link) navigate(notif.link);
                          }}
                        >
                          View Details
                        </Button>
                      ) : <div />}
                      {!notif.isRead && (
                        <Button variant="ghost" size="sm" onClick={() => markAsRead(notif.id, notif.isAnnouncement)} className="h-8 text-xs">
                          Mark as read
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))
        ) : (
          <Card>
            <CardContent className="py-12 text-center text-muted-foreground">
              <Bell className="h-12 w-12 mx-auto mb-4 opacity-20" />
              <p>No notifications yet.</p>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
