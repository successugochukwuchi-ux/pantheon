import React, { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { doc, getDoc, onSnapshot, collection, query, where, orderBy, limit, getDocs } from 'firebase/firestore';
import { db } from '../firebase';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '../components/ui/card';
import { Avatar, AvatarFallback, AvatarImage } from '../components/ui/avatar';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { 
  ArrowLeft, 
  Calendar, 
  Award, 
  Users, 
  BookOpen, 
  Shield, 
  UserPlus, 
  MessageSquare, 
  UserMinus, 
  Clock, 
  Copy,
  User as UserIcon,
  Loader2
} from 'lucide-react';
import { UserProfile, CBTSession, Course } from '../types';
import { useAuth } from '../contexts/AuthContext';
import { deleteDoc } from 'firebase/firestore';
import { toast } from 'sonner';
import {
  sendFriendRequest,
  cancelFriendRequest,
  acceptFriendRequest,
  rejectFriendRequest,
} from '../lib/friends';

export default function PublicProfile() {
  const { userId } = useParams<{ userId: string }>();
  const navigate = useNavigate();
  const { user: currentUser, profile: currentProfile, systemConfig } = useAuth();
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [recentCBT, setRecentCBT] = useState<CBTSession[]>([]);
  const [courses, setCourses] = useState<Record<string, Course>>({});
  const [loading, setLoading] = useState(true);
  const [friendStatus, setFriendStatus] = useState<'none' | 'pending_sent' | 'pending_received' | 'declined' | 'friends'>('none');
  const [friendshipId, setFriendshipId] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [friendActionLoading, setFriendActionLoading] = useState(false);

  useEffect(() => {
    if (!userId || !currentUser || currentUser.uid === userId) return;

    let currentFriendshipId: string | null = null;
    let sentReq: { id: string; status: string } | null = null;
    let recvReq: { id: string; status: string } | null = null;

    const recomputeStatus = () => {
      if (currentFriendshipId) {
        setFriendStatus('friends');
        setFriendshipId(currentFriendshipId);
        setRequestId(null);
      } else if (sentReq && sentReq.status === 'pending') {
        setFriendStatus('pending_sent');
        setFriendshipId(null);
        setRequestId(sentReq.id);
      } else if (recvReq && recvReq.status === 'pending') {
        setFriendStatus('pending_received');
        setFriendshipId(null);
        setRequestId(recvReq.id);
      } else if (sentReq && sentReq.status === 'declined') {
        setFriendStatus('declined');
        setFriendshipId(null);
        setRequestId(sentReq.id);
      } else {
        setFriendStatus('none');
        setFriendshipId(null);
        setRequestId(null);
      }
    };

    const qFriends = query(collection(db, 'friendships'), where('uids', 'array-contains', currentUser.uid));
    const unsubFriends = onSnapshot(qFriends, (snapshot) => {
      const friendship = snapshot.docs.find((d) => (d.data().uids || []).includes(userId));
      currentFriendshipId = friendship ? friendship.id : null;
      recomputeStatus();
    }, (err) => {
      console.error('Friends fetch failed:', err);
    });

    const qReqSent = query(
      collection(db, 'friend_requests'),
      where('fromUid', '==', currentUser.uid),
      where('toUid', '==', userId)
    );
    const unsubSent = onSnapshot(qReqSent, (snapshot) => {
      const pendingDoc = snapshot.docs.find((d) => d.data().status === 'pending');
      const declinedDoc = snapshot.docs.find((d) => d.data().status === 'declined');
      if (pendingDoc) {
        sentReq = { id: pendingDoc.id, status: 'pending' };
      } else if (declinedDoc) {
        sentReq = { id: declinedDoc.id, status: 'declined' };
      } else {
        sentReq = null;
      }
      recomputeStatus();
    }, (err) => {
      console.error('Sent request listener failed:', err);
    });

    const qReqRecv = query(
      collection(db, 'friend_requests'),
      where('fromUid', '==', userId),
      where('toUid', '==', currentUser.uid)
    );
    const unsubRecv = onSnapshot(qReqRecv, (snapshot) => {
      const pendingDoc = snapshot.docs.find((d) => d.data().status === 'pending');
      recvReq = pendingDoc ? { id: pendingDoc.id, status: 'pending' } : null;
      recomputeStatus();
    }, (err) => {
      console.error('Received request listener failed:', err);
    });

    return () => {
      unsubFriends();
      unsubSent();
      unsubRecv();
    };
  }, [userId, currentUser]);

  useEffect(() => {
    if (!userId) return;

    const fetchData = async () => {
      setLoading(true);
      try {
        // Fetch Profile
        const userDoc = await getDoc(doc(db, 'users', userId));
        if (userDoc.exists()) {
          setProfile({ uid: userDoc.id, ...userDoc.data() } as UserProfile);
        } else {
          setLoading(false);
          return;
        }

        // Fetch Courses for session display - filter by semester if not admin
        const isAdminUser = currentProfile?.level === '3' || currentProfile?.level === '4' || currentProfile?.level === '5';
        let courseQ = query(collection(db, 'courses'));
        if (!isAdminUser) {
          if (systemConfig?.currentSemester && systemConfig.currentSemester !== 'none') {
            courseQ = query(
              collection(db, 'courses'),
              where('semester', '==', systemConfig.currentSemester)
            );
          }
        }
        
        const courseSnap = await getDocs(courseQ);
        const courseMap: Record<string, Course> = {};
        courseSnap.docs.forEach(doc => {
          courseMap[doc.id] = { id: doc.id, ...doc.data() } as Course;
        });
        setCourses(courseMap);

        // Fetch CBT Sessions (One-time) - simplified to avoid index requirement
        const q = query(
          collection(db, 'cbt_sessions'),
          where('userId', '==', userId),
          limit(20) // Increased limit to ensure we have enough to sort
        );

        const snapshot = await getDocs(q);
        const sessionData = snapshot.docs
          .map(doc => ({ id: doc.id, ...doc.data() } as CBTSession))
          .sort((a, b) => new Date(b.completedAt).getTime() - new Date(a.completedAt).getTime())
          .slice(0, 5); // Take top 5 after sorting
        setRecentCBT(sessionData);
        setLoading(false);
      } catch (err) {
        console.error("Profile fetch error:", err);
        setLoading(false);
      }
    };

    fetchData();
  }, [userId, currentProfile, systemConfig]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary"></div>
        <p className="text-muted-foreground animate-pulse">Retrieving student profile...</p>
      </div>
    );
  }

  if (!profile) return (
    <div className="text-center py-12 px-4">
      <div className="mb-4 inline-flex h-16 w-16 items-center justify-center rounded-full bg-muted">
        <UserIcon className="h-8 w-8 text-muted-foreground" />
      </div>
      <h2 className="text-xl font-semibold mb-2">Profile Not Found</h2>
      <p className="text-muted-foreground mb-6">The user you are looking for does not exist or has set their profile to private.</p>
      <Button variant="outline" onClick={() => navigate(-1)}>Go Back</Button>
    </div>
  );

  const isAdmin = profile.level === '3' || profile.level === '4' || profile.level === '5';

  return (
    <div className="space-y-8">
      <Button variant="ghost" onClick={() => navigate(-1)} className="gap-2">
        <ArrowLeft className="h-4 w-4" /> Back
      </Button>

      <div className="flex flex-col md:flex-row gap-8 items-start">
        <Card className="w-full md:w-80 shrink-0 overflow-hidden">
          <div className="h-24 bg-primary/10 w-full" />
          <CardContent className="relative pt-0 flex flex-col items-center text-center">
            <Avatar className="h-24 w-24 border-4 border-background -mt-12 mb-4">
              <AvatarImage src={profile.photoURL || `https://api.dicebear.com/7.x/avataaars/svg?seed=${profile.username}`} />
              <AvatarFallback>{(profile.username?.[0] || 'U').toUpperCase()}</AvatarFallback>
            </Avatar>
    <div className="space-y-1 mb-6">
      <h2 className="text-2xl font-bold">{profile.username}</h2>
      <div className="flex items-center justify-center gap-2">
        <Badge variant={isAdmin ? "destructive" : "secondary"} className="gap-1">
          {isAdmin && <Shield className="h-3 w-3" />}
          {isAdmin ? `Level ${profile.level}` : `${profile.academicLevel || profile.level} Level`}
        </Badge>
        {profile.isActivated && <Badge className="bg-green-500/10 text-green-500 border-green-500/20">Activated</Badge>}
      </div>
    </div>

    {currentUser && currentUser.uid !== userId && (
      <div className="flex flex-col w-full gap-2 mb-6">
        {friendStatus === 'friends' ? (
          <>
            <Button className="w-full gap-2" onClick={() => navigate(`/chat?uid=${userId}`)}>
              <MessageSquare className="h-4 w-4" /> Message
            </Button>
            <Button
              variant="outline"
              className="w-full gap-2 text-destructive hover:text-destructive"
              disabled={friendActionLoading}
              onClick={async () => {
                if (!friendshipId || friendActionLoading) return;
                setFriendActionLoading(true);
                try {
                  await deleteDoc(doc(db, 'friendships', friendshipId));
                  toast.info('Unfriended');
                } catch {
                  toast.error('Failed to unfriend');
                } finally {
                  setFriendActionLoading(false);
                }
              }}
            >
              <UserMinus className="h-4 w-4" /> Unfriend
            </Button>
          </>
        ) : friendStatus === 'pending_sent' ? (
          <div className="flex flex-col gap-2 w-full">
            <Button variant="outline" className="w-full gap-2" disabled>
              <Clock className="h-4 w-4" /> Request Pending
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="w-full text-muted-foreground hover:text-destructive"
              disabled={friendActionLoading}
              onClick={async () => {
                if (friendActionLoading) return;
                setFriendActionLoading(true);
                try {
                  await cancelFriendRequest({
                    currentUid: currentUser.uid,
                    toUid: userId,
                    requestId: requestId || undefined,
                  });
                  toast.info('Friend request cancelled');
                } catch {
                  toast.error('Failed to cancel request');
                } finally {
                  setFriendActionLoading(false);
                }
              }}
            >
              Cancel Request
            </Button>
          </div>
        ) : friendStatus === 'pending_received' ? (
          <div className="flex gap-2 w-full">
            <Button
              className="flex-1 gap-2"
              disabled={friendActionLoading}
              onClick={async () => {
                if (friendActionLoading) return;
                setFriendActionLoading(true);
                try {
                  await acceptFriendRequest({
                    currentUid: currentUser.uid,
                    fromUid: userId,
                    requestId: requestId || undefined,
                  });
                  toast.success('Friend request accepted!');
                } catch {
                  toast.error('Failed to accept request');
                } finally {
                  setFriendActionLoading(false);
                }
              }}
            >
              {friendActionLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Accept'}
            </Button>
            <Button
              variant="outline"
              className="flex-1"
              disabled={friendActionLoading}
              onClick={async () => {
                if (friendActionLoading) return;
                setFriendActionLoading(true);
                try {
                  await rejectFriendRequest({
                    currentUid: currentUser.uid,
                    fromUid: userId,
                    requestId: requestId || undefined,
                  });
                  toast.info('Friend request ignored');
                } catch {
                  toast.error('Failed to ignore request');
                } finally {
                  setFriendActionLoading(false);
                }
              }}
            >
              Ignore
            </Button>
          </div>
        ) : friendStatus === 'declined' ? (
          <Button variant="outline" className="w-full gap-2" disabled>
            <Clock className="h-4 w-4" /> Request Declined
          </Button>
        ) : (
          <Button
            className="w-full gap-2"
            disabled={friendActionLoading}
            onClick={async () => {
              if (friendActionLoading) return;
              setFriendActionLoading(true);
              try {
                const res = await sendFriendRequest({
                  fromUid: currentUser.uid,
                  fromName: currentProfile?.username || 'User',
                  fromPhoto: currentUser.photoURL || '',
                  toUid: userId,
                });
                if (res.status === 'sent') {
                  toast.success('Friend request sent!');
                } else if (res.status === 'already_sent') {
                  toast.info('Friend request is already pending.');
                } else if (res.status === 'already_received') {
                  toast.info('This student already sent you a friend request.');
                } else if (res.status === 'already_friends') {
                  toast.info('You are already friends.');
                } else if (res.status === 'declined') {
                  toast.info('Your previous friend request was declined.');
                }
              } catch (err) {
                toast.error('Failed to send request');
              } finally {
                setFriendActionLoading(false);
              }
            }}
          >
            {friendActionLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
            {friendActionLoading ? 'Sending...' : 'Add Friend'}
          </Button>
        )}
      </div>
    )}
            <div className="w-full space-y-3 py-4 border-t">
              <div className="bg-muted/50 p-2 rounded-lg relative group allow-copy">
                <p className="text-[10px] uppercase text-muted-foreground font-bold mb-1">Student ID</p>
                <div className="flex items-center justify-between">
                  <p className="font-mono text-sm font-bold tracking-wider">{profile.studentId}</p>
                  <Button 
                    variant="ghost" 
                    size="icon" 
                    className="h-6 w-6 text-primary" 
                    onClick={() => {
                      navigator.clipboard.writeText(profile.studentId);
                      toast.success('Student ID copied!');
                    }}
                  >
                    <Copy className="h-3 w-3" />
                  </Button>
                </div>
              </div>
              
              <div className="bg-muted/50 p-2 rounded-lg relative group allow-copy">
                <p className="text-[10px] uppercase text-muted-foreground font-bold mb-1">Firebase UID</p>
                <div className="flex items-center justify-between">
                  <p className="font-mono text-[10px] text-muted-foreground truncate max-w-[150px]">{profile.uid}</p>
                  <Button 
                    variant="ghost" 
                    size="icon" 
                    className="h-6 w-6 text-primary" 
                    onClick={() => {
                      navigator.clipboard.writeText(profile.uid);
                      toast.success('Firebase UID copied!');
                    }}
                  >
                    <Copy className="h-3 w-3" />
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-2">
                <div className="text-center">
                  <p className="text-[10px] uppercase text-muted-foreground font-bold">Referrals</p>
                  <p className="font-bold">{profile.referralCount || 0}</p>
                </div>
                <div className="text-center">
                  <p className="text-[10px] uppercase text-muted-foreground font-bold">Joined</p>
                  <p className="font-bold text-xs">{new Date(profile.createdAt).toLocaleDateString()}</p>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        <div className="flex-1 space-y-6 w-full">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Award className="h-5 w-5 text-orange-500" />
                Recent Achievements
              </CardTitle>
              <CardDescription>Latest CBT practice sessions and scores.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {recentCBT.length > 0 ? (
                  recentCBT.map(session => {
                    const course = courses[session.courseId];
                    const percentage = session.totalQuestions > 0 ? Math.round((session.score / session.totalQuestions) * 100) : 0;
                    return (
                      <div key={session.id} className="flex items-center justify-between p-3 rounded-lg bg-muted/30 border">
                        <div className="space-y-0.5">
                          <p className="font-bold text-sm">{course?.code || 'CBT'}</p>
                          <p className="text-xs text-muted-foreground">{new Date(session.completedAt).toLocaleDateString()}</p>
                        </div>
                        <div className="flex items-center gap-4">
                          <div className="text-right">
                            <p className="text-sm font-bold">{percentage}%</p>
                            <p className="text-[10px] text-muted-foreground">{session.score}/{session.totalQuestions}</p>
                          </div>
                          <div className="h-8 w-1 bg-primary/20 rounded-full overflow-hidden">
                            <div className="bg-primary w-full" style={{ height: `${percentage}%` }} />
                          </div>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <div className="py-8 text-center text-muted-foreground">
                    <BookOpen className="h-8 w-8 mx-auto mb-2 opacity-20" />
                    <p className="text-sm">No recent CBT activity.</p>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
