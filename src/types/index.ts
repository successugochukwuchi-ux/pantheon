export type UserLevel = '1' | '2' | '3' | '4' | '5';
export type Semester = '1st' | '2nd' | 'none';

export interface UserProfile {
  uid: string;
  studentId: string; // 11-digit numeric ID
  email: string;
  username?: string;
  username_lower?: string;
  department?: string;
  mobileNumber?: string;
  level: UserLevel;
  academicLevel?: string;
  isActivated: boolean;
  activatedViaPromo?: boolean;
  remainingsemesters?: number;
  remainingSemesters?: number;
  referralCount: number;
  referredBy?: string;
  isBanned?: boolean;
  banReason?: string;
  theme?: string;
  photoURL?: string;
  currentSessionId?: string;
  devices?: Array<{ id: string; semester: string; os?: string; addedAt: string }>;
  createdAt: string;
  At?: string; // University ID/code
  isOnboarded?: boolean;
  canTakeScreenshots?: boolean;
  screenshotAllowed?: boolean;
  accountNumber?: string;
  bankCode?: string;
  bankName?: string;
  accountName?: string;
  recipientCode?: string;
  walletBalance?: number;
  totalEarned?: number;
  totalWithdrawn?: number;
}

export interface University {
  id: string; // e.g. futo, unilag
  name: string;
  shortName: string;
  departments: Array<{ name: string; disciplineId: string | null }>;
  createdAt: string;
}

export interface Course {
  id: string;
  code: string;
  title: string;
  semester: '1st' | '2nd';
  level: string;
  department?: string; // If null/empty, it's a General Course
  units?: number; // Course units/credit units
  disabled?: boolean;
  createdAt: string;
  At?: string; // University ID/code
}

export interface Note {
  id: string;
  courseId: string;
  title: string;
  content: string;
  type: 'lecture' | 'past_question' | 'cbt';
  authorId: string;
  videoUrl?: string;
  createdAt: string;
  updatedAt?: string;
  At?: string; // University ID/code
}

export interface VideoQuestion {
  id: string;
  noteId: string;
  text: string;
  correctAnswer: string;
  incorrectAnswers: string[];
  createdAt: string;
}

export interface NewsItem {
  id: string;
  title: string;
  content: string;
  createdAt: string;
  At?: string;
}

export interface TelegramConfig {
  botToken: string;
  chatId: string;
  isActive: boolean;
  source?: string;
}

export interface SystemConfig {
  currentSemester: Semester;
  maintenanceMode: boolean;
  fluxEnabled?: boolean;
  updatedBy: string;
  updatedAt: string;
  standardPrice?: number;
  plusPrice?: number;
  standardWholesalePrice?: number;
  plusWholesalePrice?: number;
  activeSeasonId?: string | null;
  activeSeasonName?: string | null;
  deviceLimit?: number;
  referralThresholdForLevel2?: number;
}

export type BlockType = 'text' | 'math' | 'h1' | 'h2' | 'diagram' | 'table' | 'video' | 'bullet-list' | 'numbered-list' | 'question';

export interface NoteBlock {
  id: string;
  type: BlockType;
  content: string;
  settings?: {
    width?: number;
    height?: number;
    flipX?: boolean;
    flipY?: boolean;
    aspectRatio?: boolean;
    questionId?: string;
  };
}

export interface VerificationRequest {
  id: string;
  uid: string;
  code: string;
  status: 'pending' | 'approved' | 'rejected';
  timestamp: string;
  studentId?: string;
  username?: string;
}

export interface QuestionSheet {
  id: string;
  courseId: string;
  semester: '1st' | '2nd';
  academicLevel: string;
  year: string;
  isAvailable: boolean;
  createdAt: string;
  authorId: string;
  questions?: Question[];
  At?: string; // University ID/code
}

export interface Question {
  id: string;
  sheetId: string;
  courseId: string;
  text: string;
  correctAnswer: string;
  incorrectAnswers: string[];
  explanation?: string;
  order: number;
  authorId: string;
  createdAt: string;
  options?: string[];
}

export interface CBTSession {
  id: string;
  userId: string;
  courseId: string;
  score: number;
  totalQuestions: number;
  timeSpent: number;
  isTimed: boolean;
  duration: number;
  completedAt: string;
}

export interface ActivationCode {
  id: string;
  code: string;
  isUsed: boolean;
  usedBy?: string;
  usedByStudentId?: string;
  usedAt?: string;
  createdBy: string;
  createdAt: string;
  type?: 'standard' | 'plus';
  assignedTo?: string;
  assignedToStudentId?: string;
  owner?: string;
  At?: string; // University ID/code
  // Vendor Commission & On-Demand / Bulk Extensions
  isOnDemand?: boolean;
  commissionEarned?: boolean;
  commissionAmount?: number;
  commissionCreditedAt?: string;
  isBulkRestocked?: boolean;
  paymentReference?: string;
  paymentProvider?: string;
  orderId?: string;
  price?: number;
  // Lending System Extensions (Legacy/Historical)
  isLent?: boolean;
  lentWholesalePrice?: number;
  settled?: boolean;
  settledAt?: string;
  settledBy?: string;
  settlementId?: string;
  dueDate?: string;
  loanDays?: number;
  lentAt?: string;
  lentBy?: string;
  recalledAt?: string;
}

export interface WalletTransaction {
  id: string;
  vendorId: string;
  vendorStudentId?: string;
  type: 'commission' | 'withdrawal' | 'bulk_purchase';
  amount: number;
  pinCode?: string;
  activatedByStudentId?: string;
  transferCode?: string;
  reference?: string;
  status?: 'pending' | 'success' | 'failed';
  description: string;
  createdAt: string;
}

export interface PaystackConfig {
  publicKey: string;
  secretKey: string;
  mode?: 'test' | 'live';
  updatedAt?: string;
}

export interface LendingSettlement {
  id: string;
  vendorUid: string;
  vendorStudentId: string;
  vendorUsername?: string;
  amount: number;
  clearedAt: string;
  clearedBy: string;
  clearedByStudentId?: string;
  clearedByLevel?: string;
  pinIds: string[];
  pinCount: number;
  At: string; // University ID/code
}

export interface Notification {
  id: string;
  userId: string;
  title: string;
  message: string;
  type: 'news' | 'verification' | 'material' | 'system' | 'announcement';
  isRead: boolean;
  link?: string;
  createdAt: string;
}

export type NotificationTarget = 'all' | 'level' | 'uid' | 'academicLevel' | 'department' | 'level_dept';

export interface Announcement {
  id: string;
  title: string;
  message: string;
  type: 'news' | 'material' | 'system' | 'announcement';
  targetType: NotificationTarget;
  targetValue: string; // e.g., '100', 'uid_123', 'Mechanical', '100_Mechanical'
  createdAt: string;
  authorId: string;
  At?: string;
}

export interface DiscussionMessage {
  id: string;
  courseId: string;
  userId: string;
  username: string;
  userLevel: string;
  userAcademicLevel?: string;
  text: string;
  referencedNoteId?: string;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  senderUid: string;
  senderName: string;
  senderPhotoURL?: string;
  text: string;
  referencedNoteId?: string;
  replyTo?: {
    messageId: string;
    text: string;
    senderName: string;
  };
  createdAt: string;
}

export interface ChatRoom {
  id: string;
  type: 'dm' | 'group';
  uids: string[];
  name?: string;
  lastMessage?: string;
  lastUpdatedAt?: string;
  typing?: { [uid: string]: boolean };
}

export interface PromoConfig {
  isActive: boolean;
  quota: number;
  count: number;
  updatedAt: string;
  updatedBy: string;
}

export interface AIConfig {
  provider: 'openrouter' | 'groq' | 'gemini' | 'openai' | 'custom';
  baseUrl?: string;
  model: string;
  apiKey: string;
  isActive: boolean;
  updatedAt: string;
  updatedBy: string;
}

export interface SplitAIConfig {
  chat: AIConfig;
  creator: AIConfig;
}

export interface Report {
  id: string;
  reporterId: string;
  reporterName: string;
  chatId: string;
  chatType: 'dm' | 'group';
  targetUids: string[];
  reason: string;
  createdAt: string;
  status: 'pending' | 'resolved' | 'dismissed';
  evidence?: {
    id: string;
    senderUid: string;
    senderName: string;
    senderStudentId: string;
    text: string;
    createdAt: string;
  }[];
  contextBefore?: {
    id: string;
    senderUid: string;
    senderName: string;
    senderStudentId: string;
    text: string;
    createdAt: string;
  }[];
  contextAfter?: {
    id: string;
    senderUid: string;
    senderName: string;
    senderStudentId: string;
    text: string;
    createdAt: string;
  }[];
}

export interface Discipline {
  id: string;
  name: string;
  departments: string[];
  courses?: Record<string, 'allow' | 'lock'>;
  createdAt: string;
}

export type FeedbackType = 'Bug Report' | 'Feature Request' | 'General Feedback' | 'Academic Content Issue' | 'Platform Inquiry';
export type FeedbackStatus = 'pending' | 'reviewed' | 'resolved' | 'pushed_to_level5' | 'dismissed';

export interface FeedbackItem {
  id: string;
  uid: string;
  userId?: string;
  username: string;
  email: string;
  studentId?: string;
  department?: string;
  academicLevel?: string;
  level?: string;
  type: FeedbackType;
  subject?: string;
  message: string;
  status: FeedbackStatus;
  pushedToLevel5?: boolean;
  pushedAt?: string;
  pushedBy?: string;
  pushedByAdminLevel?: string;
  adminResponse?: string;
  respondedBy?: string;
  respondedAt?: string;
  createdAt: string;
  At: string; // University ID/code
}

export type McpProposalActionType =
  | 'create_note'
  | 'update_note'
  | 'create_question_sheet'
  | 'add_questions'
  | 'update_questions';

export type McpProposalStatus = 'pending' | 'approved' | 'rejected';

export interface McpTokenRecord {
  id: string;
  tokenId: string;
  tokenPrefix: string;
  tokenHash: string;
  label: string;
  adminUid: string;
  adminEmail: string;
  adminUsername: string;
  adminLevel: '4' | '5';
  At: string;
  createdAt: string;
  expiresAt: string;
  isRevoked: boolean;
  revokedAt?: string;
  lastUsedAt?: string;
}

export interface McpVerificationSummary {
  valid: boolean;
  errorCount: number;
  warningCount: number;
  totalBlocks: number;
  mathExpressionsChecked: number;
  mathErrors: number;
  questionsCount: number;
  issues: Array<{
    severity: 'error' | 'warning';
    category: string;
    code: string;
    line: number;
    tag?: string;
    message: string;
    snippet?: string;
    suggestion?: string;
  }>;
}

export interface McpProposal {
  id: string;
  actionType: McpProposalActionType;
  targetCollection: 'notes' | 'questionSheets';
  targetDocId?: string | null;
  courseId: string;
  courseCode: string;
  courseTitle: string;
  At: string;
  status: McpProposalStatus;
  baseHash: string;
  rationale: string;
  proposedPayload: Record<string, any>;
  beforeSnapshot?: Record<string, any> | null;
  diffSummary: {
    summaryText: string;
    blocksAdded?: number;
    blocksRemoved?: number;
    blocksModified?: number;
    questionsAffected?: number;
    plxPreview?: string;
    beforePlxPreview?: string;
  };
  verificationReport: McpVerificationSummary;
  createdByTokenId: string;
  createdByTokenLabel: string;
  createdByAdminUid: string;
  createdByAdminName: string;
  createdByAdminLevel: '4' | '5';
  createdAt: string;
  updatedAt?: string;
  revisionCount?: number;
  lastEditedByTokenId?: string;
  lastEditedByTokenLabel?: string;
  lastEditedByAdminUid?: string;
  lastEditedByAdminName?: string;
  lastEditedByTokenHash?: string;
  serverIntegrity?: string;
  reviewedByUid?: string;
  reviewedByName?: string;
  reviewedAt?: string;
  reviewReason?: string;
  appliedTargetId?: string;
}

export interface McpAuditLog {
  id: string;
  eventType:
    | 'token_minted'
    | 'token_revoked'
    | 'tool_call'
    | 'proposal_created'
    | 'proposal_updated'
    | 'proposal_deleted'
    | 'proposal_approved'
    | 'proposal_rejected';
  tokenId?: string;
  adminUid: string;
  At: string;
  toolName?: string;
  targetSummary: string;
  status: 'ok' | 'denied' | 'error';
  createdAt: string;
}


