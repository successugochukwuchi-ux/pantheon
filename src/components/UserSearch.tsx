import React, { useState, useEffect, useRef } from 'react';
import { UserProfile } from '../types';
import { Input } from './ui/input';
import { Search, Loader2, X, Copy } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { cn } from '../lib/utils';
import { searchUsers } from '../lib/userSearch';

export const UserSearch: React.FC<{ className?: string }> = ({ className }) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [results, setResults] = useState<UserProfile[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const trimmed = searchTerm.trim();

    if (trimmed.length < 2) {
      setResults([]);
      setIsOpen(false);
      setIsSearching(false);
      return;
    }

    const delayDebounceFn = setTimeout(async () => {
      setIsSearching(true);
      try {
        const matchedUsers = await searchUsers(trimmed, 6);
        if (!cancelled) {
          setResults(matchedUsers);
          setIsOpen(true);
        }
      } catch (error) {
        console.error("Search error:", error);
        if (!cancelled) {
          toast.error('Search failed. Please try again.');
        }
      } finally {
        if (!cancelled) {
          setIsSearching(false);
        }
      }
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(delayDebounceFn);
    };
  }, [searchTerm]);

  const handleSearch = (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = searchTerm.trim();
    if (trimmed.length >= 2) {
      setIsOpen(false);
      navigate(`/search?q=${encodeURIComponent(trimmed)}`);
    }
  };

  return (
    <div className={cn("relative w-full max-w-md", className)} ref={searchRef}>
      <form onSubmit={handleSearch} className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          type="text"
          placeholder="Search students by username or ID..."
          className="pl-10 pr-10 h-10 bg-muted/50 border-none focus-visible:ring-1 focus-visible:ring-primary"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onFocus={() => searchTerm.trim().length >= 2 && setIsOpen(true)}
        />
        {searchTerm && (
          <button 
            type="button"
            onClick={() => setSearchTerm('')}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </form>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            className="absolute top-full left-0 right-0 mt-2 bg-card border rounded-xl shadow-2xl overflow-hidden z-[100]"
          >
            <div className="p-2">
              {isSearching ? (
                <div className="flex items-center justify-center py-8 text-muted-foreground">
                  <Loader2 className="h-5 w-5 animate-spin mr-2" />
                  <span className="text-sm">Searching...</span>
                </div>
              ) : results.length > 0 ? (
                <div className="space-y-1">
                  <p className="px-3 py-2 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
                    Search Results
                  </p>
                  {results.map((user) => (
                    <div
                      key={user.uid}
                      role="button"
                      tabIndex={0}
                      className="w-full flex items-center gap-3 p-3 rounded-lg hover:bg-accent transition-colors text-left group cursor-pointer focus:outline-none focus:ring-1 focus:ring-primary"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setIsOpen(false);
                          setSearchTerm('');
                          navigate(`/profile/${user.uid}`);
                        }
                      }}
                      onClick={() => {
                        setIsOpen(false);
                        setSearchTerm('');
                        navigate(`/profile/${user.uid}`);
                      }}
                    >
                      <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center text-primary shrink-0 overflow-hidden border">
                        <img 
                          src={user.photoURL || `https://api.dicebear.com/7.x/avataaars/svg?seed=${user.username || user.uid}`} 
                          alt={user.username}
                          className="w-full h-full object-cover"
                          referrerPolicy="no-referrer"
                        />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-bold truncate group-hover:text-primary transition-colors">
                            {user.username || 'Anonymous'}
                          </p>
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground uppercase">Lvl {user.academicLevel || `${user.level}00`}</span>
                        </div>
                        <div className="flex flex-col gap-1 mt-0.5">
                          <div className="flex items-center gap-2 allow-copy">
                            <p className="text-[10px] text-muted-foreground font-mono">
                              ID: {user.studentId || 'N/A'}
                            </p>
                            {user.studentId && (
                              <button 
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  navigator.clipboard.writeText(user.studentId);
                                  toast.success('Student ID copied!');
                                }}
                                className="p-1 hover:bg-primary/10 rounded transition-colors"
                              >
                                <Copy className="h-2.5 w-2.5 text-primary" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                  <button
                    onClick={handleSearch}
                    className="w-full p-2 text-xs text-center text-primary font-bold hover:underline border-t mt-1"
                  >
                    See all results for "{searchTerm}"
                  </button>
                </div>
              ) : (
                <div className="py-8 text-center text-muted-foreground">
                  <p className="text-sm">No students found matching "{searchTerm}"</p>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
