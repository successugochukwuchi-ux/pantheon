import React, { useState, useEffect, useRef } from 'react';
import { collection, query, where, getDocs, doc, updateDoc, setDoc, addDoc, getDoc, orderBy } from 'firebase/firestore';
import { db, auth } from '../firebase';
import { useAuth } from '../contexts/AuthContext';
import {
  bootstrapAdminResources,
  fetchProxiedResource,
  fetchProxiedVideoQuestions,
  lookupProxiedUser,
  notifyProxiedMutation,
  ProxyAccessDeniedError,
  ProxyBackendUnavailableError,
} from '../lib/adminProxyClient';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { Badge } from './ui/badge';
import { toast } from 'sonner';
import { 
  ShieldCheck, School, BookOpen, DollarSign, Calendar, TrendingUp, Key, Plus, 
  List, Eye, EyeOff, FileDown, Loader2, Wand2, CheckCircle2, AlertTriangle, 
  Terminal, RefreshCw, XCircle, FileText, HelpCircle, Bot, Cpu, StopCircle,
  Camera, Smartphone, Lock, Unlock, CreditCard, Percent, Building2, Server, Mail, Radio, Play, Copy,
  Award, Users, Database
} from 'lucide-react';
import { jsPDF } from 'jspdf';
import * as XLSX from 'xlsx';
import { autoCorrectNoteContent, autoCorrectQuestionData, autoCorrectLatexSyntax } from '../lib/latexAutoCorrect';
import { healLatexWithHermesAI, healQuestionsWithHermesPLX } from '../services/aiService';
import { TakanoPayService } from '../services/takanoPayService';

interface UniversityItem {
  id: string;
  name: string;
  shortName: string;
  departments: string[];
}

interface DisciplineItem {
  id: string;
  name: string;
}

interface PriceHistoryRecord {
  id?: string;
  standardPrice: number;
  plusPrice: number;
  standardWholesalePrice?: number;
  plusWholesalePrice?: number;
  updatedAt: string;
}

export interface LatexCorrectionProgress {
  status: 'idle' | 'running' | 'completed' | 'error';
  stage: string;
  progressPercent: number;
  notesScanned: number;
  totalNotes: number;
  notesCorrected: number;
  sheetsScanned: number;
  totalSheets: number;
  sheetsCorrected: number;
  questionsScanned: number;
  totalQuestions: number;
  questionsCorrected: number;
  currentBatchNum?: number;
  totalBatchesCount?: number;
  currentDocument: string;
  logs: string[];
  errorMsg?: string;
  completedAt?: string;
}

export default function OverseerControl() {
  const { profile, user } = useAuth();

  // Elevate level 4 admin states
  const [elevateStudentId, setElevateStudentId] = useState('');
  const [elevateLoading, setElevateLoading] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [mergingQuestions, setMergingQuestions] = useState(false);
  const [mergeStats, setMergeStats] = useState<{
    status: 'idle' | 'running' | 'completed' | 'error';
    stage: string;
    progressPercent: number;
    sheetsMerged: number;
    questionsMerged: number;
    totalSheets: number;
    totalQuestions: number;
    currentSheetName?: string;
    currentStep: number;
    totalSteps: number;
    message?: string;
    errorMsg?: string;
    completedAt?: string;
  }>({
    status: 'idle',
    stage: 'Idle',
    progressPercent: 0,
    sheetsMerged: 0,
    questionsMerged: 0,
    totalSheets: 0,
    totalQuestions: 0,
    currentStep: 0,
    totalSteps: 5,
  });
  const [showMergeConfirmDialog, setShowMergeConfirmDialog] = useState(false);
  const [latexCorrecting, setLatexCorrecting] = useState(false);
  const [showLatexConfirmModal, setShowLatexConfirmModal] = useState(false);
  const [healingEngine, setHealingEngine] = useState<'hermes' | 'heuristic'>('hermes');
  const [activeModelName, setActiveModelName] = useState('Hermes AI (from Firebase)');
  const [latexProgress, setLatexProgress] = useState<LatexCorrectionProgress>({
    status: 'idle',
    stage: 'Idle',
    progressPercent: 0,
    notesScanned: 0,
    totalNotes: 0,
    notesCorrected: 0,
    sheetsScanned: 0,
    totalSheets: 0,
    sheetsCorrected: 0,
    questionsScanned: 0,
    totalQuestions: 0,
    questionsCorrected: 0,
    currentDocument: '',
    logs: []
  });
  const isCorrectingRef = useRef(false);
  const logContainerRef = useRef<HTMLDivElement>(null);

  // Auto-scroll logs to bottom whenever new log events arrive
  useEffect(() => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [latexProgress.logs]);

  // University creation states
  const [uniName, setUniName] = useState('');
  const [uniShortName, setUniShortName] = useState('');
  const [uniDeps, setUniDeps] = useState('');
  const [uniLoading, setUniLoading] = useState(false);
  const [universities, setUniversities] = useState<UniversityItem[]>([]);

  // Discipline creation states
  const [disciplineName, setDisciplineName] = useState('');
  const [disciplineLoading, setDisciplineLoading] = useState(false);
  const [disciplines, setDisciplines] = useState<DisciplineItem[]>([]);

  // Price and Paystack configuration states
  const [standardPrice, setStandardPrice] = useState(1000);
  const [plusPrice, setPlusPrice] = useState(2000);
  const [bulkStandardPrice, setBulkStandardPrice] = useState(800);
  const [bulkPlusPrice, setBulkPlusPrice] = useState(1500);
  const [vendorCommissionPercentage, setVendorCommissionPercentage] = useState(15);
  const [priceLoading, setPriceLoading] = useState(false);
  const [priceHistory, setPriceHistory] = useState<PriceHistoryRecord[]>([]);

  // Mobile Screenshot Authorization states
  const [screenshotTargetStudentId, setScreenshotTargetStudentId] = useState('');
  const [screenshotLoading, setScreenshotLoading] = useState(false);
  const [searchedScreenshotUser, setSearchedScreenshotUser] = useState<any | null>(null);
  const [screenshotAllowedUsers, setScreenshotAllowedUsers] = useState<any[]>([]);

  // Revenue states
  const [revUni, setRevUni] = useState('');
  const [revYear, setRevYear] = useState(new Date().getFullYear().toString());
  const [revMonth, setRevMonth] = useState((new Date().getMonth() + 1).toString());
  const [revLoading, setRevLoading] = useState(false);
  const [calculatedRevenue, setCalculatedRevenue] = useState<{
    standardTransferred: number;
    standardUsedDirect: number;
    plusTransferred: number;
    plusUsedDirect: number;
    lendingStandardCount: number;
    lendingPlusCount: number;
    bulkRestockStandardCount: number;
    bulkRestockPlusCount: number;
    onDemandStandardCount: number;
    takanoStandardCount: number;
    takanoPlusCount: number;
    takanoTotalRevenue: number;
    takanoOrdersCount: number;
    paystackStandardCount: number;
    paystackPlusCount: number;
    paystackTotalRevenue: number;
    standardTotalRevenue: number;
    plusTotalRevenue: number;
    lendingTotalRevenue: number;
    colodgeCommissionRevenue?: number;
    grandTotal: number;
    details: string[];
    pins: {
      code: string;
      type: 'standard' | 'plus';
      status: string;
      provider?: string;
      orderId?: string;
      payerName?: string;
      associatedId: string;
      timestamp: string;
      amount?: number;
    }[];
  } | null>(null);

  // Pin Records Audit Explorer Filters
  const [pinFilterCategory, setPinFilterCategory] = useState<'all' | 'takano' | 'paystack' | 'transferred' | 'used'>('all');
  const [pinFilterSearch, setPinFilterSearch] = useState('');

  // Overseer Browser-style active tab state
  const [overseerTab, setOverseerTab] = useState<'revenue' | 'pricing' | 'takano' | 'access' | 'universities'>('revenue');

  // Takano Pay & Bank Setup States
  const [takanoBankName, setTakanoBankName] = useState('PalmPay');
  const [takanoAccountNumber, setTakanoAccountNumber] = useState('');
  const [takanoAccountName, setTakanoAccountName] = useState('Takano Activation Pins Ltd');
  const [takanoImapHost, setTakanoImapHost] = useState('imap.gmail.com');
  const [takanoImapPort, setTakanoImapPort] = useState(993);
  const [takanoImapUser, setTakanoImapUser] = useState('');
  const [takanoImapPassword, setTakanoImapPassword] = useState('');
  const [takanoHasImapPassword, setTakanoHasImapPassword] = useState(false);
  const [takanoTargetSender, setTakanoTargetSender] = useState('');
  const [takanoLlmBaseUrl, setTakanoLlmBaseUrl] = useState('https://api.xkiro.com/v1');
  const [takanoLlmApiKey, setTakanoLlmApiKey] = useState('');
  const [takanoHasLlmApiKey, setTakanoHasLlmApiKey] = useState(false);
  const [takanoLlmModel, setTakanoLlmModel] = useState('qwen/qwen3.8-omni-flash:free');
  const [takanoScannerEnabled, setTakanoScannerEnabled] = useState(true);
  const [takanoScannerStatus, setTakanoScannerStatus] = useState<'STANDBY' | 'ACTIVE_SCANNING' | 'DISABLED'>('STANDBY');
  const [takanoActiveOrdersCount, setTakanoActiveOrdersCount] = useState<number>(0);
  const [takanoRenderBackendUrl, setTakanoRenderBackendUrl] = useState('https://colearn-backend-tzo9.onrender.com');
  const [takanoSaving, setTakanoSaving] = useState(false);
  const [takanoScanningNow, setTakanoScanningNow] = useState(false);
  const [takanoSimulateAmount, setTakanoSimulateAmount] = useState('');
  const [takanoSimulateSender, setTakanoSimulateSender] = useState('Test Payer');
  const [takanoSimulating, setTakanoSimulating] = useState(false);
  const [takanoAuditLogs, setTakanoAuditLogs] = useState<any[]>([]);
  const [takanoLoadingLogs, setTakanoLoadingLogs] = useState(false);
  const [testEmailSubject, setTestEmailSubject] = useState('');
  const [testEmailBody, setTestEmailBody] = useState('');
  const [testEmailSender, setTestEmailSender] = useState('');
  const [testEmailTesting, setTestEmailTesting] = useState(false);
  const [testEmailResult, setTestEmailResult] = useState<any>(null);

  // WebRTC TURN Relay (ExpressTURN) Credentials — stored in Firestore system/webrtc
  const [turnEnabled, setTurnEnabled] = useState(true);
  const [turnUrl, setTurnUrl] = useState('');
  const [turnUsername, setTurnUsername] = useState('');
  const [turnPassword, setTurnPassword] = useState('');
  const [turnHasSavedPassword, setTurnHasSavedPassword] = useState(false);
  const [turnShowPassword, setTurnShowPassword] = useState(false);
  const [turnSaving, setTurnSaving] = useState(false);

  // Student Device Limit Configuration — stored in Firestore system/config
  const [studentDeviceLimit, setStudentDeviceLimit] = useState<number>(2);
  const [deviceLimitSaving, setDeviceLimitSaving] = useState(false);

  const handleSaveDeviceLimit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedLimit = Math.floor(Number(studentDeviceLimit));
    if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
      toast.error('Please enter a valid student device limit between 1 and 50.');
      return;
    }
    setDeviceLimitSaving(true);
    try {
      await setDoc(
        doc(db, 'system', 'config'),
        {
          deviceLimit: parsedLimit,
          updatedBy: user?.email || user?.uid || 'overseer',
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      if (user) {
        void notifyProxiedMutation(user, [{ key: 'system:config', op: 'invalidate' }]);
      }
      setStudentDeviceLimit(parsedLimit);
      toast.success(`Student device limit updated to ${parsedLimit} ${parsedLimit === 1 ? 'device' : 'devices'} per semester.`);
    } catch (err: any) {
      console.error('Error saving student device limit:', err);
      toast.error(err.message || 'Failed to save student device limit');
    } finally {
      setDeviceLimitSaving(false);
    }
  };

  // Referral Threshold for Level 2 Upgrade — stored in Firestore system/config
  const [referralThreshold, setReferralThreshold] = useState<number>(5);
  const [referralThresholdSaving, setReferralThresholdSaving] = useState(false);

  const handleSaveReferralThreshold = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedThreshold = Math.floor(Number(referralThreshold));
    if (!Number.isFinite(parsedThreshold) || parsedThreshold < 1 || parsedThreshold > 100) {
      toast.error('Please enter a valid referral threshold between 1 and 100.');
      return;
    }
    setReferralThresholdSaving(true);
    try {
      await setDoc(
        doc(db, 'system', 'config'),
        {
          referralThresholdForLevel2: parsedThreshold,
          updatedBy: user?.email || user?.uid || 'overseer',
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      if (user) {
        void notifyProxiedMutation(user, [{ key: 'system:config', op: 'invalidate' }]);
      }
      setReferralThreshold(parsedThreshold);
      toast.success(`Referral threshold updated: ${parsedThreshold} activated ${parsedThreshold === 1 ? 'referral' : 'referrals'} required for Level 2.`);
    } catch (err: any) {
      console.error('Error saving referral threshold:', err);
      toast.error(err.message || 'Failed to save referral threshold');
    } finally {
      setReferralThresholdSaving(false);
    }
  };

  const handleSaveTurnConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (turnEnabled && (!turnUrl.trim() || !turnUsername.trim() || (!turnPassword.trim() && !turnHasSavedPassword))) {
      toast.error('Please enter TURN server address, username, and password (or disable TURN relay).');
      return;
    }
    setTurnSaving(true);
    try {
      const updateData: Record<string, any> = {
        enabled: turnEnabled,
        turnUrl: turnUrl.trim(),
        username: turnUsername.trim(),
        updatedAt: Date.now(),
        updatedBy: user?.email || user?.uid || 'overseer',
      };
      if (turnPassword.trim()) {
        updateData.password = turnPassword.trim();
      }
      await setDoc(
        doc(db, 'system', 'webrtc'),
        updateData,
        { merge: true }
      );
      if (user) {
        void notifyProxiedMutation(user, [{ key: 'system:webrtc', op: 'invalidate' }]);
      }
      if (turnPassword.trim()) {
        setTurnHasSavedPassword(true);
        setTurnPassword('');
      }
      toast.success('TURN relay credentials saved to Firestore (system/webrtc).');
    } catch (err: any) {
      console.error('Error saving TURN config:', err);
      toast.error(err.message || 'Failed to save TURN credentials');
    } finally {
      setTurnSaving(false);
    }
  };

  const handleResetTurnDefaults = () => {
    setTurnEnabled(true);
    setTurnUrl('free.expressturn.com:3478');
    setTurnUsername('');
    setTurnPassword('');
    setTurnHasSavedPassword(false);
    toast.info('Default ExpressTURN relay host loaded. Enter your TURN username and password, then click "Save TURN Credentials".');
  };

  const handleTestEmailParser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testEmailBody.trim()) {
      toast.error("Please enter email alert body text to test.");
      return;
    }
    setTestEmailTesting(true);
    try {
      const res = await TakanoPayService.testEmailParser({
        body: testEmailBody,
        subject: testEmailSubject,
        from: testEmailSender || 'alert@bank.com',
      });
      setTestEmailResult(res.result);
      fetchTakanoLogs();
      if (res.result?.isLegitimate) {
        toast.success(`Legitimate Alert Approved! Amount: ₦${res.result.amount?.toFixed(2)} | Test: ${res.result.isTest}`);
      } else {
        toast.error(`Alert Rejected: ${res.result?.rejectionReason || 'Missing authentic banking details.'}`);
      }
    } catch (err: any) {
      toast.error("Evaluation error: " + err.message);
    } finally {
      setTestEmailTesting(false);
    }
  };

  const fetchTakanoLogs = async () => {
    setTakanoLoadingLogs(true);
    try {
      const cfg = await TakanoPayService.getConfig().catch(() => null);
      if (cfg) {
        if (cfg.scannerStatus) setTakanoScannerStatus(cfg.scannerStatus);
        if (typeof cfg.activePendingCount === 'number') setTakanoActiveOrdersCount(cfg.activePendingCount);
      }
      const res = await TakanoPayService.getAuditLogs();
      if (res.success && Array.isArray(res.logs)) {
        setTakanoAuditLogs(res.logs);
      }
    } catch (err) {
      console.warn("Could not load Takano audit logs:", err);
    } finally {
      setTakanoLoadingLogs(false);
    }
  };

  const handleSaveTakanoConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedImapPass = takanoImapPassword.replace(/\s+/g, '');
    const cleanedLlmKey = takanoLlmApiKey.trim();
    if (!cleanedImapPass && !takanoHasImapPassword) {
      toast.error('Please enter an IMAP App Password.');
      return;
    }
    if (!cleanedLlmKey && !takanoHasLlmApiKey) {
      toast.error('Please enter an LLM API Key.');
      return;
    }

    setTakanoSaving(true);
    try {
      const payload: Record<string, any> = {
        bankName: takanoBankName.trim(),
        accountNumber: takanoAccountNumber.trim(),
        accountName: takanoAccountName.trim(),
        imapHost: takanoImapHost.trim(),
        imapPort: Number(takanoImapPort) || 993,
        imapUser: takanoImapUser.trim(),
        targetSender: takanoTargetSender.trim(),
        llmBaseUrl: takanoLlmBaseUrl.trim(),
        llmModel: takanoLlmModel.trim(),
        scannerEnabled: takanoScannerEnabled,
        renderBackendUrl: takanoRenderBackendUrl.trim()
      };
      if (cleanedImapPass) payload.imapPassword = cleanedImapPass;
      if (cleanedLlmKey) payload.llmApiKey = cleanedLlmKey;

      await setDoc(doc(db, 'system', 'takano_pay'), payload, { merge: true });
      await TakanoPayService.saveConfig(payload).catch(() => {});
      if (user) {
        void notifyProxiedMutation(user, [{ key: 'system:takano_pay', op: 'invalidate' }]);
      }

      if (cleanedImapPass) {
        setTakanoHasImapPassword(true);
        setTakanoImapPassword('');
      }
      if (cleanedLlmKey) {
        setTakanoHasLlmApiKey(true);
        setTakanoLlmApiKey('');
      }
      toast.success("Bank details & Takano credentials saved successfully in Firestore!");
    } catch (err: any) {
      console.error("Error saving Takano config:", err);
      toast.error(err.message || "Failed to save bank & Takano credentials");
    } finally {
      setTakanoSaving(false);
    }
  };

  const handleTriggerScanNow = async () => {
    setTakanoScanningNow(true);
    try {
      const res = await TakanoPayService.triggerScanNow();
      toast.success(`Scan completed: ${res.result?.newEmailsProcessed || 0} new emails processed.`);
      fetchTakanoLogs();
    } catch (err: any) {
      toast.error("Scan error: " + err.message);
    } finally {
      setTakanoScanningNow(false);
    }
  };

  const handleSimulateCredit = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(takanoSimulateAmount);
    if (!amt || isNaN(amt) || amt <= 0) {
      toast.error("Please enter a valid amount (e.g. 1802.45)");
      return;
    }
    setTakanoSimulating(true);
    try {
      const res = await TakanoPayService.simulateTestCredit(amt, takanoSimulateSender || "Overseer Test Alert");
      if (res.result?.matched) {
        toast.success(`Verified and matched Order ${res.result.orderId}! Generated ${res.result.pinsCount} PINs.`);
      } else {
        toast.info(`Credit of ₦${amt.toFixed(2)} recorded into buffer. No pending order had this exact kobo slot.`);
      }
      fetchTakanoLogs();
    } catch (err: any) {
      toast.error("Simulation error: " + err.message);
    } finally {
      setTakanoSimulating(false);
    }
  };

  const applyOverseerConfigState = (configData: any, tData: any, wData: any) => {
    if (configData) {
      setStandardPrice(configData.standardPrice ?? 1000);
      setPlusPrice(configData.plusPrice ?? 2000);
      setBulkStandardPrice(configData.bulkStandardPrice ?? configData.standardWholesalePrice ?? 800);
      setBulkPlusPrice(configData.bulkPlusPrice ?? configData.plusWholesalePrice ?? 1500);
      setVendorCommissionPercentage(configData.vendorCommissionPercentage ?? 15);
      const parsedLimit = Number(configData.deviceLimit);
      setStudentDeviceLimit(Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.floor(parsedLimit) : 2);
      const parsedReferralThreshold = Number(configData.referralThresholdForLevel2);
      setReferralThreshold(Number.isFinite(parsedReferralThreshold) && parsedReferralThreshold >= 1 ? Math.floor(parsedReferralThreshold) : 5);
    }
    if (tData) {
      if (tData.bankName) setTakanoBankName(tData.bankName);
      if (tData.accountNumber) setTakanoAccountNumber(tData.accountNumber);
      if (tData.accountName) setTakanoAccountName(tData.accountName);
      if (tData.imapHost) setTakanoImapHost(tData.imapHost);
      if (tData.imapPort) setTakanoImapPort(tData.imapPort);
      if (tData.imapUser) setTakanoImapUser(tData.imapUser);
      if (tData.imapPassword) setTakanoHasImapPassword(true);
      if (tData.targetSender) setTakanoTargetSender(tData.targetSender);
      if (tData.llmBaseUrl) setTakanoLlmBaseUrl(tData.llmBaseUrl);
      if (tData.llmApiKey) setTakanoHasLlmApiKey(true);
      if (tData.llmModel) setTakanoLlmModel(tData.llmModel);
      if (tData.renderBackendUrl) setTakanoRenderBackendUrl(tData.renderBackendUrl);
      if (typeof tData.scannerEnabled === 'boolean') setTakanoScannerEnabled(tData.scannerEnabled);
    }
    if (wData) {
      if (typeof wData.enabled === 'boolean') setTurnEnabled(wData.enabled);
      if (wData.turnUrl) setTurnUrl(wData.turnUrl);
      if (wData.username) setTurnUsername(wData.username);
      if (wData.password) setTurnHasSavedPassword(true);
    }
  };

  // Fetch initial data via Render proxy bootstrap (1 HTTP call, 0 redundant Firestore reads)
  const fetchData = async (forceRefresh = false) => {
    try {
      if (user) {
        try {
          const resMap = await bootstrapAdminResources(
            user,
            [
              'universities',
              'disciplines',
              'system:config',
              'system:takano_pay',
              'system:webrtc',
              'priceHistory',
              'users_screenshot',
            ],
            { refresh: forceRefresh, bypassBrowserCache: forceRefresh }
          );
          const uniList = (Array.isArray(resMap.universities) ? resMap.universities : []) as UniversityItem[];
          setUniversities(uniList);
          if (uniList.length > 0 && !revUni) {
            setRevUni(uniList[0].id);
          }
          const discList = (Array.isArray(resMap.disciplines) ? resMap.disciplines : []) as DisciplineItem[];
          setDisciplines(discList);
          applyOverseerConfigState(resMap['system:config'], resMap['system:takano_pay'], resMap['system:webrtc']);
          const historyList = (Array.isArray(resMap.priceHistory) ? resMap.priceHistory : []) as PriceHistoryRecord[];
          setPriceHistory(historyList);
          setScreenshotAllowedUsers(Array.isArray(resMap.users_screenshot) ? resMap.users_screenshot : []);
          return;
        } catch (proxyErr) {
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
        }
      }

      // Fallback when backend proxy is unavailable
      const uniSnap = await getDocs(collection(db, 'universities'));
      const uniList = uniSnap.docs.map(d => ({ id: d.id, ...d.data() } as UniversityItem));
      setUniversities(uniList);
      if (uniList.length > 0 && !revUni) {
        setRevUni(uniList[0].id);
      }

      const discSnap = await getDocs(collection(db, 'disciplines'));
      const discList = discSnap.docs.map(d => ({ id: d.id, ...d.data() } as DisciplineItem));
      setDisciplines(discList);

      const [configDoc, takanoDoc, webrtcDoc] = await Promise.all([
        getDoc(doc(db, 'system', 'config')),
        getDoc(doc(db, 'system', 'takano_pay')).catch(() => null),
        getDoc(doc(db, 'system', 'webrtc')).catch(() => null),
      ]);
      applyOverseerConfigState(
        configDoc.exists() ? configDoc.data() : null,
        takanoDoc && takanoDoc.exists() ? takanoDoc.data() : null,
        webrtcDoc && webrtcDoc.exists() ? webrtcDoc.data() : null
      );

      const historySnap = await getDocs(query(collection(db, 'priceHistory'), orderBy('updatedAt', 'desc')));
      const historyList = historySnap.docs.map(d => ({ id: d.id, ...d.data() } as PriceHistoryRecord));
      setPriceHistory(historyList);

      await fetchScreenshotUsers(forceRefresh);
    } catch (err) {
      console.error("Error loading overseer data:", err);
    }
  };

  const fetchScreenshotUsers = async (forceRefresh = false) => {
    try {
      if (user) {
        try {
          const list = await fetchProxiedResource<any[]>(user, 'users_screenshot', {
            refresh: forceRefresh,
            bypassBrowserCache: forceRefresh,
          });
          setScreenshotAllowedUsers(Array.isArray(list) ? list : []);
          return;
        } catch (proxyErr) {
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
        }
      }
      const q = query(collection(db, 'users'), where('canTakeScreenshots', '==', true));
      const snap = await getDocs(q);
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      setScreenshotAllowedUsers(list);
    } catch (e) {
      console.error("Failed to load screenshot allowed users:", e);
    }
  };

  useEffect(() => {
    fetchData();
  }, [user?.uid]);

  // 1. Elevate user to Level 4
  const handleElevate = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!elevateStudentId.trim()) return;

    setElevateLoading(true);
    try {
      const targetSid = elevateStudentId.trim();
      let userData: any = null;
      let targetUid = '';

      if (user) {
        try {
          const proxied = await lookupProxiedUser(user, { studentId: targetSid });
          if (proxied) {
            targetUid = proxied.id;
            userData = proxied;
          }
        } catch (proxyErr) {
          if (proxyErr instanceof ProxyAccessDeniedError) {
            toast.error(proxyErr.message);
            return;
          }
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
          const q = query(collection(db, 'users'), where('studentId', '==', targetSid));
          const snap = await getDocs(q);
          if (!snap.empty) {
            targetUid = snap.docs[0].id;
            userData = snap.docs[0].data();
          }
        }
      } else {
        const q = query(collection(db, 'users'), where('studentId', '==', targetSid));
        const snap = await getDocs(q);
        if (!snap.empty) {
          targetUid = snap.docs[0].id;
          userData = snap.docs[0].data();
        }
      }

      if (!targetUid || !userData) {
        toast.error("User with this School ID / Student ID was not found!");
        setElevateLoading(false);
        return;
      }

      if (userData.level === '4' || userData.level === '5') {
        toast.error(`User is already an Admin/Overseer (Level ${userData.level})`);
        setElevateLoading(false);
        return;
      }

      const targetAt = userData.At || 'futo';

      await updateDoc(doc(db, 'users', targetUid), {
        level: '4'
      });
      if (user) {
        void notifyProxiedMutation(user, [
          { key: 'users', op: 'upsert', docId: targetUid, docData: { ...userData, level: '4' } }
        ]);
      }

      toast.success(`Success! Elevated ${userData.username || 'User'} to Level 4 Admin for university: ${targetAt.toUpperCase()}`);
      setElevateStudentId('');
    } catch (err: any) {
      console.error("Error elevating user:", err);
      toast.error(err.message || "Failed to elevate user");
    } finally {
      setElevateLoading(false);
    }
  };

  // Give target user the 'At' of FUTO
  const handleSetAtToFuto = async () => {
    if (!elevateStudentId.trim()) {
      toast.error("Please enter a Target User School ID / Student ID first!");
      return;
    }

    setElevateLoading(true);
    try {
      const targetSid = elevateStudentId.trim();
      let userData: any = null;
      let targetUid = '';

      if (user) {
        try {
          const proxied = await lookupProxiedUser(user, { studentId: targetSid });
          if (proxied) {
            targetUid = proxied.id;
            userData = proxied;
          }
        } catch (proxyErr) {
          if (proxyErr instanceof ProxyAccessDeniedError) {
            toast.error(proxyErr.message);
            return;
          }
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
          const q = query(collection(db, 'users'), where('studentId', '==', targetSid));
          const snap = await getDocs(q);
          if (!snap.empty) {
            targetUid = snap.docs[0].id;
            userData = snap.docs[0].data();
          }
        }
      } else {
        const q = query(collection(db, 'users'), where('studentId', '==', targetSid));
        const snap = await getDocs(q);
        if (!snap.empty) {
          targetUid = snap.docs[0].id;
          userData = snap.docs[0].data();
        }
      }

      if (!targetUid || !userData) {
        toast.error("User with this School ID / Student ID was not found!");
        setElevateLoading(false);
        return;
      }

      await updateDoc(doc(db, 'users', targetUid), {
        At: 'futo'
      });
      if (user) {
        void notifyProxiedMutation(user, [
          { key: 'users', op: 'upsert', docId: targetUid, docData: { ...userData, At: 'futo' } }
        ]);
      }

      toast.success(`Success! Set university (At) to FUTO for user: ${userData.username || 'User'}`);
    } catch (err: any) {
      console.error("Error setting user At to FUTO:", err);
      toast.error(err.message || "Failed to update user's university");
    } finally {
      setElevateLoading(false);
    }
  };

  // Give logged-in user themselves the 'At' of FUTO
  const handleSetMyAtToFuto = async () => {
    if (!user?.uid) {
      toast.error("You are not authenticated!");
      return;
    }

    setElevateLoading(true);
    try {
      await updateDoc(doc(db, 'users', user.uid), {
        At: 'futo'
      });
      void notifyProxiedMutation(user, [{ key: 'users', op: 'invalidate' }]);
      toast.success("Success! Set your own university (At) to FUTO. Please reload the panel to see changes.");
    } catch (err: any) {
      console.error("Error setting own At to FUTO:", err);
      toast.error("Failed to update your own university.");
    } finally {
      setElevateLoading(false);
    }
  };

  // Set all courses to FUTO and remove At fields from notes & questionSheets
  const handleMigrateToFuto = async () => {
    setMigrating(true);
    const toastId = toast.loading("Starting database migration to FUTO...");
    try {
      const { deleteField, writeBatch } = await import('firebase/firestore');

      let rawCourses: Array<Record<string, any>> = [];
      let rawNotes: Array<Record<string, any>> = [];
      let rawSheets: Array<Record<string, any>> = [];

      if (user) {
        try {
          const resMap = await bootstrapAdminResources(
            user,
            ['courses', 'notes', 'questionSheets'],
            { summaryNotes: false }
          );
          rawCourses = Array.isArray(resMap.courses) ? resMap.courses : [];
          rawNotes = Array.isArray(resMap.notes) ? resMap.notes : [];
          rawSheets = Array.isArray(resMap.questionSheets) ? resMap.questionSheets : [];
        } catch (proxyErr) {
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
          const [coursesSnap, notesSnap, sheetsSnap] = await Promise.all([
            getDocs(collection(db, 'courses')),
            getDocs(collection(db, 'notes')),
            getDocs(collection(db, 'questionSheets')),
          ]);
          rawCourses = coursesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
          rawNotes = notesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
          rawSheets = sheetsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        }
      } else {
        const [coursesSnap, notesSnap, sheetsSnap] = await Promise.all([
          getDocs(collection(db, 'courses')),
          getDocs(collection(db, 'notes')),
          getDocs(collection(db, 'questionSheets')),
        ]);
        rawCourses = coursesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        rawNotes = notesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        rawSheets = sheetsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      }
      
      // 1. Migrate courses
      let coursesUpdated = 0;
      let courseBatch = writeBatch(db);
      let opCount = 0;

      for (const courseDoc of rawCourses) {
        courseBatch.update(doc(db, 'courses', courseDoc.id), {
          At: 'futo'
        });
        coursesUpdated++;
        opCount++;
        
        if (opCount === 400) {
          await courseBatch.commit();
          courseBatch = writeBatch(db);
          opCount = 0;
        }
      }
      if (opCount > 0) {
        await courseBatch.commit();
      }

      // 2. Clean notes (remove At field)
      let notesCleaned = 0;
      let notesBatch = writeBatch(db);
      opCount = 0;

      for (const noteDoc of rawNotes) {
        if (noteDoc.At !== undefined) {
          notesBatch.update(doc(db, 'notes', noteDoc.id), {
            At: deleteField()
          });
          notesCleaned++;
          opCount++;
          
          if (opCount === 400) {
            await notesBatch.commit();
            notesBatch = writeBatch(db);
            opCount = 0;
          }
        }
      }
      if (opCount > 0) {
        await notesBatch.commit();
      }

      // 3. Clean questionSheets (remove At field)
      let sheetsCleaned = 0;
      let sheetsBatch = writeBatch(db);
      opCount = 0;

      for (const sheetDoc of rawSheets) {
        if (sheetDoc.At !== undefined) {
          sheetsBatch.update(doc(db, 'questionSheets', sheetDoc.id), {
            At: deleteField()
          });
          sheetsCleaned++;
          opCount++;
          
          if (opCount === 400) {
            await sheetsBatch.commit();
            sheetsBatch = writeBatch(db);
            opCount = 0;
          }
        }
      }
      if (opCount > 0) {
        await sheetsBatch.commit();
      }

      if (user) {
        void notifyProxiedMutation(user, [
          { key: 'courses', op: 'invalidate' },
          { key: 'notes', op: 'invalidate' },
          { key: 'questionSheets', op: 'invalidate' },
        ]);
      }

      toast.success(
        `Migration Successful!\nUpdated ${coursesUpdated} courses to FUTO.\nCleaned At field from ${notesCleaned} notes and ${sheetsCleaned} past questions.`, 
        { id: toastId, duration: 6000 }
      );
    } catch (err: any) {
      console.error("Migration error:", err);
      toast.error(`Migration failed: ${err.message}`, { id: toastId });
    } finally {
      setMigrating(false);
    }
  };

  const handleMergePastQuestionsIntoSheets = () => {
    setShowMergeConfirmDialog(true);
  };

  const handleExecuteMerge = async () => {
    setShowMergeConfirmDialog(false);
    if (!user && !auth?.currentUser) {
      toast.error("Administrator session required. Please make sure you are signed in.");
      return;
    }

    setMergingQuestions(true);
    const toastId = toast.loading("Starting question sheets consolidation...");
    setMergeStats({
      status: 'running',
      stage: 'Scanning Question Sheets',
      progressPercent: 5,
      sheetsMerged: 0,
      questionsMerged: 0,
      totalSheets: 0,
      totalQuestions: 0,
      currentStep: 1,
      totalSteps: 5,
      message: 'Reading question sheets from Firestore...'
    });

    try {
      const { writeBatch } = await import('firebase/firestore');

      let rawSheets: Array<Record<string, any>> = [];
      let rawQuestions: Array<Record<string, any>> = [];

      if (user) {
        try {
          const resMap = await bootstrapAdminResources(user, ['questionSheets', 'questions']);
          rawSheets = Array.isArray(resMap.questionSheets) ? resMap.questionSheets : [];
          rawQuestions = Array.isArray(resMap.questions) ? resMap.questions : [];
        } catch (proxyErr) {
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
          const sheetsSnap = await getDocs(collection(db, 'questionSheets'));
          rawSheets = sheetsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
          const questionsSnap = await getDocs(collection(db, 'questions'));
          rawQuestions = questionsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        }
      } else {
        const sheetsSnap = await getDocs(collection(db, 'questionSheets'));
        rawSheets = sheetsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        const questionsSnap = await getDocs(collection(db, 'questions'));
        rawQuestions = questionsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      }

      const totalSheets = rawSheets.length;
      setMergeStats(prev => ({
        ...prev,
        stage: 'Fetching Questions Collection',
        progressPercent: 20,
        totalSheets,
        currentStep: 2,
        message: `Discovered ${totalSheets} question sheets. Preparing questions consolidation...`
      }));

      const totalQuestions = rawQuestions.length;
      setMergeStats(prev => ({
        ...prev,
        stage: 'Mapping & Ordering Questions',
        progressPercent: 40,
        totalQuestions,
        currentStep: 3,
        message: `Discovered ${totalQuestions} questions. Indexing and grouping by sheet...`
      }));

      // 3. Map questions by sheetId
      const questionsBySheet = new Map<string, any[]>();
      for (const qData of rawQuestions) {
        const sheetId = qData.sheetId;
        if (!sheetId) continue;
        if (!questionsBySheet.has(sheetId)) {
          questionsBySheet.set(sheetId, []);
        }
        questionsBySheet.get(sheetId)!.push({
          id: qData.id,
          sheetId: sheetId,
          courseId: qData.courseId || '',
          text: qData.text || qData.q || qData.question || '',
          correctAnswer: qData.correctAnswer || '',
          incorrectAnswers: Array.isArray(qData.incorrectAnswers) ? qData.incorrectAnswers : [],
          options: Array.isArray(qData.options) ? qData.options : (Array.isArray(qData.opts) ? qData.opts : []),
          explanation: qData.explanation || '',
          order: typeof qData.order === 'number' ? qData.order : 0,
          authorId: qData.authorId || '',
          createdAt: qData.createdAt || new Date().toISOString()
        });
      }

      setMergeStats(prev => ({
        ...prev,
        stage: 'Consolidating Sheets into Database',
        progressPercent: 50,
        currentStep: 4,
        message: `Beginning batch consolidation across ${totalSheets} question sheets...`
      }));

      // 4. Batch update sheets with their embedded questions
      let sheetsUpdated = 0;
      let totalQuestionsMerged = 0;
      let currentBatch = writeBatch(db);
      let opCount = 0;

      for (let i = 0; i < totalSheets; i++) {
        const existingData = rawSheets[i];
        const sheetQs = questionsBySheet.get(existingData.id) || existingData.questions || [];
        
        // Sort questions by order ascending
        sheetQs.sort((a: any, b: any) => (a.order || 0) - (b.order || 0));

        currentBatch.update(doc(db, 'questionSheets', existingData.id), {
          questions: sheetQs
        });

        sheetsUpdated++;
        totalQuestionsMerged += sheetQs.length;
        opCount++;

        const currentPercent = Math.min(94, Math.round(50 + ((sheetsUpdated / totalSheets) * 44)));
        const sheetLabel = `${existingData.year || 'Exam'} (${existingData.semester || '1st'} Sem)`;

        setMergeStats(prev => ({
          ...prev,
          progressPercent: currentPercent,
          sheetsMerged: sheetsUpdated,
          questionsMerged: totalQuestionsMerged,
          currentSheetName: sheetLabel,
          message: `Consolidating sheet ${sheetsUpdated}/${totalSheets}: ${sheetLabel} (${sheetQs.length} Qs)...`
        }));

        // Allow UI to breathe and update smoothly
        if (i % 2 === 0 || i === totalSheets - 1) {
          await new Promise(r => setTimeout(r, 15));
        }

        if (opCount === 400) {
          await currentBatch.commit();
          currentBatch = writeBatch(db);
          opCount = 0;
        }
      }

      if (opCount > 0) {
        setMergeStats(prev => ({
          ...prev,
          stage: 'Committing Final Batch to Database',
          progressPercent: 95,
          message: 'Committing final batch of consolidated sheets to Firestore...'
        }));
        await currentBatch.commit();
      }

      // 5. Trigger academic update stamp in system/config so student apps reconcile immediately
      setMergeStats(prev => ({
        ...prev,
        stage: 'Syncing Academic Timestamp',
        progressPercent: 98,
        currentStep: 5,
        message: 'Updating academic update timestamp in system config...'
      }));

      try {
        await updateDoc(doc(db, 'system', 'config'), {
          lastAcademicUpdate: Date.now()
        });
      } catch (e) {
        console.error("Failed to update lastAcademicUpdate timestamp:", e);
      }
      if (user) {
        void notifyProxiedMutation(user, [
          { key: 'questionSheets', op: 'invalidate' },
          { key: 'system:config', op: 'invalidate' },
        ]);
      }

      const completedTime = new Date().toLocaleTimeString();
      setMergeStats({
        status: 'completed',
        stage: 'Consolidation Complete',
        progressPercent: 100,
        sheetsMerged: sheetsUpdated,
        questionsMerged: totalQuestionsMerged,
        totalSheets,
        totalQuestions,
        currentStep: 5,
        totalSteps: 5,
        completedAt: completedTime,
        message: `Successfully merged ${totalQuestionsMerged} questions into ${sheetsUpdated} question sheets! Future mobile course syncs will consume only 1 read per sheet.`
      });

      toast.success(
        `Consolidation Complete!\nMerged ${totalQuestionsMerged} questions into ${sheetsUpdated} question sheets.\nPast questions now cost only 1 read per sheet!`,
        { id: toastId, duration: 6000 }
      );
    } catch (err: any) {
      console.error("Question merge error:", err);
      setMergeStats({
        status: 'error',
        stage: 'Error Occurred',
        progressPercent: 0,
        sheetsMerged: 0,
        questionsMerged: 0,
        totalSheets: 0,
        totalQuestions: 0,
        currentStep: 0,
        totalSteps: 5,
        errorMsg: err.message || 'An unknown error occurred during consolidation.',
        message: `Merge failed: ${err.message}`
      });
      toast.error(`Consolidation failed: ${err.message}`, { id: toastId });
    } finally {
      setMergingQuestions(false);
    }
  };

  const handleStopAutoCorrectLatex = () => {
    isCorrectingRef.current = false;
    setLatexCorrecting(false);
    setLatexProgress(prev => ({
      ...prev,
      status: 'idle',
      stage: 'Process stopped by user',
      logs: [...prev.logs, `[${new Date().toLocaleTimeString()}] LaTeX auto-correction process stopped.`]
    }));
    toast.info("LaTeX auto-correction stopped.");
  };

  // Auto-correct all incorrect LaTeX syntax across published notes and past questions in Firestore with live status updates
  const handleStartAutoCorrectLatex = async () => {
    if (isCorrectingRef.current) return;
    setShowLatexConfirmModal(false);
    isCorrectingRef.current = true;
    setLatexCorrecting(true);

    const formatTime = () => new Date().toLocaleTimeString();

    setLatexProgress({
      status: 'running',
      stage: `Initializing ${healingEngine === 'hermes' ? 'Hermes AI' : 'Local Heuristic'} LaTeX Engine...`,
      progressPercent: 2,
      notesScanned: 0,
      totalNotes: 0,
      notesCorrected: 0,
      sheetsScanned: 0,
      totalSheets: 0,
      sheetsCorrected: 0,
      questionsScanned: 0,
      totalQuestions: 0,
      questionsCorrected: 0,
      currentDocument: 'Connecting to Firestore & AI service...',
      logs: [`[${formatTime()}] Initialized ${healingEngine === 'hermes' ? 'Hermes AI LaTeX Auto-Correction (using Firebase config)' : 'Local Heuristic LaTeX Healing'}.`]
    });

    const addLog = (msg: string) => {
      setLatexProgress(prev => ({
        ...prev,
        logs: [...prev.logs.slice(-70), `[${formatTime()}] ${msg}`]
      }));
    };

    const toastId = toast.loading(`LaTeX auto-correction started (${healingEngine === 'hermes' ? 'Hermes AI' : 'Local'})... Watching progress`);

    try {
      const { writeBatch } = await import('firebase/firestore');

      // 0. Load Hermes Chat Configuration + Notes + Questions via Render Proxy
      let hermesConfig: any = null;
      let rawNotes: Array<Record<string, any>> = [];
      let rawQuestions: Array<Record<string, any>> = [];

      if (user) {
        try {
          addLog("Loading Hermes config, notes, and past questions from Render proxy cache...");
          const resMap = await bootstrapAdminResources(
            user,
            ['system:hermes', 'notes', 'questions'],
            { summaryNotes: false }
          );
          if (resMap['system:hermes']) hermesConfig = resMap['system:hermes'];
          rawNotes = Array.isArray(resMap.notes) ? resMap.notes : [];
          rawQuestions = Array.isArray(resMap.questions) ? resMap.questions : [];
        } catch (proxyErr) {
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
          if (healingEngine === 'hermes') {
            try {
              const hermesSnap = await getDoc(doc(db, 'system', 'hermes'));
              if (hermesSnap.exists()) hermesConfig = hermesSnap.data();
            } catch {}
          }
          const [notesSnap, questionsSnap] = await Promise.all([
            getDocs(collection(db, 'notes')),
            getDocs(collection(db, 'questions')),
          ]);
          rawNotes = notesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
          rawQuestions = questionsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        }
      } else {
        if (healingEngine === 'hermes') {
          try {
            const hermesSnap = await getDoc(doc(db, 'system', 'hermes'));
            if (hermesSnap.exists()) hermesConfig = hermesSnap.data();
          } catch {}
        }
        const [notesSnap, questionsSnap] = await Promise.all([
          getDocs(collection(db, 'notes')),
          getDocs(collection(db, 'questions')),
        ]);
        rawNotes = notesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        rawQuestions = questionsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      }

      if (healingEngine === 'hermes') {
        if (hermesConfig) {
          const prov = (hermesConfig.provider || 'gemini').toUpperCase();
          const mod = hermesConfig.model || 'gemini-4-hydrogen';
          setActiveModelName(`Hermes AI (${prov}: ${mod})`);
          addLog(`[Hermes Engine] Loaded active configuration: Provider=${prov}, Model=${mod}`);
        } else {
          setActiveModelName('Hermes AI (Server Gemini 4 Hydrogen)');
          addLog("[Hermes Engine] No custom document at 'system/hermes'. Using server-side default Gemini 4 Hydrogen engine.");
        }
      }

      const totalNotes = rawNotes.length;
      addLog(`Loaded ${totalNotes} published notes.`);

      const totalQuestions = rawQuestions.length;
      addLog(`Loaded ${totalQuestions} past questions.`);

      const totalItems = totalNotes + totalQuestions || 1;

      setLatexProgress(prev => ({
        ...prev,
        stage: `Scanning ${totalNotes} notes for broken LaTeX, unclosed $ and bare fractions...`,
        totalNotes,
        totalQuestions,
        progressPercent: 5,
        currentDocument: 'Preparing note scanner...'
      }));

      let notesFixed = 0;
      let noteBatch = writeBatch(db);
      let opCount = 0;

      // 2. Scan and correct notes
      for (let i = 0; i < totalNotes; i++) {
        if (!isCorrectingRef.current) break;

        const data = rawNotes[i];
        const noteTitle = data.title || `Note #${String(data.id).slice(0, 8)}`;
        
        let changed = false;
        const updates: Record<string, any> = {};

        if (typeof data.content === 'string') {
          const res = autoCorrectNoteContent(data.content);
          if (res.changed) {
            updates.content = res.content;
            changed = true;
          }
        }

        if (typeof data.title === 'string') {
          const correctedTitle = autoCorrectLatexSyntax(data.title);
          if (correctedTitle !== data.title) {
            updates.title = correctedTitle;
            changed = true;
          }
        }

        if (changed) {
          noteBatch.update(doc(db, 'notes', data.id), updates);
          notesFixed++;
          opCount++;
          addLog(`Healed LaTeX syntax in note: "${noteTitle}"`);

          if (opCount >= 400) {
            addLog("Committing batch of note updates to Firestore...");
            await noteBatch.commit();
            noteBatch = writeBatch(db);
            opCount = 0;
          }
        }

        // Check any videoQuestions subcollection under notes
        try {
          let vqItems: Array<Record<string, any>> = [];
          if (user) {
            try {
              vqItems = await fetchProxiedVideoQuestions(user, data.id);
            } catch (vqProxyErr) {
              if (!(vqProxyErr instanceof ProxyBackendUnavailableError)) throw vqProxyErr;
              const vqSnap = await getDocs(collection(db, `notes/${data.id}/videoQuestions`));
              vqItems = vqSnap.docs.map(d => ({ id: d.id, ...d.data() }));
            }
          } else {
            const vqSnap = await getDocs(collection(db, `notes/${data.id}/videoQuestions`));
            vqItems = vqSnap.docs.map(d => ({ id: d.id, ...d.data() }));
          }

          for (const vqData of vqItems) {
            const vqRes = autoCorrectQuestionData(vqData);
            if (vqRes.changed) {
              const cleanFields: Record<string, any> = {};
              if (vqRes.data.text !== undefined) cleanFields.text = vqRes.data.text;
              if (vqRes.data.correctAnswer !== undefined) cleanFields.correctAnswer = vqRes.data.correctAnswer;
              if (vqRes.data.incorrectAnswers !== undefined) cleanFields.incorrectAnswers = vqRes.data.incorrectAnswers;
              if (vqRes.data.explanation !== undefined) cleanFields.explanation = vqRes.data.explanation;

              noteBatch.update(doc(db, `notes/${data.id}/videoQuestions`, vqData.id), cleanFields);
              opCount++;
              addLog(`Healed LaTeX in video question for note: "${noteTitle}"`);

              if (opCount >= 400) {
                await noteBatch.commit();
                noteBatch = writeBatch(db);
                opCount = 0;
              }
            }
          }
        } catch {
          // ignore
        }

        const currentPct = Math.round(5 + ((i + 1) / totalItems) * 45);
        setLatexProgress(prev => ({
          ...prev,
          notesScanned: i + 1,
          notesCorrected: notesFixed,
          progressPercent: currentPct,
          currentDocument: `[Note ${i + 1}/${totalNotes}] ${noteTitle}`
        }));

        if (i % 8 === 0) {
          await new Promise(r => setTimeout(r, 0));
        }
      }

      if (opCount > 0) {
        addLog("Committing final batch of note updates to Firestore...");
        await noteBatch.commit();
      }

      addLog(`Completed note scanning. ${notesFixed} notes corrected.`);

      // 3. Process questions in batches of 1,000 using strict PLX <QUES ID="..."> syntax
      const BATCH_SIZE_1000 = 1000;
      const total1000Batches = Math.ceil(totalQuestions / BATCH_SIZE_1000);

      addLog(`Organizing ${totalQuestions} past questions into ${total1000Batches} batches of up to 1,000 questions each.`);
      addLog(`Engine configured: ${healingEngine === 'hermes' ? activeModelName : 'Fast Local Heuristic'}`);

      setLatexProgress(prev => ({
        ...prev,
        stage: `Healing ${totalQuestions} past questions in batches of 1,000...`,
        totalBatchesCount: total1000Batches,
        currentBatchNum: 0,
        currentDocument: `Preparing ${total1000Batches} batches (1,000 questions per batch)...`
      }));

      let questionsFixed = 0;
      let questionsProcessed = 0;

      for (let bIdx = 0; bIdx < totalQuestions; bIdx += BATCH_SIZE_1000) {
        if (!isCorrectingRef.current) {
          addLog("[Cancelled] Auto-correction stopped by user.");
          break;
        }

        const questionsInBatch = rawQuestions.slice(bIdx, bIdx + BATCH_SIZE_1000);
        const batchNum = Math.floor(bIdx / BATCH_SIZE_1000) + 1;
        const firstQId = questionsInBatch[0]?.id?.slice(0, 8) || '';
        const lastQId = questionsInBatch[questionsInBatch.length - 1]?.id?.slice(0, 8) || '';

        addLog(`[Batch ${batchNum}/${total1000Batches}] Loaded ${questionsInBatch.length} questions from Firebase (IDs: ${firstQId}... to ${lastQId}...). Formatting in PLX syntax...`);

        setLatexProgress(prev => ({
          ...prev,
          stage: `Healing 1,000-Question Batch ${batchNum}/${total1000Batches} with ${healingEngine === 'hermes' ? activeModelName : 'Local Engine'}...`,
          currentBatchNum: batchNum,
          totalBatchesCount: total1000Batches,
          currentDocument: `[Batch ${batchNum}/${total1000Batches}] Questions ${bIdx + 1} - ${Math.min(bIdx + BATCH_SIZE_1000, totalQuestions)} / ${totalQuestions}`
        }));

        // Sub-chunk into blocks of 30 questions to stay comfortably within DeepSeek's max 8,192 output token limit
        const SUB_CHUNK_SIZE = 30;
        const subChunks: any[][] = [];
        for (let s = 0; s < questionsInBatch.length; s += SUB_CHUNK_SIZE) {
          subChunks.push(questionsInBatch.slice(s, s + SUB_CHUNK_SIZE));
        }

        addLog(`[Batch ${batchNum}/${total1000Batches}] Dispatching ${subChunks.length} PLX streams to ${healingEngine === 'hermes' ? 'DeepSeek' : 'Local Healer'} (3 streams concurrently)...`);

        const healedQuestionsFromBatch: any[] = [];
        const CONCURRENCY = 3;
        for (let i = 0; i < subChunks.length; i += CONCURRENCY) {
          if (!isCorrectingRef.current) break;
          const currentSlice = subChunks.slice(i, i + CONCURRENCY);
          await Promise.all(currentSlice.map(async (subChunk, sliceOffset) => {
            const streamIdx = i + sliceOffset + 1;
            if (!isCorrectingRef.current) return;
            try {
              if (healingEngine === 'hermes') {
                const healed = await healQuestionsWithHermesPLX(subChunk, hermesConfig);
                healedQuestionsFromBatch.push(...healed);
                addLog(`[Batch ${batchNum} Stream ${streamIdx}/${subChunks.length}] Healed ${healed.length} questions with PLX syntax.`);
              } else {
                const fallback = subChunk.map(q => autoCorrectQuestionData(q).data);
                healedQuestionsFromBatch.push(...fallback);
              }
            } catch (err: any) {
              addLog(`[Batch ${batchNum} Stream ${streamIdx}] Fallback applied: ${err.message || 'Error'}`);
              const fallback = subChunk.map(q => autoCorrectQuestionData(q).data);
              healedQuestionsFromBatch.push(...fallback);
            }
          }));

          const subDone = Math.min(questionsInBatch.length, (i + CONCURRENCY) * SUB_CHUNK_SIZE);
          setLatexProgress(prev => ({
            ...prev,
            questionsScanned: questionsProcessed + subDone,
            currentDocument: `[Batch ${batchNum}/${total1000Batches}] Stream ${Math.min(i + CONCURRENCY, subChunks.length)}/${subChunks.length} completed`
          }));
        }

        // Replace questions in Firebase by ID without losing data
        addLog(`[Batch ${batchNum}/${total1000Batches}] Replacing healed questions in Firebase by document ID...`);
        let qBatch = writeBatch(db);
        let opCount = 0;
        let batchUpdatedCount = 0;

        const healedMap = new Map(healedQuestionsFromBatch.map(q => [q.id, q]));

        for (const origData of questionsInBatch) {
          const healed = healedMap.get(origData.id);
          if (!healed) continue;

          const updates: Record<string, any> = {};
          let changed = false;

          if (healed.text && healed.text !== origData.text) {
            updates.text = healed.text;
            changed = true;
          }
          if (healed.question && healed.question !== origData.question) {
            updates.question = healed.question;
            changed = true;
          }
          if (healed.correctAnswer && healed.correctAnswer !== origData.correctAnswer) {
            updates.correctAnswer = healed.correctAnswer;
            changed = true;
          }
          if (healed.incorrectAnswers && JSON.stringify(healed.incorrectAnswers) !== JSON.stringify(origData.incorrectAnswers)) {
            updates.incorrectAnswers = healed.incorrectAnswers;
            changed = true;
          }
          if (healed.options && JSON.stringify(healed.options) !== JSON.stringify(origData.options)) {
            updates.options = healed.options;
            changed = true;
          }
          if (healed.explanation && healed.explanation !== origData.explanation) {
            updates.explanation = healed.explanation;
            changed = true;
          }

          if (changed) {
            qBatch.update(doc(db, 'questions', origData.id), updates);
            opCount++;
            batchUpdatedCount++;
            questionsFixed++;

            if (opCount >= 400) {
              await qBatch.commit();
              qBatch = writeBatch(db);
              opCount = 0;
            }
          }
        }

        if (opCount > 0) {
          await qBatch.commit();
        }

        questionsProcessed += questionsInBatch.length;
        addLog(`[Batch ${batchNum}/${total1000Batches}] Updated ${batchUpdatedCount} questions in Firebase. Total healed: ${questionsFixed}.`);

        const currentPct = Math.min(99, Math.round(50 + (questionsProcessed / totalQuestions) * 45));
        setLatexProgress(prev => ({
          ...prev,
          currentBatchNum: batchNum,
          totalBatchesCount: total1000Batches,
          questionsScanned: questionsProcessed,
          questionsCorrected: questionsFixed,
          progressPercent: currentPct,
        }));

        await new Promise(r => setTimeout(r, 20));
      }

      if (user) {
        void notifyProxiedMutation(user, [
          { key: 'notes', op: 'invalidate' },
          { key: 'questions', op: 'invalidate' },
        ]);
      }

      addLog(`Completed question healing. ${questionsFixed} questions healed across ${total1000Batches} batches of 1,000.`);
      addLog(`[Done] Successfully healed ${notesFixed} notes and ${questionsFixed} questions in Firebase!`);

      const finishTime = formatTime();
      setLatexProgress(prev => ({
        ...prev,
        status: 'completed',
        stage: 'All LaTeX Auto-Correction Complete!',
        progressPercent: 100,
        currentDocument: `Finished: ${notesFixed} notes and ${questionsFixed} questions healed in Firebase`,
        completedAt: finishTime
      }));

      toast.success(
        `LaTeX Autocorrection Complete (${healingEngine === 'hermes' ? 'DeepSeek / Hermes' : 'Local'})! Healed ${questionsFixed} questions and ${notesFixed} notes.`,
        { id: toastId, duration: 8000 }
      );
    } catch (err: any) {
      console.error("LaTeX autocorrection error:", err);
      addLog(`[Error] ${err.message || 'Operation failed'}`);
      setLatexProgress(prev => ({
        ...prev,
        status: 'error',
        stage: 'Auto-Correction Failed',
        errorMsg: err.message || 'Failed to auto-correct Firestore LaTeX'
      }));
      toast.error(`LaTeX autocorrection failed: ${err.message}`, { id: toastId });
    } finally {
      isCorrectingRef.current = false;
      setLatexCorrecting(false);
    }
  };

  // 2. Create University
  const handleCreateUniversity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uniName.trim() || !uniShortName.trim()) {
      toast.error("Please fill in university name and short abbreviation");
      return;
    }

    setUniLoading(true);
    try {
      const uId = uniShortName.trim().toLowerCase();
      const departmentsArray = uniDeps
        .split(',')
        .map(d => d.trim())
        .filter(d => d.length > 0);

      const uniDocData = {
        name: uniName.trim(),
        shortName: uniShortName.trim().toUpperCase(),
        departments: departmentsArray
      };

      await setDoc(doc(db, 'universities', uId), uniDocData);
      if (user) {
        await notifyProxiedMutation(user, [{ key: 'universities', op: 'upsert', docId: uId, docData: uniDocData }]);
      }
      toast.success(`University ${uniShortName.toUpperCase()} created successfully with ${departmentsArray.length} departments!`);
      
      setUniName('');
      setUniShortName('');
      setUniDeps('');
      fetchData();
    } catch (err: any) {
      console.error("Error creating university:", err);
      toast.error("Failed to create university");
    } finally {
      setUniLoading(false);
    }
  };

  // 3. Create Discipline
  const handleCreateDiscipline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!disciplineName.trim()) return;

    setDisciplineLoading(true);
    try {
      const dId = disciplineName.trim().toLowerCase().replace(/\s+/g, '_');
      const dPayload = { name: disciplineName.trim() };
      await setDoc(doc(db, 'disciplines', dId), dPayload);
      if (user) {
        await notifyProxiedMutation(user, [{ key: 'disciplines', op: 'upsert', docId: dId, docData: dPayload }]);
      }
      toast.success(`Discipline "${disciplineName.trim()}" created successfully!`);
      setDisciplineName('');
      fetchData();
    } catch (err) {
      console.error("Error creating discipline:", err);
      toast.error("Failed to create discipline");
    } finally {
      setDisciplineLoading(false);
    }
  };

  // Mobile App Screenshot Authorization Handlers
  const handleLookupScreenshotUser = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!screenshotTargetStudentId.trim()) {
      toast.error("Please enter a Student ID to look up");
      return;
    }
    setScreenshotLoading(true);
    setSearchedScreenshotUser(null);
    try {
      const sid = screenshotTargetStudentId.trim();
      let foundUser: any = null;
      if (user) {
        try {
          foundUser = await lookupProxiedUser(user, { studentId: sid });
        } catch (proxyErr) {
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
          const q = query(collection(db, 'users'), where('studentId', '==', sid));
          const snap = await getDocs(q);
          if (!snap.empty) {
            foundUser = { id: snap.docs[0].id, ...snap.docs[0].data() };
          }
        }
      } else {
        const q = query(collection(db, 'users'), where('studentId', '==', sid));
        const snap = await getDocs(q);
        if (!snap.empty) {
          foundUser = { id: snap.docs[0].id, ...snap.docs[0].data() };
        }
      }
      if (!foundUser) {
        toast.error(`No student found with ID: "${sid}"`);
        return;
      }
      setSearchedScreenshotUser(foundUser);
    } catch (err: any) {
      console.error("Screenshot user lookup error:", err);
      toast.error(err.message || "Failed to search student");
    } finally {
      setScreenshotLoading(false);
    }
  };

  const handleToggleScreenshotPermission = async (
    targetUserId: string,
    currentStatus: boolean,
    studentId: string,
    username: string,
    currentLevel: string
  ) => {
    setScreenshotLoading(true);
    try {
      const newStatus = !currentStatus;
      await updateDoc(doc(db, 'users', targetUserId), {
        canTakeScreenshots: newStatus,
        screenshotAllowed: newStatus
      });
      if (user) {
        await notifyProxiedMutation(user, [
          { key: 'users_screenshot', op: 'invalidate' },
          { key: 'users', op: 'invalidate' },
        ]);
      }

      toast.success(
        newStatus
          ? `Screenshot ability GRANTED to ${username || 'Student'} (${studentId}) without raising permission (stays Level ${currentLevel}).`
          : `Screenshot ability REVOKED for ${username || 'Student'} (${studentId}).`
      );

      if (searchedScreenshotUser && searchedScreenshotUser.id === targetUserId) {
        setSearchedScreenshotUser({
          ...searchedScreenshotUser,
          canTakeScreenshots: newStatus,
          screenshotAllowed: newStatus
        });
      }
      fetchScreenshotUsers(true);
    } catch (err: any) {
      console.error("Error toggling screenshot permission:", err);
      toast.error(err.message || "Failed to update screenshot permission");
    } finally {
      setScreenshotLoading(false);
    }
  };

  // 4. Save Prices, Bulk Rates, Commission & Paystack Keys (Level 5 Overseer Authority)
  // 4. Save Retail Prices (Level 5 Overseer Authority)
  const handleSavePrices = async (e: React.FormEvent) => {
    e.preventDefault();

    setPriceLoading(true);
    try {
      const nowStr = new Date().toISOString();
      
      // Update system config with standard and plus retail prices
      await setDoc(doc(db, 'system', 'config'), {
        standardPrice,
        plusPrice,
        pricesUpdatedAt: nowStr
      }, { merge: true });

      let historyDocId: string | undefined;
      const historyPayload = {
        standardPrice,
        plusPrice,
        updatedAt: nowStr
      };
      // Save to price history
      try {
        const ref = await addDoc(collection(db, 'priceHistory'), historyPayload);
        historyDocId = ref.id;
      } catch (histErr) {
        console.warn("Could not append to priceHistory:", histErr);
      }

      if (user) {
        const ops: any[] = [{ key: 'system:config', op: 'invalidate' }];
        if (historyDocId) {
          ops.push({ key: 'priceHistory', op: 'upsert', docId: historyDocId, docData: historyPayload });
        }
        void notifyProxiedMutation(user, ops);
      }

      toast.success("Retail prices saved successfully!");
    } catch (err: any) {
      console.error("Error saving retail prices:", err);
      toast.error(err.message || "Failed to save prices");
    } finally {
      setPriceLoading(false);
    }
  };


  // 5. Calculate Revenue with Price Changes
  const handleCalculateRevenue = async () => {
    if (!revUni) {
      toast.error("Please select a university");
      return;
    }
    setRevLoading(true);
    try {
      const targetYear = parseInt(revYear);
      const targetMonth = parseInt(revMonth); // 1-12

      // Start and end of the chosen month
      const startOfChosenMonth = new Date(targetYear, targetMonth - 1, 1);
      const endOfChosenMonth = new Date(targetYear, targetMonth, 0, 23, 59, 59, 999);
      const normalizedRevUni = revUni.toLowerCase().trim();

      let allPins: any[] = [];
      let rawOrders: any[] = [];
      let rawPriceHistory: PriceHistoryRecord[] = [];
      let rawColodgeWithdrawals: any[] = [];
      let loadedViaProxy = false;

      if (user) {
        try {
          const resMap = await bootstrapAdminResources(user, [
            'activationCodes',
            'payment_orders',
            'priceHistory',
            'colodge_withdrawal_requests',
          ]);
          allPins = (Array.isArray(resMap.activationCodes) ? resMap.activationCodes : []).filter(
            (p: any) => String(p.At || 'futo').toLowerCase().trim() === normalizedRevUni
          );
          rawOrders = Array.isArray(resMap.payment_orders) ? resMap.payment_orders : [];
          rawPriceHistory = Array.isArray(resMap.priceHistory) ? resMap.priceHistory : [];
          rawColodgeWithdrawals = (Array.isArray(resMap.colodge_withdrawal_requests)
            ? resMap.colodge_withdrawal_requests
            : []
          ).filter((w: any) => String(w.At || '').toLowerCase().trim() === normalizedRevUni);
          loadedViaProxy = true;
        } catch (proxyErr) {
          if (!(proxyErr instanceof ProxyBackendUnavailableError)) throw proxyErr;
        }
      }

      if (!loadedViaProxy) {
        // Fallback: Fetch directly from Firestore
        const pinsQ = query(collection(db, 'activationCodes'), where('At', '==', revUni));
        const pinsSnap = await getDocs(pinsQ);
        allPins = pinsSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));

        try {
          const ordersQ = query(collection(db, 'payment_orders'), where('status', '==', 'PAID'));
          const ordersSnap = await getDocs(ordersQ);
          rawOrders = ordersSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));
        } catch (ordErr) {
          console.warn("Could not query payment_orders for revenue report:", ordErr);
        }
      }

      const takanoOrders = rawOrders.filter(ord => {
        if (ord.status && ord.status !== 'PAID') return false;
        const ordUni = (ord.university || 'futo').toLowerCase().trim();
        if (ordUni !== normalizedRevUni) return false;
        const dateStr = ord.paidAt || ord.createdAt;
        if (!dateStr) return false;
        const ordDate = new Date(dateStr);
        return ordDate >= startOfChosenMonth && ordDate <= endOfChosenMonth;
      });

      // Filter pins transferred, used directly, or settled via lending in the selected month:
      // - Standard / Plus upfront transferred: has a vendor (assignedTo is set), isLent != true. Transfer date = createdAt.
      // - Standard / Plus used directly: isUsed is true, no vendor (assignedTo is not set), isLent != true. Usage date = usedAt.
      // - Lending Settled: isLent is true, settled is true. Settlement date = settledAt.
      // - Takano Pay Restock: isTakanoPay === true or paymentProvider === 'takano_pay' or orderId/paymentReference starts with TKNO_
      // - Paystack Restock: isBulkRestocked === true (non-Takano)
      
      const takanoRestockStandard: any[] = [];
      const takanoRestockPlus: any[] = [];
      const paystackRestockStandard: any[] = [];
      const paystackRestockPlus: any[] = [];
      const standardTransferred: any[] = [];
      const standardUsedDirect: any[] = [];
      const plusTransferred: any[] = [];
      const plusUsedDirect: any[] = [];
      const lendingSettledStandard: any[] = [];
      const lendingSettledPlus: any[] = [];
      const onDemandStandard: any[] = [];

      allPins.forEach(pin => {
        const isPlus = pin.type === 'plus';
        const isTakanoPin = pin.isTakanoPay === true || 
                            pin.paymentProvider === 'takano_pay' || 
                            pin.source === 'takano_pay' ||
                            (typeof pin.paymentReference === 'string' && pin.paymentReference.startsWith('TKNO_')) ||
                            (typeof pin.orderId === 'string' && pin.orderId.startsWith('TKNO_'));

        if (isTakanoPin) {
          if (pin.createdAt) {
            const pinDate = new Date(pin.createdAt);
            if (pinDate >= startOfChosenMonth && pinDate <= endOfChosenMonth) {
              if (isPlus) {
                takanoRestockPlus.push(pin);
              } else {
                takanoRestockStandard.push(pin);
              }
            }
          }
        } else if (pin.isBulkRestocked || (pin.paymentReference && pin.paymentReference.startsWith('restock_'))) {
          if (pin.createdAt) {
            const restockDate = new Date(pin.createdAt);
            if (restockDate >= startOfChosenMonth && restockDate <= endOfChosenMonth) {
              if (isPlus) {
                paystackRestockPlus.push(pin);
              } else {
                paystackRestockStandard.push(pin);
              }
            }
          }
        } else if (pin.isOnDemand || (pin.paymentReference && pin.paymentReference.startsWith('ondemand_'))) {
          if (pin.createdAt) {
            const onDemandDate = new Date(pin.createdAt);
            if (onDemandDate >= startOfChosenMonth && onDemandDate <= endOfChosenMonth) {
              onDemandStandard.push(pin);
            }
          }
        } else if (pin.isLent) {
          // Lending PIN: Only counts towards revenue once settled/paid by vendor
          if (pin.settled && pin.settledAt) {
            const settlementDate = new Date(pin.settledAt);
            if (settlementDate >= startOfChosenMonth && settlementDate <= endOfChosenMonth) {
              if (isPlus) {
                lendingSettledPlus.push(pin);
              } else {
                lendingSettledStandard.push(pin);
              }
            }
          }
        } else if (pin.assignedTo) {
          // Upfront Transferred Non-Lent Pin
          if (pin.createdAt) {
            const transferDate = new Date(pin.createdAt);
            if (transferDate >= startOfChosenMonth && transferDate <= endOfChosenMonth) {
              if (isPlus) {
                plusTransferred.push(pin);
              } else {
                standardTransferred.push(pin);
              }
            }
          }
        } else if (pin.isUsed) {
          // Used Directly Non-Lent Pin
          if (pin.usedAt) {
            const usageDate = new Date(pin.usedAt);
            if (usageDate >= startOfChosenMonth && usageDate <= endOfChosenMonth) {
              if (isPlus) {
                plusUsedDirect.push(pin);
              } else {
                standardUsedDirect.push(pin);
              }
            }
          }
        }
      });

      // Get Price history sorted chronologically to trace mid-month price changes
      let historyPoints: PriceHistoryRecord[] = [];
      if (loadedViaProxy) {
        historyPoints = [...rawPriceHistory].sort(
          (a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime()
        );
      } else {
        const priceHistoryQ = query(collection(db, 'priceHistory'), orderBy('updatedAt', 'asc'));
        const pHSnap = await getDocs(priceHistoryQ);
        historyPoints = pHSnap.docs.map(d => d.data() as PriceHistoryRecord);
      }

      // Helper function to get applicable prices at any given timestamp
      const getPricesAtDate = (dateIso: string): { standard: number; plus: number; standardWholesale: number; plusWholesale: number } => {
        const timestamp = new Date(dateIso).getTime();
        let activeStandard = 1000;
        let activePlus = 2000;
        let activeStandardWholesale = 800;
        let activePlusWholesale = 1500;
        
        // Find latest price change that occurred before or equal to this timestamp
        for (const pt of historyPoints) {
          if (new Date(pt.updatedAt).getTime() <= timestamp) {
            activeStandard = pt.standardPrice;
            activePlus = pt.plusPrice;
            if (pt.standardWholesalePrice !== undefined) activeStandardWholesale = pt.standardWholesalePrice;
            if (pt.plusWholesalePrice !== undefined) activePlusWholesale = pt.plusWholesalePrice;
          }
        }
        return { 
          standard: activeStandard, 
          plus: activePlus, 
          standardWholesale: activeStandardWholesale, 
          plusWholesale: activePlusWholesale 
        };
      };

      // Calculate Revenue
      let standardTotalRevenue = 0;
      let plusTotalRevenue = 0;
      let lendingTotalRevenue = 0;
      let takanoStandardRevenue = 0;
      let takanoPlusRevenue = 0;
      let paystackStandardRevenue = 0;
      let paystackPlusRevenue = 0;
      const details: string[] = [];

      // 1. Process Takano Pay Standard Restocks
      takanoRestockStandard.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        const amount = p.price !== undefined ? p.price : (p.unitPrice !== undefined ? p.unitPrice : prices.standardWholesale);
        takanoStandardRevenue += amount;
        standardTotalRevenue += amount;
      });

      // 2. Process Takano Pay PLUS Restocks
      takanoRestockPlus.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        const amount = p.price !== undefined ? p.price : (p.unitPrice !== undefined ? p.unitPrice : prices.plusWholesale);
        takanoPlusRevenue += amount;
        plusTotalRevenue += amount;
      });

      const takanoTotalRevenue = takanoStandardRevenue + takanoPlusRevenue;
      if (takanoRestockStandard.length > 0 || takanoRestockPlus.length > 0 || takanoOrders.length > 0) {
        details.push(
          `Takano Pay (Bank Transfer) Restock: ${takanoRestockStandard.length} Standard, ${takanoRestockPlus.length} PLUS (${takanoOrders.length} Paid Bank Transfer Orders) -> NGN ${takanoTotalRevenue.toLocaleString()}`
        );
        takanoOrders.forEach(ord => {
          const payer = ord.payerName ? `Payer: "${ord.payerName}"` : 'Bank Transfer Credit Alert';
          const vendor = ord.vendorStudentId || ord.vendorName || ord.vendorId || 'Vendor';
          details.push(
            `  • [Order ${ord.id}] NGN ${(ord.exactPayableAmount || ord.baseAmount || 0).toLocaleString()} | ${payer} -> Vendor: ${vendor} (${ord.numStandard || 0} Std, ${ord.numPlus || 0} PLUS @ ${ord.ratePercentage || 50}% wholesale tier)`
          );
        });
      }

      // 3. Process Paystack Gateway Restock Standard
      paystackRestockStandard.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        const amount = p.price !== undefined ? p.price : prices.standardWholesale;
        paystackStandardRevenue += amount;
        standardTotalRevenue += amount;
      });
      if (paystackRestockStandard.length > 0) {
        details.push(`Paystack Gateway Restock Standard PINs: ${paystackRestockStandard.length} -> NGN ${paystackStandardRevenue.toLocaleString()}`);
      }

      // 4. Process Paystack Gateway Restock PLUS
      paystackRestockPlus.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        const amount = p.price !== undefined ? p.price : prices.plusWholesale;
        paystackPlusRevenue += amount;
        plusTotalRevenue += amount;
      });
      if (paystackRestockPlus.length > 0) {
        details.push(`Paystack Gateway Restock PLUS PINs: ${paystackRestockPlus.length} -> NGN ${paystackPlusRevenue.toLocaleString()}`);
      }

      const paystackTotalRevenue = paystackStandardRevenue + paystackPlusRevenue;

      // 5. Process standard transferred
      standardTransferred.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        standardTotalRevenue += prices.standard;
      });
      if (standardTransferred.length > 0) {
        details.push(`Transferred Standard PINs (Upfront): ${standardTransferred.length}`);
      }

      // 6. Process standard used direct
      standardUsedDirect.forEach(p => {
        const prices = getPricesAtDate(p.usedAt);
        standardTotalRevenue += prices.standard;
      });
      if (standardUsedDirect.length > 0) {
        details.push(`Directly Used Standard PINs: ${standardUsedDirect.length}`);
      }

      // 7. Process on-demand standard
      onDemandStandard.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        const amount = p.price !== undefined ? p.price : prices.standard;
        standardTotalRevenue += amount;
      });
      if (onDemandStandard.length > 0) {
        details.push(`On-Demand Standard PINs (Paystack): ${onDemandStandard.length}`);
      }

      // 8. Process plus transferred
      plusTransferred.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        plusTotalRevenue += prices.plus;
      });
      if (plusTransferred.length > 0) {
        details.push(`Transferred PLUS PINs (Upfront): ${plusTransferred.length}`);
      }

      // 9. Process plus used direct
      plusUsedDirect.forEach(p => {
        const prices = getPricesAtDate(p.usedAt);
        plusTotalRevenue += prices.plus;
      });
      if (plusUsedDirect.length > 0) {
        details.push(`Directly Used PLUS PINs: ${plusUsedDirect.length}`);
      }

      // 10. Process settled lending pins (Wholesale debt cleared)
      lendingSettledStandard.forEach(p => {
        const prices = getPricesAtDate(p.settledAt || p.createdAt);
        const amount = p.lentWholesalePrice !== undefined ? p.lentWholesalePrice : prices.standardWholesale;
        lendingTotalRevenue += amount;
      });
      lendingSettledPlus.forEach(p => {
        const prices = getPricesAtDate(p.settledAt || p.createdAt);
        const amount = p.lentWholesalePrice !== undefined ? p.lentWholesalePrice : prices.plusWholesale;
        lendingTotalRevenue += amount;
      });

      if (lendingSettledStandard.length > 0 || lendingSettledPlus.length > 0) {
        details.push(`Settled Lending PINs Recovered: ${lendingSettledStandard.length + lendingSettledPlus.length} (Std: ${lendingSettledStandard.length}, Plus: ${lendingSettledPlus.length}) -> NGN ${lendingTotalRevenue.toLocaleString()}`);
      }

      // Display pricing in effect during this month
      const monthPriceChanges = historyPoints.filter(pt => {
        const ptDate = new Date(pt.updatedAt);
        return ptDate >= startOfChosenMonth && ptDate <= endOfChosenMonth;
      });

      if (monthPriceChanges.length > 0) {
        details.push("--- Price changes during this month ---");
        monthPriceChanges.forEach(pt => {
          details.push(`Date: ${new Date(pt.updatedAt).toLocaleDateString()} -> Standard: NGN ${pt.standardPrice}, PLUS: NGN ${pt.plusPrice}, Std Wholesale: NGN ${pt.standardWholesalePrice ?? 800}, PLUS Wholesale: NGN ${pt.plusWholesalePrice ?? 1500}`);
        });
      } else {
        // Find price point before month start
        let activeStandard = 1000;
        let activePlus = 2000;
        let activeStdWholesale = 800;
        let activePlusWholesale = 1500;
        for (const pt of historyPoints) {
          if (new Date(pt.updatedAt).getTime() < startOfChosenMonth.getTime()) {
            activeStandard = pt.standardPrice;
            activePlus = pt.plusPrice;
            if (pt.standardWholesalePrice !== undefined) activeStdWholesale = pt.standardWholesalePrice;
            if (pt.plusWholesalePrice !== undefined) activePlusWholesale = pt.plusWholesalePrice;
          }
        }
        details.push(`Price Point: Standard: NGN ${activeStandard}, PLUS: NGN ${activePlus} | Wholesale: Std NGN ${activeStdWholesale}, PLUS NGN ${activePlusWholesale}`);
      }

      const detailedPins: {
        code: string;
        type: 'standard' | 'plus';
        status: string;
        provider?: string;
        orderId?: string;
        payerName?: string;
        associatedId: string;
        timestamp: string;
        amount?: number;
      }[] = [];

      // Takano Pay Standard Pins
      takanoRestockStandard.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        const amount = p.price !== undefined ? p.price : (p.unitPrice !== undefined ? p.unitPrice : prices.standardWholesale);
        detailedPins.push({
          code: p.code || p.id,
          type: 'standard',
          status: 'takano_restock',
          provider: 'takano_pay',
          orderId: p.orderId || p.paymentReference || 'Takano Pay',
          payerName: p.payerName || '',
          associatedId: `Takano Restock (Vendor: ${p.assignedToStudentId || p.assignedToName || 'Vendor'}${p.payerName ? ` | Payer: ${p.payerName}` : ''})`,
          timestamp: p.createdAt,
          amount
        });
      });

      // Takano Pay PLUS Pins
      takanoRestockPlus.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        const amount = p.price !== undefined ? p.price : (p.unitPrice !== undefined ? p.unitPrice : prices.plusWholesale);
        detailedPins.push({
          code: p.code || p.id,
          type: 'plus',
          status: 'takano_restock',
          provider: 'takano_pay',
          orderId: p.orderId || p.paymentReference || 'Takano Pay',
          payerName: p.payerName || '',
          associatedId: `Takano Restock (Vendor: ${p.assignedToStudentId || p.assignedToName || 'Vendor'}${p.payerName ? ` | Payer: ${p.payerName}` : ''})`,
          timestamp: p.createdAt,
          amount
        });
      });

      // Paystack Restock Standard
      paystackRestockStandard.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        detailedPins.push({
          code: p.code || p.id,
          type: 'standard',
          status: 'paystack_restock',
          provider: 'paystack',
          orderId: p.paymentReference || 'Paystack',
          associatedId: `Paystack Restock: ${p.assignedToStudentId || p.assignedToName || 'Vendor'}`,
          timestamp: p.createdAt,
          amount: p.price !== undefined ? p.price : prices.standardWholesale
        });
      });

      // Paystack Restock PLUS
      paystackRestockPlus.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        detailedPins.push({
          code: p.code || p.id,
          type: 'plus',
          status: 'paystack_restock',
          provider: 'paystack',
          orderId: p.paymentReference || 'Paystack',
          associatedId: `Paystack Restock: ${p.assignedToStudentId || p.assignedToName || 'Vendor'}`,
          timestamp: p.createdAt,
          amount: p.price !== undefined ? p.price : prices.plusWholesale
        });
      });

      standardTransferred.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        detailedPins.push({
          code: p.code || p.id,
          type: 'standard',
          status: 'transferred',
          provider: 'manual',
          associatedId: p.assignedToStudentId || p.owner || 'Unknown Vendor',
          timestamp: p.createdAt,
          amount: prices.standard
        });
      });

      plusTransferred.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        detailedPins.push({
          code: p.code || p.id,
          type: 'plus',
          status: 'transferred',
          provider: 'manual',
          associatedId: p.assignedToStudentId || p.owner || 'Unknown Vendor',
          timestamp: p.createdAt,
          amount: prices.plus
        });
      });

      standardUsedDirect.forEach(p => {
        const prices = getPricesAtDate(p.usedAt);
        detailedPins.push({
          code: p.code || p.id,
          type: 'standard',
          status: 'used_direct',
          provider: 'direct',
          associatedId: p.usedByStudentId || 'N/A',
          timestamp: p.usedAt,
          amount: prices.standard
        });
      });

      plusUsedDirect.forEach(p => {
        const prices = getPricesAtDate(p.usedAt);
        detailedPins.push({
          code: p.code || p.id,
          type: 'plus',
          status: 'used_direct',
          provider: 'direct',
          associatedId: p.usedByStudentId || 'N/A',
          timestamp: p.usedAt,
          amount: prices.plus
        });
      });

      onDemandStandard.forEach(p => {
        const prices = getPricesAtDate(p.createdAt);
        detailedPins.push({
          code: p.code || p.id,
          type: 'standard',
          status: 'on_demand',
          provider: 'paystack',
          orderId: p.paymentReference || 'OnDemand',
          associatedId: `On-Demand Sale (Vendor: ${p.assignedToStudentId || p.assignedToName || 'Vendor'})`,
          timestamp: p.createdAt,
          amount: p.price !== undefined ? p.price : prices.standard
        });
      });

      lendingSettledStandard.forEach(p => {
        const prices = getPricesAtDate(p.settledAt || p.createdAt);
        const amount = p.lentWholesalePrice !== undefined ? p.lentWholesalePrice : prices.standardWholesale;
        detailedPins.push({
          code: p.code || p.id,
          type: 'standard',
          status: 'lending_settled',
          provider: 'lending',
          associatedId: `Settled Vendor: ${p.assignedToStudentId || 'Vendor'} (User: ${p.usedByStudentId || 'Student'})`,
          timestamp: p.settledAt || p.usedAt || p.createdAt,
          amount
        });
      });

      lendingSettledPlus.forEach(p => {
        const prices = getPricesAtDate(p.settledAt || p.createdAt);
        const amount = p.lentWholesalePrice !== undefined ? p.lentWholesalePrice : prices.plusWholesale;
        detailedPins.push({
          code: p.code || p.id,
          type: 'plus',
          status: 'lending_settled',
          provider: 'lending',
          associatedId: `Settled Vendor: ${p.assignedToStudentId || 'Vendor'} (User: ${p.usedByStudentId || 'Student'})`,
          timestamp: p.settledAt || p.usedAt || p.createdAt,
          amount
        });
      });

      // Sort chronological by timestamp
      detailedPins.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      // Fetch CoLodge commissions from approved withdrawals for this university in the selected month
      let colodgeCommissionRevenue = 0;
      try {
        let colodgeWithdrawals: any[] = [];
        if (loadedViaProxy) {
          colodgeWithdrawals = rawColodgeWithdrawals;
        } else {
          const colodgeQ = query(collection(db, 'colodge_withdrawal_requests'), where('At', '==', revUni));
          const colodgeSnap = await getDocs(colodgeQ);
          colodgeWithdrawals = colodgeSnap.docs.map(d => d.data() as any);
        }

        const filteredWithdrawals = colodgeWithdrawals.filter(w => {
          if (w.status !== 'approved') return false;
          const dateStr = w.processedAt || w.createdAt;
          if (!dateStr) return false;
          const wDate = new Date(dateStr);
          return wDate >= startOfChosenMonth && wDate <= endOfChosenMonth;
        });

        filteredWithdrawals.forEach(w => {
          const commission = w.colearnCommission !== undefined ? w.colearnCommission : (w.amount * 0.1);
          colodgeCommissionRevenue += commission;
        });

        if (colodgeCommissionRevenue > 0) {
          details.push(`CoLodge Commissions (Approved Withdrawals): NGN ${colodgeCommissionRevenue.toLocaleString()} (${filteredWithdrawals.length} Payouts Processed)`);
        }
      } catch (colodgeErr) {
        console.warn("Could not load colodge commissions from withdrawals, defaulting to 0:", colodgeErr);
      }

      setCalculatedRevenue({
        standardTransferred: standardTransferred.length,
        standardUsedDirect: standardUsedDirect.length,
        plusTransferred: plusTransferred.length,
        plusUsedDirect: plusUsedDirect.length,
        lendingStandardCount: lendingSettledStandard.length,
        lendingPlusCount: lendingSettledPlus.length,
        bulkRestockStandardCount: paystackRestockStandard.length,
        bulkRestockPlusCount: paystackRestockPlus.length,
        onDemandStandardCount: onDemandStandard.length,
        takanoStandardCount: takanoRestockStandard.length,
        takanoPlusCount: takanoRestockPlus.length,
        takanoTotalRevenue,
        takanoOrdersCount: takanoOrders.length,
        paystackStandardCount: paystackRestockStandard.length,
        paystackPlusCount: paystackRestockPlus.length,
        paystackTotalRevenue,
        standardTotalRevenue,
        plusTotalRevenue,
        lendingTotalRevenue,
        colodgeCommissionRevenue,
        grandTotal: standardTotalRevenue + plusTotalRevenue + lendingTotalRevenue + colodgeCommissionRevenue,
        details,
        pins: detailedPins
      });

      toast.success("Revenue report calculated successfully!");
    } catch (err) {
      console.error("Revenue calculation failure:", err);
      toast.error("Failed to calculate monthly revenue");
    } finally {
      setRevLoading(false);
    }
  };

  const downloadRevenueExcel = () => {
    if (!calculatedRevenue) return;

    try {
      const selectedSchool = universities.find(u => u.id === revUni);
      const schoolShort = selectedSchool ? selectedSchool.shortName : revUni.toUpperCase();
      const schoolName = selectedSchool ? selectedSchool.name : revUni.toUpperCase();
      
      const monthNames = [
        "January", "February", "March", "April", "May", "June", 
        "July", "August", "September", "October", "November", "December"
      ];
      const monthName = monthNames[parseInt(revMonth) - 1] || revMonth;

      const wb = XLSX.utils.book_new();

      const dataRows = [
        ["COLEARN STUDY PORTAL"],
        ["OFFICIAL ACADEMIC REVENUE AUDIT STATEMENT"],
        ["University", `${schoolShort} (${schoolName})`],
        ["Audit Period", `${monthName.toUpperCase()} ${revYear}`],
        ["Generated On", new Date().toLocaleString()],
        [],
        ["FINANCIAL SUMMARY"],
        ["Grand Total Revenue", `NGN ${calculatedRevenue.grandTotal.toLocaleString()}`],
        ["Takano Pay (Bank Transfer) Revenue", `NGN ${(calculatedRevenue.takanoTotalRevenue || 0).toLocaleString()}`, `${(calculatedRevenue.takanoStandardCount || 0) + (calculatedRevenue.takanoPlusCount || 0)} PINs Generated (${calculatedRevenue.takanoOrdersCount || 0} Orders Fulfilled)`],
        ["Paystack Gateway Restock Revenue", `NGN ${(calculatedRevenue.paystackTotalRevenue || 0).toLocaleString()}`, `${(calculatedRevenue.paystackStandardCount || 0) + (calculatedRevenue.paystackPlusCount || 0)} PINs`],
        ["Standard PIN Income (All Sources)", `NGN ${calculatedRevenue.standardTotalRevenue.toLocaleString()}`, `${calculatedRevenue.standardTransferred + calculatedRevenue.standardUsedDirect + (calculatedRevenue.takanoStandardCount || 0) + (calculatedRevenue.paystackStandardCount || 0) + calculatedRevenue.onDemandStandardCount} Pins`],
        ["PLUS PIN Income (All Sources)", `NGN ${calculatedRevenue.plusTotalRevenue.toLocaleString()}`, `${calculatedRevenue.plusTransferred + calculatedRevenue.plusUsedDirect + (calculatedRevenue.takanoPlusCount || 0) + (calculatedRevenue.paystackPlusCount || 0)} Pins`],
        ["Lending Settlements Income", `NGN ${(calculatedRevenue.lendingTotalRevenue || 0).toLocaleString()}`, `${(calculatedRevenue.lendingStandardCount || 0) + (calculatedRevenue.lendingPlusCount || 0)} Settled Borrowed Pins`],
        ["CoLodge Commissions", `NGN ${(calculatedRevenue.colodgeCommissionRevenue || 0).toLocaleString()}`, "10% commission on withdrawn agent fees"],
        [],
        ["BREAKDOWN COUNTS"],
        ["Takano Pay Standard PINs Generated (Bank Transfer)", calculatedRevenue.takanoStandardCount || 0],
        ["Takano Pay PLUS PINs Generated (Bank Transfer)", calculatedRevenue.takanoPlusCount || 0],
        ["Takano Pay Fulfilled Bank Orders", calculatedRevenue.takanoOrdersCount || 0],
        ["Paystack Restock Standard PINs", calculatedRevenue.paystackStandardCount || 0],
        ["Paystack Restock PLUS PINs", calculatedRevenue.paystackPlusCount || 0],
        ["On-Demand Standard Pins (Paystack)", calculatedRevenue.onDemandStandardCount || 0],
        ["Standard Pins Transferred (Upfront)", calculatedRevenue.standardTransferred],
        ["Standard Pins Used Directly", calculatedRevenue.standardUsedDirect],
        ["PLUS Pins Transferred (Upfront)", calculatedRevenue.plusTransferred],
        ["PLUS Pins Used Directly", calculatedRevenue.plusUsedDirect],
        ["Lending Standard PINs Settled", calculatedRevenue.lendingStandardCount || 0],
        ["Lending PLUS PINs Settled", calculatedRevenue.lendingPlusCount || 0],
        ["CoLodge Commission Income", `NGN ${(calculatedRevenue.colodgeCommissionRevenue || 0).toLocaleString()}`],
        [],
        ["DETAILED ACTIVATION PIN RECORDS"],
        ["S/N", "PIN Code", "Type", "Category/Status", "Payment Gateway / Channel", "Order Reference", "Associated Student / Vendor ID", "Date & Time", "Revenue Amount (NGN)"]
      ];

      const pins = calculatedRevenue.pins || [];
      pins.forEach((p, idx) => {
        const typeStr = p.type.toUpperCase();
        let statusStr = 'USED DIRECT';
        let providerStr = 'DIRECT USAGE';
        if (p.status === 'takano_restock') {
          statusStr = 'TAKANO RESTOCK (BANK TRANSFER)';
          providerStr = 'TAKANO PAY';
        } else if (p.status === 'paystack_restock') {
          statusStr = 'PAYSTACK RESTOCK';
          providerStr = 'PAYSTACK';
        } else if (p.status === 'transferred') {
          statusStr = 'TRANSFERRED (UPFRONT)';
          providerStr = 'MANUAL/ADMIN';
        } else if (p.status === 'lending_settled') {
          statusStr = 'LENDING (SETTLED DEBT)';
          providerStr = 'LENDING RECOVERY';
        } else if (p.status === 'on_demand') {
          statusStr = 'ON-DEMAND SALE';
          providerStr = 'PAYSTACK';
        }
        const formattedDate = new Date(p.timestamp).toLocaleString();
        
        dataRows.push([
          idx + 1,
          p.code,
          typeStr,
          statusStr,
          providerStr,
          p.orderId || 'N/A',
          p.associatedId,
          formattedDate,
          p.amount !== undefined ? `NGN ${p.amount.toLocaleString()}` : 'N/A'
        ]);
      });

      const ws = XLSX.utils.aoa_to_sheet(dataRows);

      // Force string format for PIN Code so Excel doesn't show them in scientific notation
      const pinsStartRow = 22; // 0-indexed row where PIN rows start
      for (let i = pinsStartRow; i < dataRows.length; i++) {
        const pinCellRef = XLSX.utils.encode_cell({ r: i, c: 1 }); // Row i, Col 1 (PIN Code column B)
        if (ws[pinCellRef]) {
          ws[pinCellRef].t = 's'; // Set cell type to String
        }
      }

      // Configure beautiful column widths to prevent text clipping/mushing
      const colWidths = [
        { wch: 8 },   // S/N (Col A)
        { wch: 20 },  // PIN Code (Col B)
        { wch: 12 },  // Type (Col C)
        { wch: 32 },  // Category/Status (Col D)
        { wch: 24 },  // Payment Gateway / Channel (Col E)
        { wch: 26 },  // Order Reference (Col F)
        { wch: 45 },  // Associated Student ID (Col G)
        { wch: 26 },  // Date & Time (Col H)
        { wch: 22 }   // Revenue Amount (Col I)
      ];
      ws['!cols'] = colWidths;

      XLSX.utils.book_append_sheet(wb, ws, "Revenue Audit");
      XLSX.writeFile(wb, `CoLearn_Revenue_Report_${schoolShort}_${monthName}_${revYear}.xlsx`);
      toast.success("Excel spreadsheet report downloaded successfully!");
    } catch (err: any) {
      console.error("Failed to generate Excel sheet:", err);
      toast.error(`Spreadsheet generation failed: ${err.message}`);
    }
  };

  const downloadRevenuePDF = () => {
    if (!calculatedRevenue) return;

    try {
      const doc = new jsPDF({
        orientation: "portrait",
        unit: "mm",
        format: "a4"
      });

      const selectedSchool = universities.find(u => u.id === revUni);
      const schoolName = selectedSchool ? selectedSchool.name : revUni.toUpperCase();
      const schoolShort = selectedSchool ? selectedSchool.shortName : revUni.toUpperCase();
      
      const monthNames = [
        "January", "February", "March", "April", "May", "June", 
        "July", "August", "September", "October", "November", "December"
      ];
      const monthName = monthNames[parseInt(revMonth) - 1] || revMonth;

      // 1. Header Banner
      doc.setFillColor(15, 23, 42); // slate-900
      doc.rect(0, 0, 210, 45, "F");

      // Draw elegant bottom accent bar
      doc.setFillColor(217, 119, 6); // amber-600
      doc.rect(0, 43, 210, 2, "F");

      // Header Text
      doc.setTextColor(255, 255, 255);
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(22);
      doc.text("COLEARN STUDY PORTAL", 15, 18);

      doc.setFont("Helvetica", "normal");
      doc.setFontSize(10);
      doc.setTextColor(156, 163, 175); // light grey
      doc.text("OFFICIAL ACADEMIC REVENUE AUDIT STATEMENT", 15, 25);

      doc.setFont("Helvetica", "italic");
      doc.setFontSize(9);
      doc.setTextColor(209, 213, 219);
      doc.text(`Generated on: ${new Date().toLocaleString()}`, 15, 34);

      // 2. Metadata Information Block
      doc.setFillColor(248, 250, 252); // slate-50
      doc.setDrawColor(226, 232, 240); // slate-200
      doc.rect(15, 53, 180, 24, "FD");

      // Column 1
      doc.setTextColor(100, 116, 139); // slate-500
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(8);
      doc.text("UNIVERSITY INSTITUTION", 20, 60);
      
      doc.setTextColor(15, 23, 42); // slate-900
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(11);
      doc.text(`${schoolShort}`, 20, 66);
      doc.setFont("Helvetica", "normal");
      doc.setFontSize(8.5);
      doc.text(`${schoolName.substring(0, 50)}${schoolName.length > 50 ? '...' : ''}`, 20, 71);

      // Column 2
      doc.setTextColor(100, 116, 139); // slate-500
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(8);
      doc.text("AUDIT REPORT PERIOD", 130, 60);

      doc.setTextColor(217, 119, 6); // amber-600
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(12);
      doc.text(`${monthName.toUpperCase()} ${revYear}`, 130, 67);
      
      doc.setTextColor(100, 116, 139);
      doc.setFont("Helvetica", "normal");
      doc.setFontSize(8.5);
      doc.text(`System ID: REF-${revUni.toUpperCase()}-${revYear}`, 130, 72);

      // 3. Financial Summary Cards (5 Cards Layout)
      // Card 1: Grand Total
      doc.setFillColor(254, 243, 199); // amber-100 background
      doc.setDrawColor(245, 158, 11); // amber-500 border
      doc.rect(15, 83, 42, 32, "FD");
      
      doc.setTextColor(146, 64, 14); // amber-800
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(7.5);
      doc.text("GRAND TOTAL", 18, 90);
      
      doc.setTextColor(217, 119, 6); // amber-600
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(12);
      doc.text(`N${calculatedRevenue.grandTotal.toLocaleString()}`, 18, 99);
      
      doc.setFont("Helvetica", "normal");
      doc.setFontSize(7);
      doc.setTextColor(180, 83, 9);
      doc.text("Audited Net Income", 18, 107);

      // Card 2: Takano Pay Bank Income (Teal Theme)
      doc.setFillColor(240, 253, 250); // teal-50
      doc.setDrawColor(20, 184, 166); // teal-500 border
      doc.rect(60, 83, 42, 32, "FD");

      doc.setTextColor(15, 118, 110); // teal-700
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(7.5);
      doc.text("TAKANO PAY (BANK)", 63, 90);

      doc.setTextColor(13, 148, 136); // teal-600
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(12);
      doc.text(`N${(calculatedRevenue.takanoTotalRevenue || 0).toLocaleString()}`, 63, 99);

      doc.setFont("Helvetica", "normal");
      doc.setFontSize(7);
      doc.setTextColor(15, 118, 110);
      doc.text(`${(calculatedRevenue.takanoStandardCount || 0) + (calculatedRevenue.takanoPlusCount || 0)} Pins (${calculatedRevenue.takanoOrdersCount || 0} Orders)`, 63, 107);

      // Card 3: Standard PIN Income
      doc.setFillColor(248, 250, 252); // slate-50
      doc.setDrawColor(226, 232, 240); // slate-200
      doc.rect(105, 83, 44, 32, "FD");

      doc.setTextColor(100, 116, 139); // slate-500
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(7.5);
      doc.text("STANDARD PIN INCOME", 108, 90);

      doc.setTextColor(15, 23, 42); // slate-900
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(11);
      doc.text(`N${calculatedRevenue.standardTotalRevenue.toLocaleString()}`, 108, 99);

      doc.setFont("Helvetica", "normal");
      doc.setFontSize(7);
      doc.setTextColor(100, 116, 139);
      doc.text(`${calculatedRevenue.standardTransferred + calculatedRevenue.standardUsedDirect + (calculatedRevenue.takanoStandardCount || 0) + (calculatedRevenue.paystackStandardCount || 0)} Pins`, 108, 107);

      // Card 4: PLUS PIN
      doc.setFillColor(248, 250, 252); // slate-50
      doc.setDrawColor(226, 232, 240); // slate-200
      doc.rect(152, 83, 43, 15, "FD");

      doc.setTextColor(100, 116, 139); // slate-500
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(7);
      doc.text("PLUS PIN INCOME", 155, 89);

      doc.setTextColor(15, 23, 42); // slate-900
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(9.5);
      doc.text(`N${calculatedRevenue.plusTotalRevenue.toLocaleString()}`, 155, 95);

      // Card 5: Lending Settlements
      doc.setFillColor(248, 250, 252); // slate-50
      doc.setDrawColor(226, 232, 240); // slate-200
      doc.rect(152, 100, 43, 15, "FD");

      doc.setTextColor(100, 116, 139); // slate-500
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(7);
      doc.text("LENDING RECOVERY", 155, 106);

      doc.setTextColor(15, 23, 42); // slate-900
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(9.5);
      doc.text(`N${(calculatedRevenue.lendingTotalRevenue || 0).toLocaleString()}`, 155, 112);

      // 4. Breakdown Table
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(10.5);
      doc.setTextColor(15, 23, 42);
      doc.text("ACTIVATION SOURCE & BREAKDOWN", 15, 124);

      // Table Header Row
      doc.setFillColor(30, 41, 59); // slate-800
      doc.rect(15, 127, 180, 7.5, "F");
      
      doc.setTextColor(255, 255, 255);
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(7.5);
      doc.text("ACTIVATION PIN DESCRIPTION", 18, 132);
      doc.text("STANDARD", 100, 132, { align: "center" });
      doc.text("PLUS", 135, 132, { align: "center" });
      doc.text("TOTAL PINS", 168, 132, { align: "center" });

      // Row helper function
      const drawRow = (yPos: number, description: string, stdCount: number, plusCount: number, bgEven: boolean) => {
        if (bgEven) {
          doc.setFillColor(248, 250, 252);
          doc.rect(15, yPos, 180, 8, "F");
        }
        doc.setDrawColor(241, 245, 249);
        doc.line(15, yPos + 8, 195, yPos + 8);

        doc.setTextColor(51, 65, 85);
        doc.setFont("Helvetica", "normal");
        doc.setFontSize(8);
        doc.text(description, 18, yPos + 5.5);
        
        doc.setFont("Helvetica", "bold");
        doc.text(stdCount.toString(), 100, yPos + 5.5, { align: "center" });
        doc.text(plusCount.toString(), 135, yPos + 5.5, { align: "center" });
        
        doc.setTextColor(15, 23, 42);
        doc.text((stdCount + plusCount).toString(), 168, yPos + 5.5, { align: "center" });
      };

      // Draw rows
      drawRow(134.5, "Takano Pay Bank Transfer Restock PINs (Automated IMAP Alerts)", calculatedRevenue.takanoStandardCount || 0, calculatedRevenue.takanoPlusCount || 0, true);
      drawRow(142.5, "Paystack Gateway Restock PINs (Standard & PLUS)", calculatedRevenue.paystackStandardCount || 0, calculatedRevenue.paystackPlusCount || 0, false);
      drawRow(150.5, "Standard / PLUS Transferred Non-Lent PINs (Upfront)", calculatedRevenue.standardTransferred, calculatedRevenue.plusTransferred, true);
      drawRow(158.5, "Directly Activated Student Portal PINs", calculatedRevenue.standardUsedDirect, calculatedRevenue.plusUsedDirect, false);
      drawRow(166.5, "Settled Borrowed/Lent PINs (Wholesale Debt Cleared)", calculatedRevenue.lendingStandardCount || 0, calculatedRevenue.lendingPlusCount || 0, true);

      // 5. Audit Log Details
      doc.setFont("Helvetica", "bold");
      doc.setFontSize(10.5);
      doc.setTextColor(15, 23, 42);
      doc.text("CHRONOLOGICAL CALCULATION STEPS & ORDERS", 15, 183);

      // Log Panel background
      doc.setFillColor(248, 250, 252); // slate-50
      doc.setDrawColor(226, 232, 240); // slate-200
      
      const logBoxHeight = Math.min(78, 10 + (calculatedRevenue.details.length * 5.2));
      doc.rect(15, 187, 180, logBoxHeight, "FD");

      doc.setTextColor(71, 85, 105);
      doc.setFont("Courier", "normal"); // Monospaced feel
      doc.setFontSize(7.5);

      let lineY = 193;
      calculatedRevenue.details.forEach((line) => {
        if (lineY < 187 + logBoxHeight - 4) {
          doc.text(line.substring(0, 95), 20, lineY);
          lineY += 5;
        }
      });

      // 6. Security & Verification Footer
      const footerY = 275;
      doc.setDrawColor(226, 232, 240);
      doc.line(15, footerY - 5, 195, footerY - 5);

      doc.setFont("Helvetica", "bold");
      doc.setFontSize(8);
      doc.setTextColor(100, 116, 139);
      doc.text("COLEARN SYSTEM PROTOCOL VERIFIED REPORT", 15, footerY);
      
      doc.setFont("Helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(148, 163, 184);
      doc.text("This report is programmatically generated directly from live system node logs. Access is strictly governed under Overseer guidelines.", 15, footerY + 4);
      
      const pins = calculatedRevenue.pins || [];
      const totalPages = 1 + Math.ceil(pins.length / 22);

      doc.setFont("Helvetica", "bold");
      doc.setFontSize(8);
      doc.setTextColor(100, 116, 139);
      doc.text(`Page 1 of ${totalPages}`, 195, footerY, { align: "right" });

      // Generate additional pages for detailed pin list
      let currentPinIndex = 0;
      let currentPage = 2;

      while (currentPinIndex < pins.length) {
        doc.addPage();
        
        // Header for subsequent pages
        doc.setFillColor(15, 23, 42); // slate-900
        doc.rect(0, 0, 210, 20, "F");
        
        doc.setFillColor(217, 119, 6); // amber-600
        doc.rect(0, 19, 210, 1, "F");

        doc.setTextColor(255, 255, 255);
        doc.setFont("Helvetica", "bold");
        doc.setFontSize(11);
        doc.text("COLEARN STUDY PORTAL - DETAILED ACTIVATION RECORDS", 15, 12);
        
        doc.setFont("Helvetica", "normal");
        doc.setFontSize(8);
        doc.setTextColor(209, 213, 219);
        doc.text(`${schoolShort} • ${monthName.toUpperCase()} ${revYear}`, 195, 12, { align: "right" });

        // Table Header
        const tableTop = 28;
        doc.setFillColor(30, 41, 59); // slate-800
        doc.rect(15, tableTop, 180, 8, "F");

        doc.setTextColor(255, 255, 255);
        doc.setFont("Helvetica", "bold");
        doc.setFontSize(8);
        doc.text("S/N", 18, tableTop + 5);
        doc.text("PIN CODE", 28, tableTop + 5);
        doc.text("TYPE", 62, tableTop + 5);
        doc.text("SOURCE / GATEWAY", 78, tableTop + 5);
        doc.text("ORDER / ASSOCIATED ID", 125, tableTop + 5);
        doc.text("DATE & TIME", 168, tableTop + 5);

        // Draw up to 22 records on this page
        let yPos = tableTop + 8;
        const pageLimit = Math.min(currentPinIndex + 22, pins.length);
        
        for (let i = currentPinIndex; i < pageLimit; i++) {
          const pin = pins[i];
          const isEven = (i - currentPinIndex) % 2 === 0;
          
          if (isEven) {
            doc.setFillColor(248, 250, 252);
            doc.rect(15, yPos, 180, 8, "F");
          }
          doc.setDrawColor(241, 245, 249);
          doc.line(15, yPos + 8, 195, yPos + 8);

          doc.setTextColor(51, 65, 85);
          doc.setFont("Helvetica", "normal");
          doc.setFontSize(8);
          
          doc.text((i + 1).toString(), 18, yPos + 5);
          
          doc.setFont("Courier", "bold");
          doc.text(pin.code, 28, yPos + 5);
          
          doc.setFont("Helvetica", "bold");
          if (pin.type === 'plus') {
            doc.setTextColor(79, 70, 229); // indigo-600
            doc.text("PLUS", 62, yPos + 5);
          } else {
            doc.setTextColor(100, 116, 139); // slate-500
            doc.text("STD", 62, yPos + 5);
          }
          
          if (pin.status === 'takano_restock' || pin.provider === 'takano_pay') {
            doc.setTextColor(13, 148, 136); // teal-600
            doc.setFont("Helvetica", "bold");
            doc.text("TAKANO PAY", 78, yPos + 5);
          } else if (pin.status === 'paystack_restock') {
            doc.setTextColor(59, 130, 246);
            doc.setFont("Helvetica", "bold");
            doc.text("PAYSTACK", 78, yPos + 5);
          } else {
            doc.setTextColor(51, 65, 85);
            doc.setFont("Helvetica", "normal");
            doc.text(pin.status === 'transferred' ? "TRANSFERRED" : "USED DIRECT", 78, yPos + 5);
          }
          
          doc.setFont("Helvetica", "normal");
          doc.setTextColor(51, 65, 85);
          doc.text((pin.associatedId || '').substring(0, 28), 125, yPos + 5);
          
          const formattedDate = new Date(pin.timestamp).toLocaleDateString();
          doc.setFontSize(7.5);
          doc.text(formattedDate, 168, yPos + 5);
          
          yPos += 8;
        }

        // Footer
        doc.setDrawColor(226, 232, 240);
        doc.line(15, footerY - 5, 195, footerY - 5);

        doc.setFont("Helvetica", "bold");
        doc.setFontSize(8);
        doc.setTextColor(100, 116, 139);
        doc.text("COLEARN SYSTEM PROTOCOL VERIFIED REPORT", 15, footerY);
        
        doc.setFont("Helvetica", "normal");
        doc.setFontSize(7.5);
        doc.setTextColor(148, 163, 184);
        doc.text("This report is programmatically generated directly from live system node logs. Access is strictly governed under Overseer guidelines.", 15, footerY + 4);
        
        doc.setFont("Helvetica", "bold");
        doc.setFontSize(8);
        doc.setTextColor(100, 116, 139);
        doc.text(`Page ${currentPage} of ${totalPages}`, 195, footerY, { align: "right" });

        currentPinIndex = pageLimit;
        currentPage++;
      }

      doc.save(`CoLearn_Revenue_Report_${schoolShort}_${monthName}_${revYear}.pdf`);
      toast.success("Stylized revenue report downloaded successfully!");
    } catch (err: any) {
      console.error("Failed to generate PDF:", err);
      toast.error(`PDF generation failed: ${err.message}`);
    }
  };

  return (
    <div className="space-y-6">
      {/* Overseer Executive Header */}
      <div className="border-b pb-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-foreground">
              Overseer Controls
            </h2>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground font-medium">
              <span className="text-violet-700 dark:text-violet-400 font-semibold">Platform-Wide Administration</span>
              <span aria-hidden="true">·</span>
              <span><strong className="text-foreground">{universities.length}</strong> Active Campuses</span>
            </div>
          </div>

          <div className="flex items-center gap-2 self-start sm:self-auto shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={() => fetchData(true)}
              className="text-xs h-8 gap-1.5"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Refresh Data
            </Button>
          </div>
        </div>
      </div>

      {/* Browser-Style Overseer Tabs Container */}
      <Tabs value={overseerTab} onValueChange={setOverseerTab} className="w-full space-y-0">
        {/* Browser Tabs Header Bar */}
        <div className="flex items-center gap-1.5 border-b border-border bg-muted/50 dark:bg-muted/25 px-3 pt-2.5 rounded-t-2xl overflow-x-auto no-scrollbar">
          <TabsList className="h-auto p-0 bg-transparent flex gap-1.5 border-none">
            <TabsTrigger
              value="revenue"
              className="px-4 py-2.5 text-xs font-bold rounded-t-xl transition-all flex items-center gap-2 border border-b-0 whitespace-nowrap cursor-pointer select-none data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:border-border data-[state=active]:shadow-xs data-[state=active]:border-t-2 data-[state=active]:border-t-amber-500 bg-transparent text-muted-foreground border-transparent hover:bg-muted/60 hover:text-foreground relative -mb-[1px] z-10"
            >
              <TrendingUp className="h-3.5 w-3.5 text-amber-500" />
              <span>Revenue & Audits</span>
            </TabsTrigger>

            <TabsTrigger
              value="pricing"
              className="px-4 py-2.5 text-xs font-bold rounded-t-xl transition-all flex items-center gap-2 border border-b-0 whitespace-nowrap cursor-pointer select-none data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:border-border data-[state=active]:shadow-xs data-[state=active]:border-t-2 data-[state=active]:border-t-emerald-500 bg-transparent text-muted-foreground border-transparent hover:bg-muted/60 hover:text-foreground relative -mb-[1px] z-10"
            >
              <DollarSign className="h-3.5 w-3.5 text-emerald-500" />
              <span>Retail Pricing</span>
            </TabsTrigger>

            <TabsTrigger
              value="takano"
              onClick={fetchTakanoLogs}
              className="px-4 py-2.5 text-xs font-bold rounded-t-xl transition-all flex items-center gap-2 border border-b-0 whitespace-nowrap cursor-pointer select-none data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:border-border data-[state=active]:shadow-xs data-[state=active]:border-t-2 data-[state=active]:border-t-teal-500 bg-transparent text-muted-foreground border-transparent hover:bg-muted/60 hover:text-foreground relative -mb-[1px] z-10"
            >
              <Building2 className="h-3.5 w-3.5 text-teal-500" />
              <span>Bank & Takano Pay</span>
            </TabsTrigger>

            <TabsTrigger
              value="access"
              className="px-4 py-2.5 text-xs font-bold rounded-t-xl transition-all flex items-center gap-2 border border-b-0 whitespace-nowrap cursor-pointer select-none data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:border-border data-[state=active]:shadow-xs data-[state=active]:border-t-2 data-[state=active]:border-t-violet-500 bg-transparent text-muted-foreground border-transparent hover:bg-muted/60 hover:text-foreground relative -mb-[1px] z-10"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
              <span>Access & Security</span>
            </TabsTrigger>

            <TabsTrigger
              value="universities"
              className="px-4 py-2.5 text-xs font-bold rounded-t-xl transition-all flex items-center gap-2 border border-b-0 whitespace-nowrap cursor-pointer select-none data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:border-border data-[state=active]:shadow-xs data-[state=active]:border-t-2 data-[state=active]:border-t-blue-500 bg-transparent text-muted-foreground border-transparent hover:bg-muted/60 hover:text-foreground relative -mb-[1px] z-10"
            >
              <School className="h-3.5 w-3.5 text-blue-500" />
              <span>Campuses & Catalog</span>
            </TabsTrigger>
          </TabsList>
        </div>

        {/* Browser Content Body: 100% full width, attached seamlessly */}
        <div className="w-full rounded-b-2xl border border-t-0 bg-card p-4 sm:p-6 shadow-2xs">
          {/* TAB 3: ACCESS & SECURITY */}
          <TabsContent value="access" className="space-y-6 mt-0 focus-visible:outline-none">
          {/* 1. Elevate Level 4 */}
          <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-violet-500" />
            Admin & University Assignment
          </CardTitle>
          <CardDescription>
            Elevate a user to Level 4 Admin or assign their university to FUTO.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <form onSubmit={handleElevate} className="flex flex-col md:flex-row gap-4 items-end">
            <div className="flex-1 space-y-2 w-full">
              <Label htmlFor="elevateId">Target User School ID / Student ID</Label>
              <Input 
                id="elevateId"
                placeholder="Enter unique StudentID (e.g. 2021110052)" 
                value={elevateStudentId}
                onChange={(e) => setElevateStudentId(e.target.value)}
                required
              />
            </div>
            <div className="flex flex-wrap gap-2 w-full md:w-auto">
              <Button type="submit" disabled={elevateLoading} className="flex-1 md:flex-initial bg-violet-600 hover:bg-violet-700">
                {elevateLoading ? 'Elevating...' : 'Elevate to Level 4'}
              </Button>
              <Button 
                type="button" 
                onClick={handleSetAtToFuto} 
                disabled={elevateLoading} 
                variant="outline" 
                className="flex-1 md:flex-initial border-violet-500 text-violet-700 hover:bg-violet-50"
              >
                Assign University (FUTO)
              </Button>
            </div>
          </form>

          <div className="pt-4 border-t flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="text-sm text-muted-foreground">
              Need to access FUTO courses on your current account?
            </div>
            <Button 
              type="button" 
              onClick={handleSetMyAtToFuto} 
              disabled={elevateLoading} 
              variant="outline" 
              className="w-full sm:w-auto bg-amber-50 border-amber-300 text-amber-700 hover:bg-amber-100"
            >
              Set My University to FUTO
            </Button>
          </div>

          <div className="pt-4 border-t flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="text-sm text-muted-foreground">
              <strong>Campus Assignment Tool:</strong> Associate all existing courses with FUTO and clean up legacy university tags on notes and question sheets.
            </div>
            <Button 
              type="button" 
              onClick={handleMigrateToFuto} 
              disabled={migrating} 
              className="w-full sm:w-auto bg-amber-600 hover:bg-amber-700 text-white"
            >
              {migrating ? 'Migrating Database...' : "Migrate Courses & Notes to FUTO"}
            </Button>
          </div>

          <div className="pt-4 border-t space-y-4">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="text-sm font-semibold flex items-center gap-2">
                  <BookOpen className="h-4 w-4 text-emerald-600" />
                  Consolidate Past Questions into Question Sheets (1 Read/Sheet)
                </div>
                <p className="text-xs text-muted-foreground max-w-xl">
                  Bundles all individual documents from the <code className="text-pink-600 font-mono">questions</code> collection directly into an array on their matching <code className="text-pink-600 font-mono">questionSheets</code> documents. This permanently reduces mobile sync reads by <strong>over 95%</strong> (from 3,500+ reads down to ~40 reads).
                </p>
              </div>

              <div className="flex items-center gap-2 w-full sm:w-auto">
                {mergeStats.status === 'completed' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setMergeStats({
                      status: 'idle',
                      stage: 'Idle',
                      progressPercent: 0,
                      sheetsMerged: 0,
                      questionsMerged: 0,
                      totalSheets: 0,
                      totalQuestions: 0,
                      currentStep: 0,
                      totalSteps: 5,
                    })}
                    className="text-xs"
                  >
                    Dismiss Indicator
                  </Button>
                )}
                <Button 
                  type="button" 
                  onClick={handleMergePastQuestionsIntoSheets} 
                  disabled={mergingQuestions} 
                  className="w-full sm:w-auto bg-emerald-600 hover:bg-emerald-700 text-white flex items-center justify-center gap-2 shadow-sm"
                >
                  {mergingQuestions ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Merging... {mergeStats.progressPercent}%</span>
                    </>
                  ) : (
                    <>
                      <Database className="h-4 w-4" />
                      <span>Merge Questions into Sheets</span>
                    </>
                  )}
                </Button>
              </div>
            </div>

            {/* Dedicated Real-Time Merger Progress Indicator Panel */}
            {mergeStats.status !== 'idle' && (
              <div className={`rounded-xl border p-4.5 transition-all duration-300 ${
                mergeStats.status === 'completed' 
                  ? 'bg-emerald-50/70 border-emerald-300 dark:bg-emerald-950/30 dark:border-emerald-800' 
                  : mergeStats.status === 'error'
                  ? 'bg-red-50/70 border-red-300 dark:bg-red-950/30 dark:border-red-800'
                  : 'bg-slate-50/90 border-emerald-300 dark:bg-slate-900/70 dark:border-emerald-800/60 shadow-sm'
              }`}>
                {/* Header row: Status, Step indicator & Numerical percentage */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
                  <div className="flex items-start gap-3">
                    <div className="pt-0.5">
                      {mergeStats.status === 'running' && (
                        <Loader2 className="h-4 w-4 animate-spin text-emerald-600 shrink-0" />
                      )}
                      {mergeStats.status === 'completed' && (
                        <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" />
                      )}
                      {mergeStats.status === 'error' && (
                        <AlertTriangle className="h-5 w-5 text-red-600 shrink-0" />
                      )}
                    </div>
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-foreground">
                          {mergeStats.stage}
                        </span>
                        {mergeStats.status === 'running' && (
                          <Badge variant="outline" className="text-[11px] font-medium bg-emerald-100/70 text-emerald-800 border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-300">
                            Step {mergeStats.currentStep} of {mergeStats.totalSteps}
                          </Badge>
                        )}
                        {mergeStats.status === 'completed' && (
                          <Badge className="text-[11px] bg-emerald-600 text-white hover:bg-emerald-600">
                            Finished at {mergeStats.completedAt}
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        {mergeStats.message}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center">
                    <span className={`text-3xl font-black font-mono tracking-tight ${
                      mergeStats.status === 'completed'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : mergeStats.status === 'error'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-foreground'
                    }`}>
                      {mergeStats.progressPercent}%
                    </span>
                  </div>
                </div>

                {/* Animated Horizontal Progress Bar */}
                <div className="w-full bg-slate-200 dark:bg-slate-800 h-3 rounded-full overflow-hidden p-0.5 relative mb-4">
                  <div 
                    className={`h-full rounded-full transition-all duration-300 ease-out ${
                      mergeStats.status === 'completed'
                        ? 'bg-emerald-600'
                        : mergeStats.status === 'error'
                        ? 'bg-red-500'
                        : 'bg-emerald-600'
                    }`}
                    style={{ width: `${Math.max(3, mergeStats.progressPercent)}%` }}
                  />
                </div>

                {/* Live Metrics Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="bg-white/90 dark:bg-slate-800/90 rounded-lg p-2.5 border border-slate-200/80 dark:border-slate-700/60 shadow-xs">
                    <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Sheets Merged</div>
                    <div className="text-base font-bold text-foreground mt-0.5">
                      {mergeStats.sheetsMerged} <span className="text-xs font-normal text-muted-foreground">/ {mergeStats.totalSheets || '—'}</span>
                    </div>
                  </div>

                  <div className="bg-white/90 dark:bg-slate-800/90 rounded-lg p-2.5 border border-slate-200/80 dark:border-slate-700/60 shadow-xs">
                    <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Questions Consolidated</div>
                    <div className="text-base font-bold text-foreground mt-0.5">
                      {mergeStats.questionsMerged.toLocaleString()} <span className="text-xs font-normal text-muted-foreground">/ {mergeStats.totalQuestions ? mergeStats.totalQuestions.toLocaleString() : '—'}</span>
                    </div>
                  </div>

                  <div className="bg-white/90 dark:bg-slate-800/90 rounded-lg p-2.5 border border-slate-200/80 dark:border-slate-700/60 shadow-xs">
                    <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Avg Qs / Sheet</div>
                    <div className="text-base font-bold text-foreground mt-0.5">
                      {mergeStats.sheetsMerged > 0 ? (mergeStats.questionsMerged / mergeStats.sheetsMerged).toFixed(1) : '—'}
                    </div>
                  </div>

                  <div className="bg-white/90 dark:bg-slate-800/90 rounded-lg p-2.5 border border-slate-200/80 dark:border-slate-700/60 shadow-xs">
                    <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Read Cost Reduction</div>
                    <div className="text-base font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">
                      ~98% Less Reads
                    </div>
                  </div>
                </div>

                {/* Real-time active item tag when running */}
                {mergeStats.status === 'running' && mergeStats.currentSheetName && (
                  <div className="mt-3 text-xs text-muted-foreground flex items-center gap-2 font-mono bg-white/70 dark:bg-slate-800/70 px-3 py-1.5 rounded-md border border-slate-200/60 dark:border-slate-700/50">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600 shrink-0" />
                    <span>Processing: <strong className="text-foreground">{mergeStats.currentSheetName}</strong></span>
                  </div>
                )}

                {/* Error Box if needed */}
                {mergeStats.status === 'error' && mergeStats.errorMsg && (
                  <div className="mt-3 text-xs text-red-700 dark:text-red-300 bg-red-100/70 dark:bg-red-900/30 p-3 rounded-lg border border-red-200 dark:border-red-800">
                    <strong>Error Details:</strong> {mergeStats.errorMsg}
                  </div>
                )}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* 2. Mobile App Screenshot Authorization (Direct Student ID Bypass - No Elevation) */}
      <Card className="border-cyan-200 dark:border-cyan-900 shadow-xs">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-cyan-700 dark:text-cyan-400">
            <Camera className="h-5 w-5" />
            Mobile App Screenshot Authorization (By Student ID)
          </CardTitle>
          <CardDescription>
            Grant or revoke mobile app screenshot and screen recording ability to any specific Student ID without raising their account permission level (they remain Level 1, Level 2, etc.).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <form onSubmit={handleLookupScreenshotUser} className="flex flex-col md:flex-row gap-4 items-end">
            <div className="flex-1 space-y-2 w-full">
              <Label htmlFor="screenshotStudentId">Enter Target Student ID / School ID</Label>
              <div className="relative">
                <Input
                  id="screenshotStudentId"
                  placeholder="e.g. 2021110052 or CLN-XXXX"
                  value={screenshotTargetStudentId}
                  onChange={(e) => setScreenshotTargetStudentId(e.target.value)}
                  className="pr-10"
                />
                <Smartphone className="absolute right-3 top-2.5 h-4 w-4 text-muted-foreground" />
              </div>
            </div>
            <Button 
              type="submit" 
              disabled={screenshotLoading || !screenshotTargetStudentId.trim()} 
              className="w-full md:w-auto bg-cyan-600 hover:bg-cyan-700 text-white"
            >
              {screenshotLoading ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : <Camera className="h-4 w-4 mr-1.5" />}
              Find Student
            </Button>
          </form>

          {searchedScreenshotUser && (
            <div className="p-4 rounded-xl border border-cyan-200 bg-cyan-50/50 dark:bg-cyan-950/20 dark:border-cyan-900 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-foreground text-base">
                      {searchedScreenshotUser.username || searchedScreenshotUser.name || 'Unnamed Student'}
                    </span>
                    <Badge variant="outline" className="font-mono text-xs">
                      ID: {searchedScreenshotUser.studentId}
                    </Badge>
                    <Badge className="bg-slate-700 text-white text-xs">
                      Account Level: {searchedScreenshotUser.level || '1'} (Standard User)
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {searchedScreenshotUser.email || 'No email'} • University: {(searchedScreenshotUser.At || 'futo').toUpperCase()}
                  </p>
                </div>

                <div className="flex items-center gap-3">
                  <div className="text-right">
                    <div className="text-[11px] font-semibold text-muted-foreground uppercase">Current Access</div>
                    <Badge className={searchedScreenshotUser.canTakeScreenshots ? "bg-emerald-600 text-white" : "bg-red-500 text-white"}>
                      {searchedScreenshotUser.canTakeScreenshots ? "Allowed" : "Restricted"}
                    </Badge>
                  </div>

                  <Button
                    type="button"
                    size="sm"
                    onClick={() => handleToggleScreenshotPermission(
                      searchedScreenshotUser.id,
                      Boolean(searchedScreenshotUser.canTakeScreenshots),
                      searchedScreenshotUser.studentId,
                      searchedScreenshotUser.username || '',
                      searchedScreenshotUser.level || '1'
                    )}
                    disabled={screenshotLoading}
                    className={searchedScreenshotUser.canTakeScreenshots ? "bg-red-600 hover:bg-red-700 text-white" : "bg-emerald-600 hover:bg-emerald-700 text-white"}
                  >
                    {searchedScreenshotUser.canTakeScreenshots ? (
                      <>
                        <Lock className="h-4 w-4 mr-1.5" /> Revoke Screenshot Access
                      </>
                    ) : (
                      <>
                        <Unlock className="h-4 w-4 mr-1.5" /> Grant Screenshot Access
                      </>
                    )}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* List of currently authorized students */}
          <div className="space-y-2 pt-2 border-t">
            <div className="flex items-center justify-between">
              <h4 className="font-bold text-xs uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <Camera className="h-3.5 w-3.5 text-cyan-600" />
                Active Authorized Screenshot Users ({screenshotAllowedUsers.length})
              </h4>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => fetchScreenshotUsers(true)}
                className="text-xs h-7 text-muted-foreground hover:text-foreground"
              >
                <RefreshCw className="h-3 w-3 mr-1" /> Refresh List
              </Button>
            </div>

            {screenshotAllowedUsers.length === 0 ? (
              <p className="text-xs text-muted-foreground italic py-2">
                No individual student accounts currently have custom screenshot authorization.
              </p>
            ) : (
              <div className="max-h-48 overflow-y-auto space-y-2">
                {screenshotAllowedUsers.map((u) => (
                  <div key={u.id} className="flex items-center justify-between p-2.5 rounded-lg border bg-card text-xs">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">{u.username || 'Student'}</span>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {u.studentId}
                        </Badge>
                        <span className="text-[10px] text-muted-foreground">
                          Level {u.level || '1'} (No Permission Elevation)
                        </span>
                      </div>
                      <span className="text-[11px] text-muted-foreground">{u.email}</span>
                    </div>

                    <Button
                      size="sm"
                      variant="outline"
                      className="text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/50 text-xs h-7 px-2"
                      onClick={() => handleToggleScreenshotPermission(
                        u.id,
                        true,
                        u.studentId,
                        u.username || '',
                        u.level || '1'
                      )}
                      disabled={screenshotLoading}
                    >
                      Revoke
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* 3. Compete Voice TURN Relay Configuration (ExpressTURN - Saved to Firestore system/webrtc) */}
      <Card className="border-indigo-200 dark:border-indigo-900 shadow-xs">
        <CardHeader>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-indigo-700 dark:text-indigo-400">
                <Radio className="h-5 w-5" />
                CoLearn Compete Voice — TURN Relay Credentials (ExpressTURN)
              </CardTitle>
              <CardDescription className="mt-1">
                Manage TURN relay credentials stored in Firestore (<code className="font-mono text-xs">system/webrtc</code>) for Web &amp; Mobile 1v1 Compete voice chat. STUN runs first at zero relay cost; TURN only relays traffic when Symmetric CGNAT or strict routers block direct UDP.
              </CardDescription>
            </div>
            <Badge className={turnEnabled ? 'bg-emerald-600 text-white self-start sm:self-center' : 'bg-stone-500 text-white self-start sm:self-center'}>
              {turnEnabled ? 'TURN Relay Active' : 'Pure STUN Only'}
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSaveTurnConfig} className="space-y-4">
            <div className="flex items-center justify-between p-3 rounded-xl border bg-muted/40">
              <div>
                <div className="text-sm font-semibold text-foreground">Enable TURN Relay Fallback</div>
                <div className="text-xs text-muted-foreground">
                  Allow Web and Mobile clients to use this TURN server when peer-to-peer STUN is NAT-blocked.
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant={turnEnabled ? 'default' : 'outline'}
                onClick={() => setTurnEnabled((v) => !v)}
                className={turnEnabled ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : ''}
              >
                {turnEnabled ? 'Enabled' : 'Disabled'}
              </Button>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="turnUrl" className="font-semibold">TURN Server Address</Label>
                <Input
                  id="turnUrl"
                  placeholder="free.expressturn.com:3478"
                  value={turnUrl}
                  onChange={(e) => setTurnUrl(e.target.value)}
                  className="font-mono text-xs"
                />
                <p className="text-[11px] text-muted-foreground">
                  Host &amp; port (both UDP and TCP transports are registered automatically).
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="turnUsername" className="font-semibold">TURN Username</Label>
                <Input
                  id="turnUsername"
                  placeholder="Enter TURN username"
                  value={turnUsername}
                  onChange={(e) => setTurnUsername(e.target.value)}
                  className="font-mono text-xs"
                />
                <p className="text-[11px] text-muted-foreground">
                  ExpressTURN / TURN account username.
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="turnPassword" className="font-semibold">TURN Password</Label>
                <div className="relative">
                  <Input
                    id="turnPassword"
                    type={turnShowPassword ? 'text' : 'password'}
                    placeholder={turnHasSavedPassword ? 'Saved (leave blank to keep existing)' : 'Enter TURN credential'}
                    value={turnPassword}
                    onChange={(e) => setTurnPassword(e.target.value)}
                    className="font-mono text-xs pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setTurnShowPassword((v) => !v)}
                    className="absolute right-2.5 top-2.5 text-muted-foreground hover:text-foreground cursor-pointer"
                    aria-label={turnShowPassword ? 'Hide TURN password' : 'Show TURN password'}
                  >
                    {turnShowPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Stored securely in Firestore, never in <code className="font-mono">.env</code>.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleResetTurnDefaults}
                disabled={turnSaving}
              >
                <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                Reset to ExpressTURN Defaults
              </Button>

              <Button
                type="submit"
                disabled={turnSaving}
                className="bg-indigo-600 hover:bg-indigo-700 text-white"
              >
                {turnSaving ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : <Radio className="h-4 w-4 mr-1.5" />}
                {turnSaving ? 'Saving Credentials...' : 'Save TURN Credentials'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* 4. Student Device Limit Policy (Overseer Authority — stored in system/config) */}
      <Card className="border-amber-200 dark:border-amber-900 shadow-xs">
        <CardHeader>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
                <Smartphone className="h-5 w-5" />
                Student Device Limit Policy
              </CardTitle>
              <CardDescription className="mt-1">
                Control how many active devices each regular student account can register per semester across Web and Mobile. Vendor accounts and Level 5 Overseers are automatically exempt and have unlimited devices.
              </CardDescription>
            </div>
            <div className="flex items-center gap-2 self-start sm:self-center">
              <Badge className="bg-amber-600 text-white">
                Students: Max {studentDeviceLimit} {studentDeviceLimit === 1 ? 'Device' : 'Devices'}
              </Badge>
              <Badge variant="outline" className="border-emerald-500/40 text-emerald-700 dark:text-emerald-300">
                Vendors &amp; L5: Unlimited
              </Badge>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSaveDeviceLimit} className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2 items-end">
              <div className="space-y-2">
                <Label htmlFor="studentDeviceLimit" className="font-semibold">
                  Maximum Devices Per Student (Per Semester)
                </Label>
                <Input
                  id="studentDeviceLimit"
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  value={studentDeviceLimit}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    setStudentDeviceLimit(Number.isNaN(val) ? 1 : val);
                  }}
                  required
                />
                <p className="text-[11px] text-muted-foreground">
                  Applied immediately to new device logins on both the Web portal and Mobile app.
                </p>
              </div>

              <div className="space-y-2">
                <span className="text-xs font-semibold text-muted-foreground block">Quick Presets</span>
                <div className="flex flex-wrap gap-2">
                  {[1, 2, 3, 5, 10].map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={studentDeviceLimit === preset ? 'default' : 'outline'}
                      onClick={() => setStudentDeviceLimit(preset)}
                      className={studentDeviceLimit === preset ? 'bg-amber-600 hover:bg-amber-700 text-white' : ''}
                    >
                      {preset} {preset === 1 ? 'Device' : 'Devices'}
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t">
              <Button
                type="submit"
                disabled={deviceLimitSaving}
                className="bg-amber-600 hover:bg-amber-700 text-white"
              >
                {deviceLimitSaving ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : <Smartphone className="h-4 w-4 mr-1.5" />}
                {deviceLimitSaving ? 'Saving Device Limit...' : 'Save Student Device Limit'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* 5. Referral Level 2 Upgrade Threshold (Overseer Authority — stored in system/config) */}
      <Card className="border-emerald-200 dark:border-emerald-900 shadow-xs">
        <CardHeader>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                <Award className="h-5 w-5" />
                Referral Level 2 Threshold
              </CardTitle>
              <CardDescription className="mt-1">
                Control how many activated student referrals a Level 1 student needs to automatically earn a Level 2 upgrade across both Web and Mobile.
              </CardDescription>
            </div>
            <div className="flex items-center gap-2 self-start sm:self-center">
              <Badge className="bg-emerald-600 text-white">
                Target: {referralThreshold} Activated {referralThreshold === 1 ? 'Referral' : 'Referrals'}
              </Badge>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSaveReferralThreshold} className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2 items-end">
              <div className="space-y-2">
                <Label htmlFor="referralThresholdForLevel2" className="font-semibold">
                  Activated Referrals Needed for Level 2
                </Label>
                <Input
                  id="referralThresholdForLevel2"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={referralThreshold}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    setReferralThreshold(Number.isNaN(val) ? 1 : val);
                  }}
                  required
                />
                <p className="text-[11px] text-muted-foreground">
                  Applied immediately to referral progress trackers and automatic Level 2 upgrades on Web and Mobile.
                </p>
              </div>

              <div className="space-y-2">
                <span className="text-xs font-semibold text-muted-foreground block">Quick Presets</span>
                <div className="flex flex-wrap gap-2">
                  {[3, 5, 10, 15, 20].map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={referralThreshold === preset ? 'default' : 'outline'}
                      onClick={() => setReferralThreshold(preset)}
                      className={referralThreshold === preset ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : ''}
                    >
                      {preset} {preset === 1 ? 'Referral' : 'Referrals'}
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t">
              <Button
                type="submit"
                disabled={referralThresholdSaving}
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
              >
                {referralThresholdSaving ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : <Users className="h-4 w-4 mr-1.5" />}
                {referralThresholdSaving ? 'Saving Threshold...' : 'Save Referral Threshold'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </TabsContent>

    {/* ========================================================================= */}
    {/* TAB 2: PRICING & PAYSTACK                                                 */}
    {/* ========================================================================= */}
    <TabsContent value="pricing" className="space-y-6 pt-1">
      {/* Activation PIN Pricing & Automatic Wholesale Tiers */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <DollarSign className="h-5 w-5 text-green-500" />
            Activation PIN Retail Pricing & Wholesale Tiers (Overseer Authority)
          </CardTitle>
          <CardDescription>
            Set student retail prices. Wholesale restock rates are automatically calculated: <strong>60% of retail</strong> for 1–4 PINs, and <strong>50% of retail</strong> for 5+ PINs.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <form onSubmit={handleSavePrices} className="space-y-6">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="standardPrice" className="font-semibold">Standard PIN Retail Price (₦)</Label>
                <Input 
                  id="standardPrice"
                  type="number"
                  min="1"
                  value={standardPrice}
                  onChange={(e) => setStandardPrice(parseInt(e.target.value) || 0)}
                  required
                />
                <p className="text-[11px] text-muted-foreground">Standard study portal access retail price</p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="plusPrice" className="font-semibold">PLUS PIN Retail Price (₦)</Label>
                <Input 
                  id="plusPrice"
                  type="number"
                  min="1"
                  value={plusPrice}
                  onChange={(e) => setPlusPrice(parseInt(e.target.value) || 0)}
                  required
                />
                <p className="text-[11px] text-muted-foreground">Premium PLUS study portal access retail price</p>
              </div>
            </div>

            {/* Calculated Wholesale Preview Card */}
            <div className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/50 dark:bg-emerald-950/20 space-y-3">
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                Automated Restock Wholesale Tier Calculations
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="p-3 bg-card border rounded-lg space-y-1">
                  <div className="font-bold text-foreground">Tier 1: 1 to 4 PINs (60% Retail)</div>
                  <div className="text-muted-foreground">
                    Standard: <strong className="text-emerald-600">₦{Math.round(standardPrice * 0.6).toLocaleString()}</strong> each
                  </div>
                  <div className="text-muted-foreground">
                    PLUS: <strong className="text-emerald-600">₦{Math.round(plusPrice * 0.6).toLocaleString()}</strong> each
                  </div>
                </div>
                <div className="p-3 bg-card border rounded-lg space-y-1">
                  <div className="font-bold text-foreground">Tier 2: 5+ PINs (50% Retail Wholesale)</div>
                  <div className="text-muted-foreground">
                    Standard: <strong className="text-emerald-600">₦{Math.round(standardPrice * 0.5).toLocaleString()}</strong> each
                  </div>
                  <div className="text-muted-foreground">
                    PLUS: <strong className="text-emerald-600">₦{Math.round(plusPrice * 0.5).toLocaleString()}</strong> each
                  </div>
                </div>
              </div>
            </div>

            <Button type="submit" disabled={priceLoading} className="bg-green-600 hover:bg-green-700 text-white">
              {priceLoading ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : null}
              {priceLoading ? 'Saving Retail Prices...' : 'Save Retail Prices'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </TabsContent>

    {/* ========================================================================= */}
    {/* TAB: BANK & TAKANO PAY CONFIGURATION                                      */}
    {/* ========================================================================= */}
    <TabsContent value="takano" className="space-y-6 pt-1">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-teal-700 dark:text-teal-400">
            <Building2 className="h-5 w-5 text-teal-600" />
            Takano Pay Bank Details & IMAP Scanner Configuration
          </CardTitle>
          <CardDescription>
            Configure the merchant receiving bank account, Gmail IMAP credentials for background credit alert scanning, and OpenAI-compatible LLM tool calling for transfer approvals.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Live Scanner Operational Status Banner */}
          <div className={`p-4 rounded-xl border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 ${
            takanoScannerStatus === 'ACTIVE_SCANNING'
              ? 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800'
              : 'bg-slate-50 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800'
          }`}>
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className={`inline-block h-2.5 w-2.5 rounded-full ${
                  takanoScannerStatus === 'ACTIVE_SCANNING'
                    ? 'bg-emerald-500'
                    : 'bg-amber-500'
                }`} />
                <span className="font-bold text-sm text-foreground">
                  Scanner Status:{' '}
                  {takanoScannerStatus === 'ACTIVE_SCANNING'
                    ? `Active (${takanoActiveOrdersCount} Pending Order${takanoActiveOrdersCount === 1 ? '' : 's'})`
                    : 'Standby (No Pending Orders)'}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {takanoScannerStatus === 'ACTIVE_SCANNING'
                  ? 'A vendor purchase is in progress. The inbox scanner is checking for transfer confirmations every 5 seconds.'
                  : 'The inbox scanner starts checking automatically when a vendor initiates a bank transfer order.'}
              </p>
            </div>
            <Badge 
              variant={takanoScannerStatus === 'ACTIVE_SCANNING' ? 'default' : 'outline'} 
              className={`text-xs shrink-0 ${takanoScannerStatus === 'ACTIVE_SCANNING' ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : 'text-muted-foreground border-slate-300 dark:border-slate-700'}`}
            >
              {takanoScannerStatus === 'ACTIVE_SCANNING' ? 'Polling (5s)' : 'Standby'}
            </Badge>
          </div>

          <form onSubmit={handleSaveTakanoConfig} className="space-y-6">
            {/* 1. Merchant Bank Details */}
            <div className="p-4 rounded-xl border border-teal-200 dark:border-teal-900 bg-teal-50/40 dark:bg-teal-950/20 space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="font-bold text-sm text-teal-900 dark:text-teal-200 flex items-center gap-2">
                  <CreditCard className="h-4 w-4 text-teal-600" /> Receiving Bank Account (Destination for Restock Transfers)
                </h4>
                <Badge variant="outline" className="bg-teal-100 text-teal-800 border-teal-300">Live Destination</Badge>
              </div>

              <div className="grid gap-4 md:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="takanoBankName" className="text-xs font-semibold">Bank / FinTech Name</Label>
                  <Input 
                    id="takanoBankName"
                    placeholder="e.g. PalmPay, OPay, Kuda, GTBank"
                    value={takanoBankName}
                    onChange={(e) => setTakanoBankName(e.target.value)}
                    required
                  />
                  <p className="text-[10px] text-muted-foreground">Shown to vendors at checkout</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoAccountNumber" className="text-xs font-semibold">Account Number (NUBAN)</Label>
                  <Input 
                    id="takanoAccountNumber"
                    placeholder="e.g. 8123456789"
                    value={takanoAccountNumber}
                    onChange={(e) => setTakanoAccountNumber(e.target.value)}
                    className="font-mono text-xs"
                    required
                  />
                  <p className="text-[10px] text-muted-foreground">10-digit account number</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoAccountName" className="text-xs font-semibold">Account Holder Name</Label>
                  <Input 
                    id="takanoAccountName"
                    placeholder="e.g. Takano Activation Pins Ltd"
                    value={takanoAccountName}
                    onChange={(e) => setTakanoAccountName(e.target.value)}
                    required
                  />
                  <p className="text-[10px] text-muted-foreground">Must match registered bank name</p>
                </div>
              </div>
            </div>

            {/* 2. Background IMAP Scanner Credentials */}
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="font-bold text-sm text-foreground flex items-center gap-2">
                  <Mail className="h-4 w-4 text-indigo-500" /> Background IMAP Scanner (Gmail Alert Inbox)
                </h4>
                <div className="flex items-center gap-2">
                  <label className="text-xs font-medium flex items-center gap-1.5 cursor-pointer">
                    <input 
                      type="checkbox" 
                      checked={takanoScannerEnabled}
                      onChange={(e) => setTakanoScannerEnabled(e.target.checked)}
                      className="rounded"
                    />
                    Scanner Enabled
                  </label>
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="takanoImapHost" className="text-xs font-mono">IMAP Host</Label>
                  <Input 
                    id="takanoImapHost"
                    value={takanoImapHost}
                    onChange={(e) => setTakanoImapHost(e.target.value)}
                    className="font-mono text-xs"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoImapPort" className="text-xs font-mono">IMAP Port</Label>
                  <Input 
                    id="takanoImapPort"
                    type="number"
                    value={takanoImapPort}
                    onChange={(e) => setTakanoImapPort(parseInt(e.target.value) || 993)}
                    className="font-mono text-xs"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoTargetSender" className="text-xs font-mono">Target Alert Sender</Label>
                  <Input 
                    id="takanoTargetSender"
                    value={takanoTargetSender}
                    onChange={(e) => setTakanoTargetSender(e.target.value)}
                    placeholder="e.g. successcugo@gmail.com"
                    className="font-mono text-xs"
                    required
                  />
                  <p className="text-[10px] text-muted-foreground">Emails from this address are scanned for alerts</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoImapUser" className="text-xs font-mono">IMAP User (Gmail)</Label>
                  <Input 
                    id="takanoImapUser"
                    value={takanoImapUser}
                    onChange={(e) => setTakanoImapUser(e.target.value)}
                    className="font-mono text-xs"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoImapPassword" className="text-xs font-mono">IMAP App Password</Label>
                  <Input 
                    id="takanoImapPassword"
                    type="password"
                    value={takanoImapPassword}
                    onChange={(e) => setTakanoImapPassword(e.target.value)}
                    placeholder={takanoHasImapPassword ? "Saved (leave blank to keep existing)" : "16-character Google App Password"}
                    className="font-mono text-xs"
                    required={!takanoHasImapPassword}
                  />
                  <p className="text-[10px] text-muted-foreground">Spaces are stripped automatically</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoRenderBackendUrl" className="text-xs font-mono">Render Backend Host</Label>
                  <Input 
                    id="takanoRenderBackendUrl"
                    value={takanoRenderBackendUrl}
                    onChange={(e) => setTakanoRenderBackendUrl(e.target.value)}
                    className="font-mono text-xs"
                  />
                  <p className="text-[10px] text-muted-foreground">Site backend for mobile EdgeTTS & IMAP</p>
                </div>
              </div>
            </div>

            {/* 3. OpenAI / Qwen LLM Tool Calling */}
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 space-y-4">
              <h4 className="font-bold text-sm text-foreground flex items-center gap-2">
                <Bot className="h-4 w-4 text-purple-500" /> LLM Tool Calling & Extraction Engine
              </h4>

              <div className="grid gap-4 md:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="takanoLlmBaseUrl" className="text-xs font-mono">LLM Base URL</Label>
                  <Input 
                    id="takanoLlmBaseUrl"
                    value={takanoLlmBaseUrl}
                    onChange={(e) => setTakanoLlmBaseUrl(e.target.value)}
                    className="font-mono text-xs"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoLlmApiKey" className="text-xs font-mono">LLM API Key</Label>
                  <Input 
                    id="takanoLlmApiKey"
                    type="password"
                    value={takanoLlmApiKey}
                    onChange={(e) => setTakanoLlmApiKey(e.target.value)}
                    placeholder={takanoHasLlmApiKey ? "Saved (leave blank to keep existing)" : "Enter API Key"}
                    className="font-mono text-xs"
                    required={!takanoHasLlmApiKey}
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="takanoLlmModel" className="text-xs font-mono">LLM Model</Label>
                  <Input 
                    id="takanoLlmModel"
                    value={takanoLlmModel}
                    onChange={(e) => setTakanoLlmModel(e.target.value)}
                    className="font-mono text-xs"
                    required
                  />
                </div>
              </div>
            </div>

            <Button type="submit" disabled={takanoSaving} className="bg-teal-600 hover:bg-teal-700 text-white">
              {takanoSaving ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : null}
              {takanoSaving ? 'Saving Bank & Credentials...' : 'Save Bank Details & Takano Credentials'}
            </Button>
          </form>

          {/* 4. Interactive Live Test & Simulation Panel */}
          <div className="p-4 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/40 dark:bg-indigo-950/20 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <h4 className="font-bold text-sm text-indigo-900 dark:text-indigo-200 flex items-center gap-2">
                  <Radio className="h-4 w-4 text-indigo-600" /> Scanner Diagnostics & Credit Alert Simulator
                </h4>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Trigger an immediate IMAP inbox scan or simulate an instant transfer credit alert to verify auto-dispensation.
                </p>
              </div>
              <Button 
                type="button" 
                variant="outline" 
                size="sm" 
                disabled={takanoScanningNow}
                onClick={handleTriggerScanNow}
                className="text-xs border-indigo-300 text-indigo-700 hover:bg-indigo-100 dark:hover:bg-indigo-950 gap-1.5"
              >
                {takanoScanningNow ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                Scan IMAP Inbox Now
              </Button>
            </div>

            {/* Test Simulation Form */}
            <form onSubmit={handleSimulateCredit} className="flex flex-col sm:flex-row gap-2 items-end pt-2 border-t border-indigo-200 dark:border-indigo-900">
              <div className="flex-1 space-y-1 w-full">
                <Label htmlFor="simAmount" className="text-xs font-semibold">Exact Amount Received (₦ with kobo)</Label>
                <Input 
                  id="simAmount"
                  placeholder="e.g. 1802.45"
                  value={takanoSimulateAmount}
                  onChange={(e) => setTakanoSimulateAmount(e.target.value)}
                  className="font-mono text-xs h-9 bg-background"
                  required
                />
              </div>

              <div className="flex-1 space-y-1 w-full">
                <Label htmlFor="simSender" className="text-xs font-semibold">Sender Name / Bank Description</Label>
                <Input 
                  id="simSender"
                  placeholder="e.g. John Doe / PalmPay"
                  value={takanoSimulateSender}
                  onChange={(e) => setTakanoSimulateSender(e.target.value)}
                  className="text-xs h-9 bg-background"
                />
              </div>

              <Button 
                type="submit" 
                disabled={takanoSimulating}
                className="h-9 text-xs bg-indigo-600 hover:bg-indigo-700 text-white shrink-0 w-full sm:w-auto gap-1.5"
              >
                {takanoSimulating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                Simulate Credit Alert
              </Button>
            </form>

            {/* AI Email Alert Authenticity & TAKANOPAYMENTTEST Tester */}
            <div className="pt-3 border-t border-indigo-200 dark:border-indigo-900 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div>
                  <h5 className="font-bold text-xs text-foreground flex items-center gap-1.5">
                    <ShieldCheck className="h-4 w-4 text-emerald-600" /> AI Credit Alert Authenticity Validator
                  </h5>
                  <p className="text-[11px] text-muted-foreground">
                    Strictly accepts <strong>incoming Credit Alerts only</strong>. Automatically rejects Debit Alerts, OTPs, bank statements, and random marketing emails unless <code className="bg-muted px-1 rounded font-mono font-bold text-indigo-600 dark:text-indigo-400">TAKANOPAYMENTTEST</code> is present.
                  </p>
                </div>
                {/* Quick Presets */}
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-[10px] h-6 px-2 text-indigo-600 border-indigo-300 dark:border-indigo-800"
                    onClick={() => {
                      setTestEmailSubject('PalmPay Transaction Alert [Credit: ₦5,002.30]');
                      setTestEmailSender('alerts@palmpay.com');
                      setTestEmailBody(`Dear Merchant,\nYour PalmPay account has been credited with NGN 5,002.30.\n\nTransaction Details:\nSession ID: 999999241024095432000000001234\nSender: CHIOMA OKONKWO\nBank: PalmPay\nNarration: Transfer from CHIOMA\nStatus: Successful`);
                    }}
                  >
                    Preset: Valid Credit Alert
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-[10px] h-6 px-2 text-rose-600 border-rose-300 dark:border-rose-800"
                    onClick={() => {
                      setTestEmailSubject('Debit Alert Notification [Debit: NGN 15,000.00]');
                      setTestEmailSender('alerts@gtbank.com');
                      setTestEmailBody(`Dear Customer,\nYour GTBank account 012****789 has been debited for NGN 15,000.00.\n\nSession ID: 999999241024095432000000005555\nBeneficiary: POS Purchase - Ikeja Mall\nType: Outward Debit Alert`);
                    }}
                  >
                    Preset: Debit Alert (Rejected)
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-[10px] h-6 px-2 text-amber-600 border-amber-300 dark:border-amber-800"
                    onClick={() => {
                      setTestEmailSubject('Your One-Time Password (OTP) for Login');
                      setTestEmailSender('security@accessbankplc.com');
                      setTestEmailBody(`Dear Customer,\nYour OTP is 849201. Use this code to authenticate your login. Do not share with anyone.`);
                    }}
                  >
                    Preset: Random Bank/OTP (Rejected)
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-[10px] h-6 px-2 text-emerald-600 border-emerald-300 dark:border-emerald-800"
                    onClick={() => {
                      setTestEmailSubject('TAKANOPAYMENTTEST Notification');
                      setTestEmailSender('dev@testing.local');
                      setTestEmailBody(`TAKANOPAYMENTTEST: Mock restock credit alert for ₦5,002.30 test payment.`);
                    }}
                  >
                    Preset: TAKANOPAYMENTTEST
                  </Button>
                </div>
              </div>

              <form onSubmit={handleTestEmailParser} className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="testEmailSubj" className="text-[11px] font-semibold">Email Subject</Label>
                    <Input
                      id="testEmailSubj"
                      placeholder="e.g. PalmPay Transaction Alert [Credit: ₦5,002.30]"
                      value={testEmailSubject}
                      onChange={(e) => setTestEmailSubject(e.target.value)}
                      className="text-xs h-8 bg-background"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="testEmailSender" className="text-[11px] font-semibold">From / Sender Address</Label>
                    <Input
                      id="testEmailSender"
                      placeholder="e.g. alerts@palmpay.com"
                      value={testEmailSender}
                      onChange={(e) => setTestEmailSender(e.target.value)}
                      className="text-xs h-8 bg-background"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="testEmailBody" className="text-[11px] font-semibold">Raw Alert Body</Label>
                  <textarea
                    id="testEmailBody"
                    placeholder="Paste the raw text of the incoming credit alert email here..."
                    value={testEmailBody}
                    onChange={(e) => setTestEmailBody(e.target.value)}
                    rows={3}
                    className="w-full text-xs font-mono p-2 border rounded-md bg-background focus:ring-1 focus:ring-indigo-500"
                    required
                  />
                </div>

                <Button
                  type="submit"
                  disabled={testEmailTesting || !testEmailBody.trim()}
                  className="h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white gap-1.5"
                >
                  {testEmailTesting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                  Validate Alert with AI Parser
                </Button>
              </form>

              {testEmailResult && (
                <div className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                  testEmailResult.isLegitimate 
                    ? 'bg-emerald-50/70 border-emerald-300 dark:bg-emerald-950/30 dark:border-emerald-800' 
                    : 'bg-rose-50/70 border-rose-300 dark:bg-rose-950/30 dark:border-rose-800'
                }`}>
                  <div className="flex items-center justify-between font-bold">
                    <span className="flex items-center gap-1.5">
                      {testEmailResult.isLegitimate ? (
                        <>
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                          <span className="text-emerald-800 dark:text-emerald-300">ALERT APPROVED & LEGITIMATE</span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="h-4 w-4 text-rose-600" />
                          <span className="text-rose-800 dark:text-rose-300">ALERT STRICTLY REJECTED</span>
                        </>
                      )}
                    </span>
                    <Badge variant={testEmailResult.isLegitimate ? 'default' : 'destructive'} className="text-[10px]">
                      {testEmailResult.isTest ? 'TEST KEYWORD DETECTED' : (testEmailResult.isLegitimate ? 'LIVE BANK VERIFIED' : 'UNVERIFIED / INCOMPLETE')}
                    </Badge>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 font-mono text-[11px]">
                    <div>
                      <span className="text-muted-foreground block text-[10px]">Extracted Amount</span>
                      <span className="font-bold">{testEmailResult.amount ? `₦${testEmailResult.amount.toFixed(2)}` : 'None'}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground block text-[10px]">Bank / FinTech</span>
                      <span>{testEmailResult.bankName || 'Not detected'}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground block text-[10px]">Session ID / Ref</span>
                      <span className="truncate block" title={testEmailResult.sessionId}>{testEmailResult.sessionId || 'None'}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground block text-[10px]">Sender / Payer</span>
                      <span className="truncate block" title={testEmailResult.senderName}>{testEmailResult.senderName || 'Unknown'}</span>
                    </div>
                  </div>

                  {testEmailResult.rejectionReason && (
                    <div className="pt-1 text-rose-700 dark:text-rose-300 font-medium text-[11px]">
                      Reason: {testEmailResult.rejectionReason}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 5. Real-Time Audit Logs Viewer */}
          <div className="space-y-2 pt-2 border-t">
            <div className="flex items-center justify-between">
              <h4 className="font-bold text-sm text-foreground flex items-center gap-1.5">
                <Terminal className="h-4 w-4 text-teal-600" />
                Takano Pay Real-Time Audit & Scanner Logs ({takanoAuditLogs.length})
              </h4>
              <Button 
                variant="ghost" 
                size="sm" 
                onClick={fetchTakanoLogs}
                disabled={takanoLoadingLogs}
                className="h-7 text-xs text-muted-foreground"
              >
                <RefreshCw className={`h-3 w-3 mr-1 ${takanoLoadingLogs ? 'animate-spin' : ''}`} /> Refresh Logs
              </Button>
            </div>

            <div className="max-h-64 overflow-y-auto space-y-2 border rounded-xl p-3 bg-slate-950 text-slate-100 font-mono text-xs shadow-inner">
              {takanoAuditLogs.length === 0 ? (
                <div className="text-center py-6 text-slate-500 text-xs italic">
                  No scan logs recorded yet. Active orders and IMAP scanner operations will stream here.
                </div>
              ) : (
                takanoAuditLogs.map((log) => (
                  <div key={log.id} className="border-b border-slate-800 pb-2 last:border-0 last:pb-0 space-y-0.5">
                    <div className="flex items-center justify-between text-[10px] text-slate-400">
                      <span className="flex items-center gap-1.5">
                        <span className={`h-2 w-2 rounded-full ${
                          log.status === 'SUCCESS' ? 'bg-emerald-400' :
                          log.status === 'ERROR' ? 'bg-rose-400' :
                          log.status === 'REJECTED' ? 'bg-amber-400' : 'bg-sky-400'
                        }`} />
                        <strong>[{log.source}]</strong> {new Date(log.timestamp).toLocaleTimeString()}
                      </span>
                      {log.extractedAmount ? (
                        <span className="text-emerald-300 font-bold">₦{log.extractedAmount.toFixed(2)}</span>
                      ) : null}
                    </div>
                    <p className="text-slate-200 text-xs break-words">{log.message}</p>
                    {log.extractedSender && (
                      <p className="text-[10px] text-slate-400">Sender: {log.extractedSender}</p>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </TabsContent>


    {/* ========================================================================= */}
    {/* TAB 4: CAMPUSES & CATALOG                                                 */}
    {/* ========================================================================= */}
    <TabsContent value="universities" className="space-y-6 pt-1">
      {/* University Management */}
      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <School className="h-5 w-5 text-blue-500" />
              Create University & Departments
            </CardTitle>
            <CardDescription>
              Add new universities and configure their departments.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleCreateUniversity} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="uniName">Full University Name</Label>
                <Input 
                  id="uniName"
                  placeholder="e.g. Federal University of Technology, Owerri" 
                  value={uniName}
                  onChange={(e) => setUniName(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="uniShort">Abbreviation / ID (Uppercase, e.g. FUTO)</Label>
                <Input 
                  id="uniShort"
                  placeholder="e.g. FUTO, UNILAG" 
                  value={uniShortName}
                  onChange={(e) => setUniShortName(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="uniDeps">Initial Departments (Comma-separated list)</Label>
                <textarea 
                  id="uniDeps"
                  placeholder="e.g. Computer Science, Mechanical Engineering, Electrical"
                  value={uniDeps}
                  onChange={(e) => setUniDeps(e.target.value)}
                  className="w-full min-h-[80px] p-2 border rounded-md text-sm bg-background"
                  required
                />
              </div>
              <Button type="submit" disabled={uniLoading} className="w-full">
                {uniLoading ? 'Creating...' : 'Create University'}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BookOpen className="h-5 w-5 text-orange-500" />
              Global Disciplines & Active Universities
            </CardTitle>
            <CardDescription>
              Deploy universal disciplines shared nationwide, or monitor deployed schools.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <form onSubmit={handleCreateDiscipline} className="space-y-2">
              <Label htmlFor="discName">Deploy Universal Discipline</Label>
              <div className="flex gap-2">
                <Input 
                  id="discName"
                  placeholder="e.g. Engineering, Sciences, Agriculture" 
                  value={disciplineName}
                  onChange={(e) => setDisciplineName(e.target.value)}
                  required
                />
                <Button type="submit" disabled={disciplineLoading}>
                  <Plus className="h-4 w-4 mr-1" /> Deploy
                </Button>
              </div>
            </form>

            <div className="space-y-2">
              <h4 className="font-semibold text-sm">Universities ({universities.length})</h4>
              <div className="max-h-48 overflow-y-auto space-y-2">
                {universities.map(u => (
                  <div key={u.id} className="p-3 border rounded-lg bg-muted/30">
                    <div className="flex justify-between items-center">
                      <span className="font-bold text-sm">{u.shortName}</span>
                      <span className="text-xs text-muted-foreground italic">{u.name}</span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">
                      Departments: {u.departments?.join(', ')}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </TabsContent>

    {/* ========================================================================= */}
    {/* TAB 1: REVENUE & AUDITS                                                   */}
    {/* ========================================================================= */}
    <TabsContent value="revenue" className="space-y-6 pt-1">
      {/* Monthly Revenue Reporting */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <TrendingUp className="h-5 w-5 text-amber-500" />
            Monthly Revenue Calculator
          </CardTitle>
          <CardDescription>
            Audit and calculate pin-sale dividends of any university. Factoring in precise historical price records in effect during that time.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 items-end">
            <div className="space-y-2">
              <Label className="text-xs font-semibold">Select University</Label>
              <Select value={revUni} onValueChange={setRevUni}>
                <SelectTrigger className="h-10 text-xs">
                  <SelectValue placeholder="Select Campus" />
                </SelectTrigger>
                <SelectContent>
                  {universities.map(u => (
                    <SelectItem key={u.id} value={u.id}>{u.shortName} - {u.name.slice(0, 24)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label className="text-xs font-semibold">Audit Year</Label>
              <Select value={revYear} onValueChange={setRevYear}>
                <SelectTrigger className="h-10 text-xs font-mono">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="2026">2026</SelectItem>
                  <SelectItem value="2025">2025</SelectItem>
                  <SelectItem value="2024">2024</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label className="text-xs font-semibold">Audit Month</Label>
              <Select value={revMonth} onValueChange={setRevMonth}>
                <SelectTrigger className="h-10 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">January</SelectItem>
                  <SelectItem value="2">February</SelectItem>
                  <SelectItem value="3">March</SelectItem>
                  <SelectItem value="4">April</SelectItem>
                  <SelectItem value="5">May</SelectItem>
                  <SelectItem value="6">June</SelectItem>
                  <SelectItem value="7">July</SelectItem>
                  <SelectItem value="8">August</SelectItem>
                  <SelectItem value="9">September</SelectItem>
                  <SelectItem value="10">October</SelectItem>
                  <SelectItem value="11">November</SelectItem>
                  <SelectItem value="12">December</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <Button onClick={handleCalculateRevenue} disabled={revLoading} className="h-10 w-full bg-amber-600 hover:bg-amber-700 text-white font-semibold text-xs gap-1.5 shadow-xs">
              {revLoading ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <TrendingUp className="h-4 w-4" />}
              {revLoading ? 'Calculating...' : 'Generate Revenue Audit'}
            </Button>
          </div>

          {calculatedRevenue && (
            <div className="p-5 sm:p-6 border rounded-2xl bg-amber-500/5 border-amber-500/25 space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between border-b border-border/80 pb-4 gap-4">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                      Monthly Revenue Audit: <span className="text-amber-600 dark:text-amber-400">{revUni.toUpperCase()}</span>
                    </h3>
                    <Badge variant="outline" className="text-[10px] font-mono border-amber-500/40 text-amber-700 dark:text-amber-300">
                      Period: {revMonth}/{revYear}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Historical prices and ledger rates applied to all activated and restocked PINs for this cycle.
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button 
                      size="sm" 
                      onClick={downloadRevenuePDF} 
                      className="bg-amber-600 hover:bg-amber-700 text-white flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 h-8 rounded-lg cursor-pointer shadow-2xs"
                    >
                      <FileDown className="h-3.5 w-3.5" /> Download PDF Report
                    </Button>
                    <Button 
                      size="sm" 
                      onClick={downloadRevenueExcel} 
                      className="bg-emerald-600 hover:bg-emerald-700 text-white flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 h-8 rounded-lg cursor-pointer shadow-2xs"
                    >
                      <FileDown className="h-3.5 w-3.5" /> Download Spreadsheet
                    </Button>
                  </div>
                </div>

                <div className="sm:text-right bg-card border border-amber-500/30 p-3.5 rounded-xl shadow-2xs shrink-0">
                  <span className="text-[10px] uppercase font-bold tracking-wider text-muted-foreground block">
                    Grand Total Income
                  </span>
                  <span className="text-2xl sm:text-3xl font-black text-amber-600 dark:text-amber-400 tabular-nums">
                    ₦{calculatedRevenue.grandTotal.toLocaleString()}
                  </span>
                </div>
              </div>

              {/* 5 Responsive Stat Columns */}
              <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                {/* 1. Takano Pay Bank Transfer Restock Card */}
                <div className="space-y-2 p-4 bg-teal-50/50 dark:bg-teal-950/20 border border-teal-200 dark:border-teal-900 rounded-xl shadow-2xs">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-teal-900 dark:text-teal-200 flex items-center gap-1">
                      <Building2 className="h-3.5 w-3.5 text-teal-600" /> Takano Pay (Bank)
                    </span>
                    <Badge variant="outline" className="text-[9px] font-mono bg-teal-100 text-teal-800 border-teal-300 dark:bg-teal-900/60 dark:text-teal-300">
                      Live FinTech
                    </Badge>
                  </div>
                  <span className="font-bold text-xl text-teal-700 dark:text-teal-300 block tabular-nums">
                    ₦{(calculatedRevenue.takanoTotalRevenue || 0).toLocaleString()}
                  </span>
                  <div className="flex flex-wrap gap-1 pt-1.5 border-t border-teal-200/60 dark:border-teal-900/60 text-[10px] text-teal-800 dark:text-teal-300">
                    <span className="bg-teal-100/70 dark:bg-teal-900/40 px-1.5 py-0.5 rounded">Std: {calculatedRevenue.takanoStandardCount || 0}</span>
                    <span className="bg-teal-100/70 dark:bg-teal-900/40 px-1.5 py-0.5 rounded">PLUS: {calculatedRevenue.takanoPlusCount || 0}</span>
                    <span className="bg-teal-100/70 dark:bg-teal-900/40 px-1.5 py-0.5 rounded">Orders: {calculatedRevenue.takanoOrdersCount || 0}</span>
                  </div>
                </div>

                {/* 2. Standard Pin Income */}
                <div className="space-y-2 p-4 bg-card border rounded-xl shadow-2xs">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">Standard Pin Income</span>
                    <Badge variant="outline" className="text-[9px] font-mono">Standard</Badge>
                  </div>
                  <span className="font-bold text-xl text-primary block tabular-nums">
                    ₦{calculatedRevenue.standardTotalRevenue.toLocaleString()}
                  </span>
                  <div className="flex flex-wrap gap-1 pt-1.5 border-t border-border/60 text-[10px] text-muted-foreground">
                    <span className="bg-muted px-1.5 py-0.5 rounded">Takano: {calculatedRevenue.takanoStandardCount || 0}</span>
                    <span className="bg-muted px-1.5 py-0.5 rounded">Paystack: {calculatedRevenue.bulkRestockStandardCount}</span>
                    <span className="bg-muted px-1.5 py-0.5 rounded">Transferred: {calculatedRevenue.standardTransferred}</span>
                    <span className="bg-muted px-1.5 py-0.5 rounded">Used: {calculatedRevenue.standardUsedDirect}</span>
                  </div>
                </div>

                {/* 3. PLUS Pin Income */}
                <div className="space-y-2 p-4 bg-card border rounded-xl shadow-2xs">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">PLUS Pin Income</span>
                    <Badge variant="default" className="text-[9px] font-mono bg-primary">PLUS</Badge>
                  </div>
                  <span className="font-bold text-xl text-primary block tabular-nums">
                    ₦{calculatedRevenue.plusTotalRevenue.toLocaleString()}
                  </span>
                  <div className="flex flex-wrap gap-1 pt-1.5 border-t border-border/60 text-[10px] text-muted-foreground">
                    <span className="bg-muted px-1.5 py-0.5 rounded">Takano: {calculatedRevenue.takanoPlusCount || 0}</span>
                    <span className="bg-muted px-1.5 py-0.5 rounded">Paystack: {calculatedRevenue.bulkRestockPlusCount}</span>
                    <span className="bg-muted px-1.5 py-0.5 rounded">Transferred: {calculatedRevenue.plusTransferred}</span>
                    <span className="bg-muted px-1.5 py-0.5 rounded">Used: {calculatedRevenue.plusUsedDirect}</span>
                  </div>
                </div>

                {/* 4. Lending Debt Cleared */}
                <div className="space-y-2 p-4 bg-card border rounded-xl shadow-2xs">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">Lending Debt Cleared</span>
                    <Badge variant="outline" className="text-[9px] font-mono border-amber-500/40 text-amber-700 dark:text-amber-300">Debt</Badge>
                  </div>
                  <span className="font-bold text-xl text-amber-600 dark:text-amber-400 block tabular-nums">
                    ₦{(calculatedRevenue.lendingTotalRevenue || 0).toLocaleString()}
                  </span>
                  <div className="flex flex-wrap gap-1 pt-1.5 border-t border-border/60 text-[10px] text-muted-foreground">
                    <span className="bg-muted px-1.5 py-0.5 rounded">Std Pins: {calculatedRevenue.lendingStandardCount || 0}</span>
                    <span className="bg-muted px-1.5 py-0.5 rounded">PLUS Pins: {calculatedRevenue.lendingPlusCount || 0}</span>
                  </div>
                </div>

                {/* 5. CoLodge Commission */}
                <div className="space-y-2 p-4 bg-card border rounded-xl shadow-2xs">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">CoLodge Commission</span>
                    <Badge variant="outline" className="text-[9px] font-mono border-emerald-500/40 text-emerald-700 dark:text-emerald-300">10%</Badge>
                  </div>
                  <span className="font-bold text-xl text-emerald-600 dark:text-emerald-400 block tabular-nums">
                    ₦{(calculatedRevenue.colodgeCommissionRevenue || 0).toLocaleString()}
                  </span>
                  <div className="pt-1.5 border-t border-border/60 text-[10px] text-muted-foreground">
                    10% share of processed agent withdrawals
                  </div>
                </div>
              </div>

              {/* Audit Log Box */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Eye className="h-3.5 w-3.5 text-amber-500" /> Detailed Calculation Audit Ledger
                </h4>
                <div className="max-h-48 overflow-y-auto bg-card p-3 sm:p-4 border rounded-xl font-mono text-xs space-y-1.5 shadow-inner">
                  {calculatedRevenue.details.map((d, i) => (
                    <div key={i} className="py-1 px-1.5 border-b border-border/40 last:border-0 rounded hover:bg-muted/40 transition-colors">
                      {d}
                    </div>
                  ))}
                </div>
              </div>

              {/* Interactive Audited PIN Records Explorer */}
              <div className="space-y-3 pt-3 border-t">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-bold flex items-center gap-1.5 text-foreground">
                      <Key className="h-4 w-4 text-amber-500" /> Audited Activation PIN Records Explorer ({calculatedRevenue.pins?.length || 0})
                    </h4>
                    <p className="text-xs text-muted-foreground">
                      Search, inspect, and verify PIN codes generated via Takano Pay bank transfers and other channels.
                    </p>
                  </div>

                  {/* Filter Pills */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant={pinFilterCategory === 'all' ? 'default' : 'outline'}
                      onClick={() => setPinFilterCategory('all')}
                      className="text-xs h-7 px-2.5"
                    >
                      All ({calculatedRevenue.pins?.length || 0})
                    </Button>
                    <Button
                      size="sm"
                      variant={pinFilterCategory === 'takano' ? 'default' : 'outline'}
                      onClick={() => setPinFilterCategory('takano')}
                      className={`text-xs h-7 px-2.5 ${pinFilterCategory === 'takano' ? 'bg-teal-600 hover:bg-teal-700 text-white' : 'text-teal-700 dark:text-teal-300 border-teal-300'}`}
                    >
                      <Building2 className="h-3 w-3 mr-1" />
                      Takano Pay ({(calculatedRevenue.takanoStandardCount || 0) + (calculatedRevenue.takanoPlusCount || 0)})
                    </Button>
                    <Button
                      size="sm"
                      variant={pinFilterCategory === 'paystack' ? 'default' : 'outline'}
                      onClick={() => setPinFilterCategory('paystack')}
                      className="text-xs h-7 px-2.5"
                    >
                      Paystack ({(calculatedRevenue.paystackStandardCount || 0) + (calculatedRevenue.paystackPlusCount || 0)})
                    </Button>
                    <Button
                      size="sm"
                      variant={pinFilterCategory === 'transferred' ? 'default' : 'outline'}
                      onClick={() => setPinFilterCategory('transferred')}
                      className="text-xs h-7 px-2.5"
                    >
                      Transferred ({calculatedRevenue.standardTransferred + calculatedRevenue.plusTransferred})
                    </Button>
                    <Button
                      size="sm"
                      variant={pinFilterCategory === 'used' ? 'default' : 'outline'}
                      onClick={() => setPinFilterCategory('used')}
                      className="text-xs h-7 px-2.5"
                    >
                      Used Directly ({calculatedRevenue.standardUsedDirect + calculatedRevenue.plusUsedDirect})
                    </Button>
                  </div>
                </div>

                {/* Search Bar */}
                <div className="flex items-center gap-2">
                  <Input 
                    placeholder="Search by PIN Code, Student ID, Vendor, or Order Reference (e.g. TKNO_)..."
                    value={pinFilterSearch}
                    onChange={(e) => setPinFilterSearch(e.target.value)}
                    className="h-8 text-xs font-mono max-w-md"
                  />
                  {pinFilterSearch && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setPinFilterSearch('')}
                      className="text-xs h-8 px-2"
                    >
                      Clear
                    </Button>
                  )}
                </div>

                {/* Table of Filtered PINs */}
                {(() => {
                  const filtered = (calculatedRevenue.pins || []).filter(p => {
                    // Category filter
                    if (pinFilterCategory === 'takano') {
                      if (p.status !== 'takano_restock' && p.provider !== 'takano_pay') return false;
                    } else if (pinFilterCategory === 'paystack') {
                      if (p.status !== 'paystack_restock' && p.status !== 'on_demand') return false;
                    } else if (pinFilterCategory === 'transferred') {
                      if (p.status !== 'transferred') return false;
                    } else if (pinFilterCategory === 'used') {
                      if (p.status !== 'used_direct') return false;
                    }

                    // Search query
                    if (pinFilterSearch.trim()) {
                      const q = pinFilterSearch.trim().toLowerCase();
                      const matchCode = p.code.toLowerCase().includes(q);
                      const matchAssoc = (p.associatedId || '').toLowerCase().includes(q);
                      const matchOrder = (p.orderId || '').toLowerCase().includes(q);
                      if (!matchCode && !matchAssoc && !matchOrder) return false;
                    }

                    return true;
                  });

                  if (filtered.length === 0) {
                    return (
                      <div className="text-center py-6 border rounded-xl bg-card text-xs text-muted-foreground italic">
                        No activation PIN records matching the selected filter/search.
                      </div>
                    );
                  }

                  return (
                    <div className="border rounded-xl bg-card overflow-hidden shadow-2xs">
                      <div className="max-h-72 overflow-y-auto">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead className="bg-muted/70 text-muted-foreground sticky top-0 border-b z-10">
                            <tr>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase">#</th>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase">PIN Code</th>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase">Type</th>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase">Channel / Gateway</th>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase">Order Reference</th>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase">Associated Vendor / User</th>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase">Date</th>
                              <th className="py-2 px-3 font-semibold text-[10px] uppercase text-right">Amount</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border/60 font-mono text-[11px]">
                            {filtered.slice(0, 100).map((p, idx) => (
                              <tr key={p.code + idx} className="hover:bg-muted/40 transition-colors">
                                <td className="py-2 px-3 text-muted-foreground text-[10px]">{idx + 1}</td>
                                <td className="py-2 px-3 font-bold text-foreground">
                                  <div className="flex items-center gap-1.5">
                                    <span>{p.code}</span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        navigator.clipboard.writeText(p.code);
                                        toast.success(`PIN ${p.code} copied!`);
                                      }}
                                      className="text-muted-foreground hover:text-foreground cursor-pointer"
                                      title="Copy PIN"
                                    >
                                      <Copy className="h-3 w-3" />
                                    </button>
                                  </div>
                                </td>
                                <td className="py-2 px-3 font-sans">
                                  {p.type === 'plus' ? (
                                    <Badge className="bg-purple-600 text-[10px] py-0 px-1.5">PLUS</Badge>
                                  ) : (
                                    <Badge variant="outline" className="text-[10px] py-0 px-1.5">STD</Badge>
                                  )}
                                </td>
                                <td className="py-2 px-3 font-sans">
                                  {p.status === 'takano_restock' || p.provider === 'takano_pay' ? (
                                    <Badge variant="outline" className="bg-teal-50 text-teal-700 border-teal-300 dark:bg-teal-950/60 dark:text-teal-300 text-[10px] py-0 px-1.5 font-bold flex items-center gap-1 w-fit">
                                      <Building2 className="h-3 w-3 text-teal-600" /> Takano Pay
                                    </Badge>
                                  ) : p.status === 'paystack_restock' ? (
                                    <Badge variant="outline" className="bg-blue-50 text-blue-700 border-blue-300 dark:bg-blue-950/60 dark:text-blue-300 text-[10px] py-0 px-1.5 font-medium w-fit">
                                      Paystack
                                    </Badge>
                                  ) : (
                                    <Badge variant="secondary" className="text-[10px] py-0 px-1.5 font-normal w-fit">
                                      {p.status === 'transferred' ? 'Transferred' : p.status === 'lending_settled' ? 'Lending Settled' : 'Direct Used'}
                                    </Badge>
                                  )}
                                </td>
                                <td className="py-2 px-3 text-[10px] text-muted-foreground truncate max-w-[120px]" title={p.orderId || 'N/A'}>
                                  {p.orderId || '—'}
                                </td>
                                <td className="py-2 px-3 font-sans text-muted-foreground truncate max-w-[200px]" title={p.associatedId}>
                                  {p.associatedId}
                                </td>
                                <td className="py-2 px-3 text-[10px] text-muted-foreground font-sans">
                                  {new Date(p.timestamp).toLocaleDateString()}
                                </td>
                                <td className="py-2 px-3 font-bold text-foreground text-right tabular-nums">
                                  {p.amount !== undefined ? `₦${p.amount.toLocaleString()}` : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {filtered.length > 100 && (
                        <div className="p-2 text-center text-[10px] text-muted-foreground bg-muted/30 border-t">
                          Showing first 100 of {filtered.length} records. Download Excel spreadsheet or PDF for full archival export.
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </TabsContent>
  </div>
</Tabs>

      {/* Question Sheets Consolidation Confirmation Dialog */}
      <Dialog open={showMergeConfirmDialog} onOpenChange={setShowMergeConfirmDialog}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-emerald-600">
              <BookOpen className="h-5 w-5" />
              Consolidate Questions into Question Sheets
            </DialogTitle>
            <DialogDescription className="text-left pt-2 space-y-3 text-sm">
              <p>
                This will read all questions from the <code className="text-pink-600 font-mono bg-pink-50 dark:bg-pink-950/40 px-1 py-0.5 rounded">questions</code> collection, bundle them directly into an array on their matching <code className="text-pink-600 font-mono bg-pink-50 dark:bg-pink-950/40 px-1 py-0.5 rounded">questionSheets</code> documents, and commit the changes in Firestore.
              </p>
              <div className="bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg p-3 text-xs text-emerald-900 dark:text-emerald-300 space-y-1">
                <div className="font-semibold flex items-center gap-1.5 text-emerald-800 dark:text-emerald-200">
                  <CheckCircle2 className="h-4 w-4" /> Why run this?
                </div>
                <p>
                  Instead of reading 3,500+ individual question documents when a student app syncs course materials, it will read only 1 document per sheet. This permanently cuts your Firebase read quota by <strong>over 95%</strong>.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex flex-col-reverse sm:flex-row gap-2 pt-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowMergeConfirmDialog(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleExecuteMerge}
              disabled={mergingQuestions}
              className="bg-emerald-600 hover:bg-emerald-700 text-white flex items-center gap-2"
            >
              <Database className="h-4 w-4" />
              Confirm & Start Consolidation
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
