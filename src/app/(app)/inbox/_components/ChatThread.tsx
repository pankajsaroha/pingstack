'use client';

import { Fragment, useRef, useState, useEffect, useCallback, useMemo } from 'react';
import { User, Loader2, MessageCircle, Trash2, ChevronLeft, Users, Check, ChevronDown, Copy, X } from 'lucide-react';
import MessageBubble from './MessageBubble';
import DateSeparator from './DateSeparator';
import ChatComposer from './ChatComposer';
import TemplateSelector from './TemplateSelector';
import ContactAvatar from '@/components/ContactAvatar';
import { formatSeparatorDate, copyToClipboard, getCopyableMessageText } from './utils';

interface ChatThreadProps {
  activeConversation: any | null;
  messages: any[];
  messagesContactId?: string | null;
  loadingMessages?: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  sending: boolean;
  uploading: boolean;
  windowError: boolean;
  newMessage: string;
  stagedFile: File | null;
  showTemplates: boolean;
  templates: any[];
  teams?: any[];
  members?: any[];
  tenant: any;
  selectedMessageIds: Set<string>;
  messagesEndRef: React.RefObject<HTMLDivElement | null>;
  chatContainerRef: React.RefObject<HTMLDivElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onScroll: (e: React.UIEvent<HTMLDivElement>) => void;
  onMessageChange: (msg: string) => void;
  onSend: (e: React.FormEvent) => void;
  onSendTemplate: (template: any, vars: Record<string, string>) => void;
  onAssignConversation?: (contactId: string, teamId: string | null, assignedUserId: string | null) => void;
  onFileSelect: () => void;
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onClearFile: () => void;
  onToggleTemplates: () => void;
  onCloseTemplates: () => void;
  onToggleMessageSelect: (id: string) => void;
  onDeleteMessage: (id: string) => void;
  onBulkDelete: () => void;
  onClearSelection: () => void;
  onBackMobile: () => void;
}

// Measured element component that updates height maps
function MeasuredItem({
  id,
  children,
  onMeasure,
}: {
  id: string;
  children: React.ReactNode;
  onMeasure: (id: string, height: number) => void;
}) {
  const elementRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!elementRef.current) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        onMeasure(id, entry.contentRect.height);
      }
    });
    observer.observe(elementRef.current);
    return () => observer.disconnect();
  }, [id, onMeasure]);

  return <div ref={elementRef}>{children}</div>;
}

export default function ChatThread({
  activeConversation,
  messages,
  messagesContactId = null,
  loadingMessages = false,
  loadingMore,
  sending,
  uploading,
  windowError,
  newMessage,
  stagedFile,
  showTemplates,
  templates,
  teams = [],
  members = [],
  tenant,
  selectedMessageIds,
  messagesEndRef,
  chatContainerRef,
  fileInputRef,
  onScroll,
  onMessageChange,
  onSend,
  onSendTemplate,
  onAssignConversation,
  onFileSelect,
  onFileChange,
  onClearFile,
  onToggleTemplates,
  onCloseTemplates,
  onToggleMessageSelect,
  onDeleteMessage,
  onBulkDelete,
  onClearSelection,
  onBackMobile,
}: ChatThreadProps) {
  const [scrollTop, setScrollTop] = useState(0);
  const [containerHeight, setContainerHeight] = useState(600);
  const [showAssignMenu, setShowAssignMenu] = useState(false);
  const [copiedSelected, setCopiedSelected] = useState(false);
  const assignButtonRef = useRef<HTMLButtonElement>(null);
  const assignMenuRef = useRef<HTMLDivElement>(null);
  const measuredHeightsRef = useRef<Record<string, number>>({});
  const [renderTrigger, setRenderTrigger] = useState(0);
  const scrolledContactIdRef = useRef<string | null>(null);

  // Structural conversation-isolation guarantee: never render messages unless their owning
  // contactId matches the currently active conversation
  const activeContactId = activeConversation?.contact?.id ?? null;
  const isMessagesForActiveContact = Boolean(
    activeContactId && messagesContactId === activeContactId
  );
  const safeMessages = isMessagesForActiveContact ? messages : [];
  const showMessagesLoader = loadingMessages || !isMessagesForActiveContact;

  const handleCopySelected = async () => {
    const selectedMsgs = safeMessages.filter((m: any) => selectedMessageIds.has(m.id));
    const texts = selectedMsgs
      .map((m: any) => getCopyableMessageText(m))
      .filter((t: any): t is string => Boolean(t));
    if (texts.length === 0) return;
    const combined = texts.join('\n\n');
    const success = await copyToClipboard(combined);
    if (success) {
      setCopiedSelected(true);
      setTimeout(() => {
        setCopiedSelected(false);
        onClearSelection();
      }, 1200);
    }
  };

  // Close assignment popup on outside click or Escape key
  useEffect(() => {
    if (!showAssignMenu) return;

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (assignButtonRef.current && assignButtonRef.current.contains(target)) {
        return;
      }
      if (assignMenuRef.current && assignMenuRef.current.contains(target)) {
        return;
      }
      setShowAssignMenu(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowAssignMenu(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [showAssignMenu]);

  // Reset measurements & close popup when shifting conversations
  useEffect(() => {
    setShowAssignMenu(false);
    measuredHeightsRef.current = {};
    setRenderTrigger(0);
    setScrollTop(0);
    scrolledContactIdRef.current = null;
  }, [activeContactId]);

  // Ensure viewport lands on latest message once the active conversation's messages are ready
  useEffect(() => {
    if (!activeContactId || showMessagesLoader || safeMessages.length === 0) return;

    if (scrolledContactIdRef.current !== activeContactId && chatContainerRef?.current) {
      scrolledContactIdRef.current = activeContactId;
      requestAnimationFrame(() => {
        if (chatContainerRef.current) {
          chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight;
          setScrollTop(chatContainerRef.current.scrollTop);
        }
      });
    }
  }, [activeContactId, showMessagesLoader, safeMessages.length, chatContainerRef]);

  // Track container height changes
  useEffect(() => {
    if (!chatContainerRef || !chatContainerRef.current) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.height > 0) {
          setContainerHeight(entry.contentRect.height);
        }
      }
    });
    observer.observe(chatContainerRef.current);
    return () => observer.disconnect();
  }, [chatContainerRef]);

  const onMeasure = useCallback((id: string, height: number) => {
    if (measuredHeightsRef.current[id] === height) return;
    measuredHeightsRef.current[id] = height;
    setRenderTrigger((v) => v + 1);
  }, []);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
    onScroll(e);
  };



  // Build flat items list: separating message bubbles and date headers
  const { listItems, cumulativeHeights, dateHeaders, totalHeight } = useMemo(() => {
    const listItems: { type: 'message' | 'date'; id: string; data: any }[] = [];
    let lastDateString = '';
    safeMessages.forEach((msg) => {
      const msgDateString = new Date(msg.created_at).toDateString();
      if (msgDateString !== lastDateString) {
        listItems.push({
          type: 'date',
          id: `date-${msgDateString}`,
          data: msg.created_at,
        });
        lastDateString = msgDateString;
      }
      listItems.push({ type: 'message', id: msg.id, data: msg });
    });

    // Calculate cumulative heights and offsets
    const cumulativeHeights: number[] = [];
    let currentSum = 0;
    const dateHeaders: { id: string; dateString: string; offset: number; height: number }[] = [];

    for (let i = 0; i < listItems.length; i++) {
      cumulativeHeights.push(currentSum);
      const item = listItems[i];
      const itemHeight =
        measuredHeightsRef.current[item.id] || (item.type === 'date' ? 44 : 110);

      if (item.type === 'date') {
        dateHeaders.push({
          id: item.id,
          dateString: item.data,
          offset: currentSum,
          height: itemHeight
        });
      }
      currentSum += itemHeight;
    }
    return { listItems, cumulativeHeights, dateHeaders, totalHeight: currentSum };
  }, [safeMessages, renderTrigger]);

  if (!activeConversation) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-zinc-400 dark:text-zinc-600 space-y-3">
        <div className="w-14 h-14 bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700/60 rounded-xl flex items-center justify-center">
          <MessageCircle className="w-7 h-7 text-zinc-400" />
        </div>
        <p className="font-bold text-xs uppercase tracking-wider">Select a conversation to begin chatting</p>
      </div>
    );
  }

  // Determine active sticky date header based on scrollTop
  let activeDateHeader: typeof dateHeaders[0] | null = null;
  let pushY = 0;

  for (let i = 0; i < dateHeaders.length; i++) {
    const header = dateHeaders[i];
    if (header.offset <= scrollTop + 8) {
      activeDateHeader = header;

      const nextHeader = dateHeaders[i + 1];
      if (nextHeader) {
        const distance = nextHeader.offset - (scrollTop + 8);
        if (distance < 44) {
          pushY = 44 - distance;
        }
      }
    }
  }

  // Determine viewport slice
  let startIndex = 0;
  while (
    startIndex < cumulativeHeights.length - 1 &&
    cumulativeHeights[startIndex + 1] < scrollTop
  ) {
    startIndex++;
  }
  startIndex = Math.max(0, startIndex - 5); // Buffer of 5 items above

  let endIndex = startIndex;
  const viewportBottom = scrollTop + containerHeight;
  while (
    endIndex < cumulativeHeights.length &&
    cumulativeHeights[endIndex] < viewportBottom
  ) {
    endIndex++;
  }
  endIndex = Math.min(cumulativeHeights.length, endIndex + 5); // Buffer of 5 items below

  const visibleItems = listItems.slice(startIndex, endIndex);

  return (
    <>
      {/* Header */}
      <div className="h-14 sm:h-16 px-4 sm:px-6 border-b border-zinc-200 dark:border-zinc-800 flex items-center bg-white/90 dark:bg-zinc-900/90 backdrop-blur-md z-10 sticky top-0 justify-between">
        {/* Mobile Selection Action Bar (dedicated full-width bar when messages are selected) */}
        {selectedMessageIds.size > 0 && (
          <div className="flex sm:hidden items-center justify-between w-full min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={onClearSelection}
                className="p-1.5 -ml-1 text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer shrink-0"
                title="Cancel selection"
                aria-label="Cancel selection"
              >
                <X className="w-5 h-5" />
              </button>
              <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100 truncate">
                {selectedMessageIds.size} Selected
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleCopySelected}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors shadow-2xs ${
                  copiedSelected
                    ? 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : 'border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-700/80 text-zinc-700 dark:text-zinc-200'
                }`}
                title="Copy selected messages"
              >
                {copiedSelected ? (
                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                ) : (
                  <Copy className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400" />
                )}
                <span>{copiedSelected ? 'Copied' : 'Copy'}</span>
              </button>

              <button
                type="button"
                onClick={onBulkDelete}
                className="flex items-center gap-1.5 px-3 py-1.5 border border-red-500/25 bg-red-500/10 hover:bg-red-500/20 text-red-600 dark:text-red-400 rounded-lg text-xs font-semibold cursor-pointer transition-colors shadow-2xs"
                title="Delete selected messages"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete</span>
              </button>
            </div>
          </div>
        )}

        {/* Standard Contact Info (visible on desktop; hidden on mobile when messages are selected) */}
        <div className={`items-center min-w-0 ${selectedMessageIds.size > 0 ? 'hidden sm:flex' : 'flex'}`}>
          <button
            onClick={onBackMobile}
            className="md:hidden p-1.5 -ml-1.5 mr-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
          <ContactAvatar
            name={activeConversation.contact.name}
            phone={activeConversation.contact.phone_number}
            avatarUrl={activeConversation.contact.avatar_url}
            size="sm"
            className="mr-3"
          />
          <div className="truncate">
            <h3 className="font-bold text-zinc-900 dark:text-zinc-100 tracking-tight truncate text-xs sm:text-sm">
              {activeConversation.contact.name || 'Anonymous Client'}
            </h3>
            <p className="text-[10px] text-zinc-400 dark:text-zinc-500 font-mono truncate mt-0.5">
              {activeConversation.contact.phone_number}
            </p>
          </div>
        </div>

        {/* Header Right Actions (visible on desktop; hidden on mobile when messages are selected) */}
        <div className={`items-center space-x-2 sm:space-x-3 ${selectedMessageIds.size > 0 ? 'hidden sm:flex' : 'flex'}`}>
          {/* Assignment dropdown (Progressive disclosure: visible only if teams exist or multiple members exist) */}
          {(teams.length > 0 || members.length > 1) && activeConversation?.contact?.id && (() => {
            const currentAssignment = activeConversation.assignment;
            const currentTeamId = currentAssignment?.team_id || null;
            const currentUserId = currentAssignment?.assigned_user_id || null;

            const assignedTeam = teams.find(t => t.id === currentTeamId) || currentAssignment?.team;
            const assignedUser = members.find(m => m.id === currentUserId) || currentAssignment?.assigned_user;

            const triggerText = assignedTeam?.name
              ? `${assignedTeam.name}${assignedUser?.name ? ` • ${assignedUser.name}` : ''}`
              : (assignedUser?.name || 'Unassigned');

            return (
              <div className="relative">
                <button
                  ref={assignButtonRef}
                  type="button"
                  onClick={() => setShowAssignMenu(v => !v)}
                  className="flex items-center gap-1.5 px-2.5 py-1 bg-zinc-50 dark:bg-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-700/80 border border-zinc-200 dark:border-zinc-700/80 rounded-lg text-[11px] font-medium text-zinc-700 dark:text-zinc-300 transition-colors cursor-pointer"
                  title="Assign conversation to team or member"
                >
                  <Users className="w-3.5 h-3.5 text-zinc-500" />
                  <span className="truncate max-w-[120px] sm:max-w-[160px]">
                    {triggerText}
                  </span>
                  <ChevronDown className={`w-3 h-3 text-zinc-400 transition-transform duration-150 ${showAssignMenu ? 'rotate-180' : ''}`} />
                </button>

                {/* Assignment popover */}
                {showAssignMenu && (
                  <div
                    ref={assignMenuRef}
                    className="absolute right-0 top-full mt-1 w-64 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl shadow-xl z-50 p-2 text-xs animate-in fade-in zoom-in-95 duration-100"
                    onClick={e => e.stopPropagation()}
                  >
                    {teams.length > 0 && (
                      <>
                        <div className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                          Assign to Team
                        </div>
                        <div className="space-y-0.5 mb-2">
                          <button
                            type="button"
                            onClick={() => {
                              onAssignConversation?.(activeConversation.contact.id, null, currentUserId);
                              setShowAssignMenu(false);
                            }}
                            className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center justify-between transition-colors cursor-pointer"
                          >
                            <span className="text-zinc-600 dark:text-zinc-400">No Team</span>
                            {!currentTeamId && <Check className="w-3.5 h-3.5 text-indigo-600" />}
                          </button>
                          {teams.map(t => (
                            <button
                              key={t.id}
                              type="button"
                              onClick={() => {
                                onAssignConversation?.(activeConversation.contact.id, t.id, currentUserId);
                                setShowAssignMenu(false);
                              }}
                              className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center justify-between transition-colors cursor-pointer"
                            >
                              <span className="flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-200">
                                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: t.color || '#4F46E5' }} />
                                {t.name}
                              </span>
                              {currentTeamId === t.id && <Check className="w-3.5 h-3.5 text-indigo-600" />}
                            </button>
                          ))}
                        </div>
                      </>
                    )}

                    {members.length > 1 && (
                      <>
                        <div className="border-t border-zinc-100 dark:border-zinc-800 pt-1.5 px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                          Assign to Agent
                        </div>
                        <div className="space-y-0.5 max-h-36 overflow-y-auto custom-scrollbar">
                          <button
                            type="button"
                            onClick={() => {
                              onAssignConversation?.(activeConversation.contact.id, currentTeamId, null);
                              setShowAssignMenu(false);
                            }}
                            className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center justify-between transition-colors cursor-pointer"
                          >
                            <span className="text-zinc-600 dark:text-zinc-400">Unassigned</span>
                            {!currentUserId && <Check className="w-3.5 h-3.5 text-indigo-600" />}
                          </button>
                          {members.map(m => (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() => {
                                onAssignConversation?.(activeConversation.contact.id, currentTeamId, m.id);
                                setShowAssignMenu(false);
                              }}
                              className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center justify-between transition-colors cursor-pointer"
                            >
                              <span className="truncate text-zinc-800 dark:text-zinc-200">{m.name}</span>
                              {currentUserId === m.id && <Check className="w-3.5 h-3.5 text-indigo-600" />}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Bulk-delete & Copy toolbar (desktop only when selection active) */}
          {selectedMessageIds.size > 0 && (
            <div className="flex items-center space-x-2 sm:space-x-3">
              <span className="text-[11px] font-bold text-zinc-500 dark:text-zinc-400">{selectedMessageIds.size} Selected</span>
              <button
                type="button"
                onClick={onClearSelection}
                className="text-[10px] font-bold uppercase text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 tracking-wider cursor-pointer px-2 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-md transition-colors"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={handleCopySelected}
                className={`flex items-center px-2.5 sm:px-3 py-1.5 border rounded-lg text-[10px] sm:text-xs font-bold uppercase tracking-wider cursor-pointer transition-colors ${copiedSelected
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                    : 'border-indigo-500/20 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-600 dark:text-indigo-400'
                  }`}
                title="Copy selected message"
              >
                {copiedSelected ? (
                  <Check className="w-3.5 h-3.5 mr-1 text-emerald-500" />
                ) : (
                  <Copy className="w-3.5 h-3.5 mr-1" />
                )}
                <span>{copiedSelected ? 'Copied' : 'Copy'}</span>
              </button>
              <button
                type="button"
                onClick={onBulkDelete}
                className="flex items-center px-3 py-1.5 border border-red-500/20 bg-red-500/5 hover:bg-red-500/10 text-red-600 dark:text-red-400 rounded-lg text-[10px] sm:text-xs font-bold uppercase tracking-wider cursor-pointer transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5 mr-1" />
                <span className="hidden sm:inline">Delete selected</span>
                <span className="sm:hidden">Delete</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Messages scroll area */}
      <div
        ref={chatContainerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-3 sm:space-y-4 relative custom-scrollbar bg-transparent overflow-x-hidden"
      >
        {loadingMore && (
          <div className="flex justify-center py-4">
            <Loader2 className="w-5 h-5 animate-spin text-zinc-400" />
          </div>
        )}

        {/* Floating Sticky Date Separator */}
        {activeDateHeader && (
          <div
            style={{
              position: 'sticky',
              top: '8px',
              zIndex: 30,
              pointerEvents: 'none',
              display: 'flex',
              justifyContent: 'center',
              height: 0,
              overflow: 'visible',
              transform: `translateY(${-pushY}px)`
            }}
          >
            <span className="bg-white/95 dark:bg-zinc-800/95 backdrop-blur-md border border-zinc-200 dark:border-zinc-700 px-3 py-1 rounded-full text-[10px] font-mono text-zinc-600 dark:text-zinc-300 shadow-2xs">
              {formatSeparatorDate(activeDateHeader.dateString)}
            </span>
          </div>
        )}

        {showMessagesLoader ? (
          <div className="h-full flex flex-col items-center justify-center text-zinc-400 dark:text-zinc-500 space-y-2">
            <Loader2 className="w-5 h-5 animate-spin text-zinc-400 dark:text-zinc-500" />
            <span className="text-[11px] font-medium tracking-wide">Loading messages...</span>
          </div>
        ) : safeMessages.length === 0 ? (
          <div className="h-full flex items-center justify-center text-zinc-400 dark:text-zinc-600 text-xs font-bold uppercase tracking-widest">
            Session initialized
          </div>
        ) : (
          <div
            style={{
              height: totalHeight,
              width: '100%',
              position: 'relative',
            }}
          >
            {visibleItems.map((item: any, index: number) => {
              const idx = startIndex + index;
              const topOffset = cumulativeHeights[idx] || 0;

              return (
                <div
                  key={item.id}
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    top: topOffset,
                  }}
                >
                  <MeasuredItem id={item.id} onMeasure={onMeasure}>
                    {item.type === 'date' ? (
                      <DateSeparator dateString={item.data} />
                    ) : (
                      <MessageBubble
                        msg={item.data}
                        contactId={activeConversation?.contact?.id}
                        isSelected={selectedMessageIds.has(item.id)}
                        selectionActive={selectedMessageIds.size > 0}
                        onToggleSelect={onToggleMessageSelect}
                        onDelete={onDeleteMessage}
                      />
                    )}
                  </MeasuredItem>
                </div>
              );
            })}
          </div>
        )}
        <div ref={messagesEndRef} style={{ height: 1 }} />
      </div>

      {/* Composer */}
      <ChatComposer
        tenant={tenant}
        windowError={windowError}
        sending={sending}
        uploading={uploading}
        newMessage={newMessage}
        stagedFile={stagedFile}
        showTemplates={showTemplates}
        onMessageChange={onMessageChange}
        onSend={onSend}
        onFileSelect={onFileSelect}
        onFileChange={onFileChange}
        onClearFile={onClearFile}
        onToggleTemplates={onToggleTemplates}
        fileInputRef={fileInputRef}
      />

      {/* Template overlay */}
      {showTemplates && (
        <TemplateSelector
          templates={templates}
          sending={sending}
          onSend={onSendTemplate}
          onClose={onCloseTemplates}
        />
      )}
    </>
  );
}
