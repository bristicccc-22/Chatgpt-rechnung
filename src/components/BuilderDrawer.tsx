import { useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Hammer,
  History,
  MessageSquare,
  Paperclip,
  Plus,
  RotateCcw,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ApiKeySourceDto,
  ChatAttachmentDto,
  CollectionDto,
  InteractionMode,
  MasterProposedActionDto,
  ModuleDto,
  ModuleSnapshotDto,
  ProviderAvailabilityDto,
  SiteBundleDto,
} from '../lib/api.ts';
import type { ModuleStateTree } from '../db/schema.ts';
import { AI_MODEL_CATALOG } from '../lib/defaults.ts';
import {
  buildMasterBundleJson,
  buildModuleBundleJson,
  downloadModuleSubmoduleZip,
} from '../lib/submoduleExport.ts';
import { MathDeleteConfirmModal } from './MathDeleteConfirmModal.tsx';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  mode?: InteractionMode;
  attachmentNames?: string[];
  actions?: MasterProposedActionDto[];
  executed?: boolean;
  isError?: boolean;
}

interface BuilderDrawerProps {
  bundle: SiteBundleDto;
  siteName: string;
  modules: ModuleDto[];
  activeModule: ModuleDto | null;
  collections: CollectionDto[];
  providers: ProviderAvailabilityDto;
  initialTab: 'master' | 'module';
  autonomyMode: 'autonomous' | 'approval_required';
  onChangeAutonomyMode: (mode: 'autonomous' | 'approval_required') => void;
  onOpenApiKeysSettings?: () => void;
  onClose: () => void;
  onDownloadMasterSnapshot: () => Promise<void>;
  onCopyMasterPrompt: () => Promise<void>;
  onUploadBundleFile: (
    file: File,
    targetModuleId: number | null,
    scope: 'master' | 'module'
  ) => Promise<void>;
  onImportJsonText: (
    rawText: string,
    targetModuleId: number | null,
    scope: 'master' | 'module'
  ) => Promise<void>;
  onChatMasterAi: (
    message: string,
    mode: 'autonomous' | 'approval_required',
    interactionMode: InteractionMode,
    attachments: ChatAttachmentDto[]
  ) => Promise<{
    assistantReply: string;
    proposedActions: MasterProposedActionDto[];
    executed: boolean;
  }>;
  onExecuteMasterAction: (action: MasterProposedActionDto) => Promise<void>;
  onUpdateModule: (
    moduleId: number,
    patch: Partial<ModuleDto>
  ) => Promise<void>;
  onDeleteModule: (moduleId: number) => Promise<void>;
  onRunModuleAiEdit: (
    moduleId: number,
    instruction: string,
    interactionMode: InteractionMode,
    attachments: ChatAttachmentDto[]
  ) => Promise<{
    assistantReply: string;
    plannedOnly: boolean;
    metaPromptUsed: string;
  }>;
  onFetchHandoffPreview: (
    moduleId: number,
    instruction?: string
  ) => Promise<{ metaPrompt: string; windowSize: number }>;
  onListModuleSnapshots: (moduleId: number) => Promise<ModuleSnapshotDto[]>;
  onRestoreModuleSnapshot: (
    moduleId: number,
    snapshotId: number
  ) => Promise<ModuleSnapshotDto[]>;
  onDeleteModuleSnapshot: (
    moduleId: number,
    snapshotId: number
  ) => Promise<ModuleSnapshotDto[]>;
}

const READABLE_TEXT_EXT = /\.(txt|md|json|ts|tsx|js|jsx|css|html|sql|yml|yaml|csv|xml|sh)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const MAX_ZIP_TOTAL_DECOMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_ZIP_FILE_DECOMPRESSED_BYTES = 1 * 1024 * 1024; // 1 MB

function isBlockedSecretFilename(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const base = normalized.split('/').pop()?.toLowerCase() ?? '';
  if (!base) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(base)) return true;
  if (/^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\..+)?$/i.test(base)) return true;
  if (
    base === '.npmrc' ||
    base === '.pypirc' ||
    base === '.netrc' ||
    base === 'credentials.json' ||
    /^service[-_]?account.*\.json$/i.test(base)
  ) {
    return true;
  }
  return false;
}

async function readFileAsChatAttachment(
  file: File
): Promise<ChatAttachmentDto> {
  const lower = file.name.toLowerCase();

  if (isBlockedSecretFilename(file.name)) {
    throw new Error(
      `Sicherheits-Sperre: "${file.name}" darf als potenzielle Secret-/Schlüsseldatei nicht an KI-APIs gesendet werden.`
    );
  }

  if (IMAGE_EXT.test(lower) || file.type.startsWith('image/')) {
    if (file.size > 4 * 1024 * 1024) {
      throw new Error(`Bild "${file.name}" ist größer als 4 MB.`);
    }
    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    const mimeType = allowed.includes(file.type)
      ? file.type
      : lower.endsWith('.png')
        ? 'image/png'
        : lower.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg';

    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result ?? '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('Bild konnte nicht gelesen werden.'));
      reader.readAsDataURL(file);
    });

    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: file.name,
      kind: 'image',
      mimeType,
      content: base64,
    };
  }

  if (lower.endsWith('.zip')) {
    const zip = await JSZip.loadAsync(file);
    const entries = Object.values(zip.files).filter(
      (f) => !f.dir && !isBlockedSecretFilename(f.name)
    );
    const fileTree = entries
      .slice(0, 60)
      .map((f) => f.name)
      .join('\n');
    let content = `ZIP-Dateistruktur (${entries.length} Dateien):\n${fileTree}\n\n`;
    let totalDecompressedBytes = 0;

    for (const entry of entries) {
      if (content.length >= 28000) break;
      if (!READABLE_TEXT_EXT.test(entry.name)) continue;

      const bytes = await entry.async('uint8array');
      if (bytes.byteLength > MAX_ZIP_FILE_DECOMPRESSED_BYTES) {
        throw new Error(
          `ZIP-Eintrag "${entry.name}" überschreitet das Limit von 1 MB (Schutz vor ZIP-Bomben).`
        );
      }
      totalDecompressedBytes += bytes.byteLength;
      if (totalDecompressedBytes > MAX_ZIP_TOTAL_DECOMPRESSED_BYTES) {
        throw new Error(
          'ZIP-Archiv überschreitet das maximale Dekompressions-Limit von 10 MB.'
        );
      }
      const text = new TextDecoder('utf-8').decode(bytes);
      content += `\n--- ${entry.name} ---\n${text.slice(0, 6000)}\n`;
    }
    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: file.name,
      kind: 'text',
      mimeType: 'application/zip',
      content: content.slice(0, 32000),
    };
  }

  if (file.size > MAX_ZIP_FILE_DECOMPRESSED_BYTES) {
    throw new Error(`Textdatei "${file.name}" ist größer als 1 MB.`);
  }
  const text = await file.text();
  return {
    id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: file.name,
    kind: 'text',
    mimeType: file.type || 'text/plain',
    content: text.slice(0, 32000),
  };
}

export function BuilderDrawer({
  bundle,
  siteName,
  modules,
  activeModule,
  collections,
  providers,
  initialTab,
  autonomyMode,
  onChangeAutonomyMode,
  onOpenApiKeysSettings,
  onClose,
  onDownloadMasterSnapshot,
  onCopyMasterPrompt,
  onUploadBundleFile,
  onImportJsonText,
  onChatMasterAi,
  onExecuteMasterAction,
  onUpdateModule,
  onDeleteModule,
  onRunModuleAiEdit,
  onFetchHandoffPreview,
  onListModuleSnapshots,
  onRestoreModuleSnapshot,
  onDeleteModuleSnapshot,
}: BuilderDrawerProps) {
  const [panelTab, setPanelTab] = useState<'master' | 'module'>(initialTab);
  const [masterCopied, setMasterCopied] = useState(false);
  const [masterJsonCopied, setMasterJsonCopied] = useState(false);
  const [masterPasteOpen, setMasterPasteOpen] = useState(false);
  const [masterJsonText, setMasterJsonText] = useState('');
  const [masterJsonBusy, setMasterJsonBusy] = useState(false);
  const [masterJsonError, setMasterJsonError] = useState<string | null>(null);

  // Collapsible module editor sections (collapsed by default)
  const [historyOpen, setHistoryOpen] = useState(false);
  const [snapshots, setSnapshots] = useState<ModuleSnapshotDto[]>([]);
  const [snapshotsLoadedForId, setSnapshotsLoadedForId] = useState<number | null>(
    null
  );
  const [snapshotsLoading, setSnapshotsLoading] = useState(false);
  const [snapshotBusyId, setSnapshotBusyId] = useState<number | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [snapshotFeedback, setSnapshotFeedback] = useState<string | null>(null);
  const [pendingDeleteSnapshot, setPendingDeleteSnapshot] =
    useState<ModuleSnapshotDto | null>(null);
  const [structureOpen, setStructureOpen] = useState(false);
  const [externalAppletOpen, setExternalAppletOpen] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [moduleJsonCopied, setModuleJsonCopied] = useState(false);
  const [moduleJsonText, setModuleJsonText] = useState('');
  const [moduleJsonBusy, setModuleJsonBusy] = useState(false);
  const [moduleJsonError, setModuleJsonError] = useState<string | null>(null);

  // Master-KI Chat state
  const [masterInteractionMode, setMasterInteractionMode] =
    useState<InteractionMode>('build');
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Ich bin deine Master-KI mit Frozen-Core- und Sliding-Window-Gedächtnis. Du kannst oben jederzeit das Gesamt-Paket als ZIP/Prompt für Google AI Studio exportieren oder per Chat direkt steuern.',
    },
  ]);
  const [masterInput, setMasterInput] = useState('');
  const [masterAttachments, setMasterAttachments] = useState<
    ChatAttachmentDto[]
  >([]);
  const [masterBusy, setMasterBusy] = useState(false);
  const [executingActionId, setExecutingActionId] = useState<string | null>(
    null
  );
  const [doneActionIds, setDoneActionIds] = useState<Record<string, boolean>>(
    {}
  );
  const [editedActionPrompts, setEditedActionPrompts] = useState<
    Record<string, string>
  >({});

  // Sub-KI / Modul-KI Chat state
  const [moduleInteractionMode, setModuleInteractionMode] =
    useState<InteractionMode>('build');
  const [moduleMessagesById, setModuleMessagesById] = useState<
    Record<number, ChatMessage[]>
  >({});
  const [moduleInput, setModuleInput] = useState('');
  const [moduleAttachments, setModuleAttachments] = useState<
    ChatAttachmentDto[]
  >([]);
  const [moduleBusy, setModuleBusy] = useState(false);

  const [stateDraft, setStateDraft] = useState<ModuleStateTree | null>(
    activeModule?.stateJson ?? null
  );
  const [moduleNameDraft, setModuleNameDraft] = useState(
    activeModule?.name ?? ''
  );
  const [metaPromptPreview, setMetaPromptPreview] = useState('');
  const [metaPromptLoading, setMetaPromptLoading] = useState(false);
  const [metaPromptError, setMetaPromptError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [internalBriefingDraft, setInternalBriefingDraft] = useState(
    activeModule?.stateJson?.latestMetaPrompt ?? ''
  );
  const [internalBriefingCopied, setInternalBriefingCopied] = useState(false);
  const [internalBriefingSaving, setInternalBriefingSaving] = useState(false);
  const [internalBriefingFeedback, setInternalBriefingFeedback] = useState<
    string | null
  >(null);
  const [internalBriefingError, setInternalBriefingError] = useState<
    string | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const masterChatEndRef = useRef<HTMLDivElement | null>(null);
  const moduleChatEndRef = useRef<HTMLDivElement | null>(null);

  const canEditInternalBriefing = Boolean(bundle.access?.isSuperAdmin);

  const getKeyStatus = (
    providerKey: 'gemini' | 'openai' | 'anthropic' | 'openrouter'
  ): {
    active: boolean;
    source: ApiKeySourceDto;
    label: string;
    badgeClass: string;
    dotClass: string;
  } => {
    const source: ApiKeySourceDto =
      providers.sources?.[providerKey] ??
      (providers[providerKey] ? 'env' : 'none');
    if (source === 'db') {
      return {
        active: true,
        source: 'db',
        label: 'Backend-DB aktiv',
        badgeClass: 'bg-emerald-50 text-emerald-800 border border-emerald-200',
        dotClass: 'bg-emerald-600',
      };
    }
    if (source === 'env') {
      return {
        active: true,
        source: 'env',
        label: 'Env-Var aktiv',
        badgeClass: 'bg-sky-50 text-sky-800 border border-sky-200',
        dotClass: 'bg-sky-600',
      };
    }
    return {
      active: false,
      source: 'none',
      label: 'Kein gültiger Key hinterlegt',
      badgeClass: 'bg-red-50 text-red-700 border border-red-200',
      dotClass: 'bg-red-600',
    };
  };

  const isApiKeyRelatedError = (msg: string) =>
    /api[- ]?key|401|403|ungültig|berechtigung|hinterlegt|nicht konfiguriert/i.test(
      msg
    );

  useEffect(() => {
    setPanelTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (
      autonomyMode === 'autonomous' &&
      panelTab === 'module' &&
      !activeModule
    ) {
      setPanelTab('master');
    }
  }, [autonomyMode, panelTab, activeModule]);

  useEffect(() => {
    setStateDraft(activeModule?.stateJson ?? null);
    setInternalBriefingDraft(activeModule?.stateJson?.latestMetaPrompt ?? '');
    setMetaPromptPreview('');
    setMetaPromptError(null);
    setModuleAttachments([]);
    setError(null);
  }, [activeModule?.id, activeModule?.stateJson]);

  useEffect(() => {
    setModuleNameDraft(activeModule?.name ?? '');
  }, [activeModule?.id, activeModule?.name]);

  useEffect(() => {
    setMessages([
      {
        id: 'welcome',
        role: 'assistant',
        text: 'Ich bin deine Master-KI mit Frozen-Core- und Sliding-Window-Gedächtnis. Du kannst oben jederzeit das Gesamt-Paket als ZIP/Prompt für Google AI Studio exportieren oder per Chat direkt steuern.',
      },
    ]);
    setMasterInput('');
    setMasterAttachments([]);
    setExecutingActionId(null);
    setDoneActionIds({});
    setEditedActionPrompts({});
    setModuleMessagesById({});
    setModuleInput('');
    setModuleAttachments([]);
    setError(null);
  }, [bundle.site.id]);

  const commitModuleNameDraft = () => {
    if (!activeModule) return;
    const trimmed = moduleNameDraft.trim();
    if (!trimmed) {
      setModuleNameDraft(activeModule.name);
      return;
    }
    if (trimmed !== activeModule.name) {
      void onUpdateModule(activeModule.id, { name: trimmed });
    }
  };

  useEffect(() => {
    setHistoryOpen(false);
    setSnapshots([]);
    setSnapshotsLoadedForId(null);
    setSnapshotError(null);
    setSnapshotFeedback(null);
    setPendingDeleteSnapshot(null);
    setStructureOpen(false);
    setExternalAppletOpen(false);
    setBackupOpen(false);
    setModuleJsonText('');
    setModuleJsonError(null);
    setInternalBriefingFeedback(null);
    setInternalBriefingError(null);
  }, [activeModule?.id]);

  useEffect(() => {
    if (!backupOpen || !activeModule?.id) return;
    let cancelled = false;
    setMetaPromptLoading(true);
    setMetaPromptError(null);
    onFetchHandoffPreview(activeModule.id)
      .then((res) => {
        if (!cancelled) {
          setMetaPromptPreview(res.metaPrompt);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          setMetaPromptError(
            err?.message || 'Export-Briefing konnte nicht geladen werden.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setMetaPromptLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [backupOpen, activeModule?.id, activeModule?.stateJson]);

  useEffect(() => {
    if (!historyOpen || !activeModule?.id) return;
    let cancelled = false;
    setSnapshotsLoading(true);
    setSnapshotError(null);
    onListModuleSnapshots(activeModule.id)
      .then((list) => {
        if (!cancelled) {
          setSnapshots(list);
          setSnapshotsLoadedForId(activeModule.id);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          setSnapshotError(
            err?.message || 'Verlauf konnte nicht geladen werden.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSnapshotsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [historyOpen, activeModule?.id, activeModule?.stateJson]);

  const formatSnapshotTimestamp = (iso: string) => {
    try {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return iso;
      return new Intl.DateTimeFormat('de-DE', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date);
    } catch {
      return iso;
    }
  };

  const handleAttachFiles = async (
    files: FileList | null,
    target: 'master' | 'module'
  ) => {
    if (!files || files.length === 0) return;
    setError(null);
    try {
      const parsed: ChatAttachmentDto[] = [];
      for (const file of Array.from(files).slice(0, 5)) {
        parsed.push(await readFileAsChatAttachment(file));
      }
      if (target === 'master') {
        setMasterAttachments((prev) => [...prev, ...parsed].slice(0, 5));
      } else {
        setModuleAttachments((prev) => [...prev, ...parsed].slice(0, 5));
      }
    } catch (err: any) {
      setError(err?.message || 'Datei konnte nicht angehängt werden.');
    }
  };

  const handleSendMaster = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!masterInput.trim() && masterAttachments.length === 0) return;
    const text = masterInput.trim();
    const sentAttachments = masterAttachments;
    const displayLabel =
      text || `Datei(en) hochgeladen: ${sentAttachments.map((a) => a.name).join(', ')}`;

    setMasterInput('');
    setMasterAttachments([]);
    setError(null);
    setMessages((prev) => [
      ...prev,
      {
        id: `u-${Date.now()}`,
        role: 'user',
        text: displayLabel,
        mode: masterInteractionMode,
        attachmentNames: sentAttachments.map((a) => a.name),
      },
    ]);
    setMasterBusy(true);
    try {
      const res = await onChatMasterAi(
        text,
        autonomyMode,
        masterInteractionMode,
        sentAttachments
      );
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: res.assistantReply,
          mode: masterInteractionMode,
          actions: res.proposedActions,
          executed: res.executed,
        },
      ]);
    } catch (err: any) {
      const errMsg = err?.message || 'Master-KI Anfrage fehlgeschlagen.';
      setError(errMsg);
      setMessages((prev) => [
        ...prev,
        {
          id: `ae-${Date.now()}`,
          role: 'assistant',
          text: errMsg,
          isError: true,
        },
      ]);
    } finally {
      setMasterBusy(false);
    }
  };

  const handleApproveAction = async (action: MasterProposedActionDto) => {
    setExecutingActionId(action.id);
    setError(null);
    try {
      const finalAction: MasterProposedActionDto = {
        ...action,
        instruction: editedActionPrompts[action.id] ?? action.instruction,
      };
      await onExecuteMasterAction(finalAction);
      setDoneActionIds((prev) => ({ ...prev, [action.id]: true }));
    } catch (err: any) {
      const errMsg = err?.message || 'Ausführung fehlgeschlagen.';
      setError(errMsg);
      setMessages((prev) => [
        ...prev,
        {
          id: `aae-${Date.now()}`,
          role: 'assistant',
          text: `Fehler bei „${action.targetModuleName}“: ${errMsg}`,
          isError: true,
        },
      ]);
    } finally {
      setExecutingActionId(null);
    }
  };

  const handleSendModuleChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !activeModule ||
      (!moduleInput.trim() && moduleAttachments.length === 0)
    ) {
      return;
    }

    const modId = activeModule.id;
    const text = moduleInput.trim();
    const sentAttachments = moduleAttachments;
    const displayLabel =
      text || `Datei(en) hochgeladen: ${sentAttachments.map((a) => a.name).join(', ')}`;

    setModuleInput('');
    setModuleAttachments([]);
    setError(null);

    setModuleMessagesById((prev) => ({
      ...prev,
      [modId]: [
        ...(prev[modId] ?? []),
        {
          id: `mu-${Date.now()}`,
          role: 'user',
          text: displayLabel,
          mode: moduleInteractionMode,
          attachmentNames: sentAttachments.map((a) => a.name),
        },
      ],
    }));

    setModuleBusy(true);
    try {
      const res = await onRunModuleAiEdit(
        modId,
        text,
        moduleInteractionMode,
        sentAttachments
      );
      setMetaPromptPreview(res.metaPromptUsed);
      setModuleMessagesById((prev) => ({
        ...prev,
        [modId]: [
          ...(prev[modId] ?? []),
          {
            id: `ma-${Date.now()}`,
            role: 'assistant',
            text: res.assistantReply,
            mode: moduleInteractionMode,
            executed: !res.plannedOnly,
          },
        ],
      }));
    } catch (err: any) {
      const errMsg = err?.message || 'Sub-KI Anfrage fehlgeschlagen.';
      setError(errMsg);
      setModuleMessagesById((prev) => ({
        ...prev,
        [modId]: [
          ...(prev[modId] ?? []),
          {
            id: `mae-${Date.now()}`,
            role: 'assistant',
            text: errMsg,
            isError: true,
          },
        ],
      }));
    } finally {
      setModuleBusy(false);
    }
  };

  const formatExternalExportText = (mod: ModuleDto, rawPreview: string) => {
    const repo = mod.repoUrl?.trim();
    if (repo) {
      return `Repository: ${repo}\n\n${rawPreview}`;
    }
    return rawPreview;
  };

  const handleCopyHandoff = async () => {
    if (!activeModule) return;
    setMetaPromptError(null);
    try {
      const preview =
        metaPromptPreview ||
        (await onFetchHandoffPreview(activeModule.id)).metaPrompt;
      setMetaPromptPreview(preview);
      const full = formatExternalExportText(activeModule, preview);
      await navigator.clipboard.writeText(full);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err: any) {
      setMetaPromptError(
        err?.message || 'Export-Briefing konnte nicht kopiert werden.'
      );
    }
  };

  const activeModuleMessages = activeModule
    ? moduleMessagesById[activeModule.id] ?? []
    : [];

  useEffect(() => {
    masterChatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length]);

  useEffect(() => {
    moduleChatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeModule?.id, activeModuleMessages.length]);

  const masterKeyStatus = getKeyStatus('gemini');
  const activeModuleKeyStatus = activeModule
    ? getKeyStatus(activeModule.aiProvider)
    : null;

  return (
    <aside className="w-full lg:w-[440px] xl:w-[480px] shrink-0 border-t lg:border-t-0 lg:border-l border-slate-200 bg-white flex flex-col max-h-[calc(100vh-110px)] lg:max-h-none">
      {/* Drawer Header */}
      <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50">
        <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-200/70">
          <button
            type="button"
            onClick={() => setPanelTab('master')}
            className={`px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer whitespace-nowrap ${
              panelTab === 'master'
                ? 'bg-[#0F172A] text-white'
                : 'text-slate-700 hover:text-slate-900'
            }`}
          >
            Master-KI
          </button>

          {(autonomyMode === 'approval_required' || activeModule) && (
            <button
              type="button"
              onClick={() => setPanelTab('module')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer whitespace-nowrap ${
                panelTab === 'module'
                  ? 'bg-[#0F172A] text-white'
                  : 'text-slate-700 hover:text-slate-900'
              }`}
            >
              {autonomyMode === 'autonomous'
                ? 'Submodul-Details'
                : activeModule
                  ? `Sub-KI: ${activeModule.name}`
                  : 'Sub-KI'}
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-200/60 cursor-pointer"
          aria-label="Seitenpanel schließen"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {error && (
        <div className="mx-4 mt-3 p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700">
          {error}
        </div>
      )}

      {panelTab === 'master' ? (
        <div className="flex-1 flex flex-col min-h-0">
          {/* Interaction Mode (Erstellen vs Planen) + Autonomy Mode */}
          <div className="px-4 py-3 border-b border-slate-200 bg-white space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-slate-600">
                Master-KI (Google Gemini)
              </span>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap ${masterKeyStatus.badgeClass}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${masterKeyStatus.dotClass}`} />
                <span>{masterKeyStatus.label}</span>
              </span>
            </div>

            {!masterKeyStatus.active && (
              <div className="text-[11px] text-red-700 bg-red-50 p-2 rounded-lg border border-red-200 flex items-center justify-between gap-2">
                <span>Kein gültiger Gemini API-Key aktiv.</span>
                <button
                  type="button"
                  onClick={() => onOpenApiKeysSettings?.()}
                  className="underline font-semibold hover:text-red-950 shrink-0 cursor-pointer"
                >
                  Einstellungen &rarr; API-Keys
                </button>
              </div>
            )}

            <div className="grid grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-100 border border-slate-200">
              <button
                type="button"
                onClick={() => setMasterInteractionMode('build')}
                className={`py-1.5 px-2.5 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                  masterInteractionMode === 'build'
                    ? 'bg-[#0F172A] text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Hammer className="w-3.5 h-3.5" />
                <span>Erstellen</span>
              </button>
              <button
                type="button"
                onClick={() => setMasterInteractionMode('plan')}
                className={`py-1.5 px-2.5 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                  masterInteractionMode === 'plan'
                    ? 'bg-sky-700 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <MessageSquare className="w-3.5 h-3.5" />
                <span>Planen (Nur besprechen)</span>
              </button>
            </div>

            {masterInteractionMode === 'build' ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-medium text-slate-600">
                    Ausführung im Modus Erstellen:
                  </span>
                  <span className="text-slate-500">
                    {autonomyMode === 'autonomous'
                      ? 'Agieren ohne Rückfrage'
                      : 'Jeden Modul-Prompt freigeben'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-100 border border-slate-200">
                  <button
                    type="button"
                    onClick={() => onChangeAutonomyMode('approval_required')}
                    className={`py-1 px-2 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                      autonomyMode === 'approval_required'
                        ? 'bg-white text-slate-900 border border-slate-200'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <ShieldAlert className="w-3.5 h-3.5 text-amber-600" />
                    <span>Freigabe-Pflicht</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeAutonomyMode('autonomous')}
                    className={`py-1 px-2 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                      autonomyMode === 'autonomous'
                        ? 'bg-[#0F172A] text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Vollmacht (Autonom)</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="px-2.5 py-1.5 rounded-lg bg-sky-50 border border-sky-200 text-[11px] text-sky-900">
                Planungsmodus aktiv: Wir besprechen nur Struktur, Dateien und
                Ideen. Es werden keine Module angelegt oder geändert.
              </div>
            )}

            {/* Master-KI Snapshot & JSON Copy/Paste (Works without API Key) */}
            <div className="pt-2 border-t border-slate-200 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-600">
                <span className="font-medium">
                  Backup & JSON-Import / Export
                </span>
                <a
                  href="https://aistudio.google.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sky-700 hover:text-sky-900 inline-flex items-center gap-1"
                >
                  <span>AI Studio</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={async () => {
                    setError(null);
                    try {
                      const jsonText = JSON.stringify(
                        buildMasterBundleJson(bundle),
                        null,
                        2
                      );
                      await navigator.clipboard.writeText(jsonText);
                      setMasterJsonCopied(true);
                      setTimeout(() => setMasterJsonCopied(false), 2000);
                    } catch (err: any) {
                      setError(
                        err?.message || 'JSON konnte nicht kopiert werden.'
                      );
                    }
                  }}
                  className="px-2.5 py-1 rounded-md bg-[#0F172A] hover:bg-slate-800 text-[11px] text-white flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  {masterJsonCopied ? (
                    <Check className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  <span>
                    {masterJsonCopied ? 'Kopiert!' : 'Aktuelles JSON kopieren'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMasterPasteOpen((v) => !v);
                    setMasterJsonError(null);
                  }}
                  className={`px-2.5 py-1 rounded-md border text-[11px] flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                    masterPasteOpen
                      ? 'border-sky-300 bg-sky-50 text-sky-900 font-medium'
                      : 'border-slate-300 bg-white hover:bg-slate-50 text-slate-800'
                  }`}
                >
                  <ClipboardPaste className="w-3 h-3" />
                  <span>JSON einfügen</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setError(null);
                    try {
                      await onDownloadMasterSnapshot();
                    } catch (err: any) {
                      setError(err?.message || 'Snapshot-Download fehlgeschlagen.');
                    }
                  }}
                  className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-[11px] text-slate-800 flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3 h-3" />
                  <span>Snapshot (ZIP)</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setError(null);
                    try {
                      await onCopyMasterPrompt();
                      setMasterCopied(true);
                      setTimeout(() => setMasterCopied(false), 2000);
                    } catch (err: any) {
                      setError(err?.message || 'Kopieren fehlgeschlagen.');
                    }
                  }}
                  className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-[11px] text-slate-800 flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  {masterCopied ? (
                    <Check className="w-3 h-3 text-emerald-600" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  <span>{masterCopied ? 'Kopiert!' : 'Kontext kopieren'}</span>
                </button>
                <label className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-[11px] text-slate-800 flex items-center gap-1 cursor-pointer whitespace-nowrap">
                  <Upload className="w-3 h-3" />
                  <span>Datei importieren</span>
                  <input
                    type="file"
                    accept=".json,.zip,.md"
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (f) {
                        await onUploadBundleFile(f, null, 'master');
                        e.target.value = '';
                      }
                    }}
                  />
                </label>
              </div>

              {masterPasteOpen && (
                <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50 space-y-2">
                  <label className="block text-[11px] font-medium text-slate-700">
                    JSON-Text direkt einfügen
                  </label>
                  <textarea
                    rows={4}
                    value={masterJsonText}
                    onChange={(e) => {
                      setMasterJsonText(e.target.value);
                      setMasterJsonError(null);
                    }}
                    placeholder='{"schemaVersion": "frozen-core-bundle/v1", ...}'
                    className="w-full p-2 rounded-lg border border-slate-300 bg-white text-[11px] font-mono text-slate-800 focus:outline-none focus:border-sky-600"
                  />
                  {masterJsonError && (
                    <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
                      {masterJsonError}
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setMasterPasteOpen(false);
                        setMasterJsonError(null);
                      }}
                      className="px-2.5 py-1 rounded-md border border-slate-300 bg-white text-[11px] text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      Schließen
                    </button>
                    <button
                      type="button"
                      disabled={masterJsonBusy || !masterJsonText.trim()}
                      onClick={async () => {
                        setMasterJsonBusy(true);
                        setMasterJsonError(null);
                        try {
                          await onImportJsonText(masterJsonText, null, 'master');
                          setMasterJsonText('');
                          setMasterPasteOpen(false);
                        } catch (err: any) {
                          setMasterJsonError(
                            err?.message || 'JSON-Prüfung fehlgeschlagen.'
                          );
                        } finally {
                          setMasterJsonBusy(false);
                        }
                      }}
                      className="px-3 py-1 rounded-md bg-[#0F172A] hover:bg-slate-800 disabled:opacity-50 text-white text-[11px] font-medium cursor-pointer"
                    >
                      {masterJsonBusy
                        ? 'Prüfe...'
                        : 'JSON prüfen & importieren'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Chat Messages */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`space-y-2 ${
                  msg.role === 'user' ? 'text-right' : 'text-left'
                }`}
              >
                <div
                  className={`inline-block max-w-[92%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed text-left ${
                    msg.role === 'user'
                      ? 'bg-[#0F172A] text-white'
                      : msg.isError
                        ? 'bg-red-50 text-red-800 border border-red-200'
                        : msg.mode === 'plan'
                          ? 'bg-sky-50 text-slate-800 border border-sky-200'
                          : 'bg-slate-100 text-slate-800 border border-slate-200'
                  }`}
                >
                  {msg.isError && (
                    <div className="flex items-center gap-1.5 font-semibold text-red-700 mb-1">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>Fehler bei KI-Anfrage</span>
                    </div>
                  )}
                  {msg.attachmentNames && msg.attachmentNames.length > 0 && (
                    <div className="flex flex-wrap gap-1 mb-1.5">
                      {msg.attachmentNames.map((name) => (
                        <span
                          key={name}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/15 text-[10px] font-mono"
                        >
                          <FileText className="w-3 h-3" />
                          <span>{name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap">{msg.text}</div>
                  {msg.isError &&
                    isApiKeyRelatedError(msg.text) &&
                    onOpenApiKeysSettings && (
                      <button
                        type="button"
                        onClick={() => onOpenApiKeysSettings()}
                        className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-red-800 underline hover:text-red-950 cursor-pointer"
                      >
                        Zu Einstellungen &rarr; API-Keys
                      </button>
                    )}
                </div>

                {msg.actions && msg.actions.length > 0 && (
                  <div className="space-y-2.5 pt-1">
                    {msg.actions.map((act) => {
                      const isDone = msg.executed || doneActionIds[act.id];
                      const isRunning = executingActionId === act.id;
                      const promptVal =
                        editedActionPrompts[act.id] ?? act.instruction;

                      return (
                        <div
                          key={act.id}
                          className={`p-3 rounded-xl border text-left space-y-2 ${
                            isDone
                              ? 'border-emerald-200 bg-emerald-50/70'
                              : 'border-slate-200 bg-white'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-slate-900">
                              {act.targetModuleName}
                            </span>
                            <span className="text-slate-500">
                              {act.actionType === 'create_module'
                                ? 'Neues Modul'
                                : act.actionType === 'create_collection'
                                  ? 'DB-Collection'
                                  : act.actionType === 'update_collection_schema'
                                    ? 'DB erweitern'
                                    : act.actionType === 'update_design_tokens'
                                      ? 'Design-Tokens'
                                      : 'Modul-Update'}{' '}
                              ·{' '}
                              {act.frontendVisible
                                ? 'Frontend'
                                : 'Nur Backend'}
                            </span>
                          </div>

                          {act.parentModuleName && (
                            <div className="text-[11px] text-slate-500">
                              Untermodul von: {act.parentModuleName}
                            </div>
                          )}

                          {!isDone ? (
                            <>
                              <textarea
                                rows={2}
                                value={promptVal}
                                onChange={(e) =>
                                  setEditedActionPrompts((p) => ({
                                    ...p,
                                    [act.id]: e.target.value,
                                  }))
                                }
                                className="w-full p-2 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-800"
                              />
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleApproveAction(act)}
                                  disabled={isRunning}
                                  className="px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-60 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                  <span>
                                    {isRunning
                                      ? 'Führe aus...'
                                      : 'Freigeben & ausführen'}
                                  </span>
                                </button>
                              </div>
                            </>
                          ) : (
                            <div className="text-xs text-emerald-700 font-medium flex items-center gap-1">
                              <Check className="w-3.5 h-3.5" />
                              <span>Ausgeführt & gespeichert</span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
            <div ref={masterChatEndRef} />
          </div>

          {/* Master-KI Chat Input + File Upload */}
          <div className="border-t border-slate-200 bg-slate-50">
            {masterAttachments.length > 0 && (
              <div className="px-3 pt-2.5 flex flex-wrap gap-1.5">
                {masterAttachments.map((att) => (
                  <div
                    key={att.id}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-slate-300 bg-white text-[11px] text-slate-700"
                  >
                    <FileText className="w-3 h-3 text-sky-700" />
                    <span className="max-w-[160px] truncate">{att.name}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setMasterAttachments((prev) =>
                          prev.filter((a) => a.id !== att.id)
                        )
                      }
                      className="text-slate-400 hover:text-red-600 cursor-pointer"
                      aria-label={`${att.name} entfernen`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <form onSubmit={handleSendMaster} className="p-3 flex gap-2">
              <label
                className="px-2.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer shrink-0"
                title="Datei anhängen (Handoff, Code, JSON, ZIP, Bild)"
              >
                <Paperclip className="w-4 h-4" />
                <input
                  type="file"
                  multiple
                  accept=".txt,.md,.json,.ts,.tsx,.js,.jsx,.css,.html,.sql,.yml,.yaml,.csv,.zip,.png,.jpg,.jpeg,.webp"
                  className="hidden"
                  onChange={async (e) => {
                    await handleAttachFiles(e.target.files, 'master');
                    e.target.value = '';
                  }}
                />
              </label>

              <input
                type="text"
                value={masterInput}
                onChange={(e) => setMasterInput(e.target.value)}
                placeholder={
                  masterInteractionMode === 'plan'
                    ? 'Handoff oder Struktur nur besprechen...'
                    : 'z. B. Module anlegen oder Handoff umsetzen...'
                }
                className="flex-1 min-w-0 px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:border-sky-600"
              />
              <button
                type="submit"
                disabled={
                  masterBusy ||
                  (!masterInput.trim() && masterAttachments.length === 0)
                }
                className={`px-3.5 py-2 rounded-lg disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1 cursor-pointer shrink-0 ${
                  masterInteractionMode === 'plan'
                    ? 'bg-sky-700 hover:bg-sky-800'
                    : 'bg-[#0F172A] hover:bg-slate-800'
                }`}
              >
                <Send className="w-3.5 h-3.5" />
                <span>
                  {masterBusy
                    ? '...'
                    : masterInteractionMode === 'plan'
                      ? 'Besprechen'
                      : 'Senden'}
                </span>
              </button>
            </form>
          </div>
        </div>
      ) : activeModule ? (
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {/* Isolated Sub-KI Chat Window (Erstellen vs Planen + File Upload) */}
          {autonomyMode === 'approval_required' && (
            <section className="border border-slate-200 rounded-xl bg-white overflow-hidden flex flex-col">
              <div className="p-3.5 bg-slate-50 border-b border-slate-200 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-900">
                      Isolierte Sub-KI: {activeModule.name}
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Arbeitet ausschließlich innerhalb dieses Moduls.
                    </p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                      activeModuleKeyStatus?.badgeClass ??
                      'bg-red-50 text-red-700 border border-red-200'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        activeModuleKeyStatus?.dotClass ?? 'bg-red-600'
                      }`}
                    />
                    <span>
                      {activeModuleKeyStatus?.label ??
                        'Kein gültiger Key hinterlegt'}
                    </span>
                  </span>
                </div>

                {!activeModuleKeyStatus?.active && (
                  <div className="text-[11px] text-red-700 bg-red-50 p-2 rounded-lg border border-red-200 flex items-center justify-between gap-2">
                    <span>
                      Kein gültiger Key für {activeModule.aiProvider} aktiv.
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenApiKeysSettings?.()}
                      className="underline font-semibold hover:text-red-950 shrink-0 cursor-pointer"
                    >
                      Zu Einstellungen &rarr; API-Keys
                    </button>
                  </div>
                )}

                {/* Provider & Model selection */}
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={activeModule.aiProvider}
                    onChange={(e) => {
                      const nextProv = e.target
                        .value as ModuleDto['aiProvider'];
                      const first = AI_MODEL_CATALOG.find(
                        (m) => m.provider === nextProv
                      );
                      onUpdateModule(activeModule.id, {
                        aiProvider: nextProv,
                        aiModel: first?.model ?? activeModule.aiModel,
                      });
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800"
                  >
                    <option value="gemini">Google Gemini</option>
                    <option value="openai">OpenAI</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="openrouter">OpenRouter</option>
                  </select>

                  <select
                    value={activeModule.aiModel}
                    onChange={(e) =>
                      onUpdateModule(activeModule.id, {
                        aiModel: e.target.value,
                      })
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800"
                  >
                    {AI_MODEL_CATALOG.filter(
                      (m) => m.provider === activeModule.aiProvider
                    ).map((m) => (
                      <option key={m.model} value={m.model}>
                        {m.modelLabel}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Erstellen vs Planen toggle for Sub-KI */}
                <div className="grid grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-200/70">
                  <button
                    type="button"
                    onClick={() => setModuleInteractionMode('build')}
                    className={`py-1 px-2 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                      moduleInteractionMode === 'build'
                        ? 'bg-[#0F172A] text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Hammer className="w-3 h-3" />
                    <span>Erstellen</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setModuleInteractionMode('plan')}
                    className={`py-1 px-2 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                      moduleInteractionMode === 'plan'
                        ? 'bg-sky-700 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <MessageSquare className="w-3 h-3" />
                    <span>Planen (Nur besprechen)</span>
                  </button>
                </div>
              </div>

              {/* Sub-KI Chat History */}
              <div className="max-h-60 overflow-y-auto p-3 space-y-2.5 bg-white">
                {activeModuleMessages.length === 0 ? (
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    {moduleInteractionMode === 'plan'
                      ? `Planungsmodus für „${activeModule.name}“: Lade optional Dateien hoch oder besprich hier Ideen – am Modul wird noch nichts verändert.`
                      : `Bereit für „${activeModule.name}“: Lade Dateien hoch oder gib eine Anweisung zum Anpassen dieses Moduls.`}
                  </p>
                ) : (
                  activeModuleMessages.map((msg) => (
                    <div
                      key={msg.id}
                      className={
                        msg.role === 'user' ? 'text-right' : 'text-left'
                      }
                    >
                      <div
                        className={`inline-block max-w-[92%] rounded-xl px-3 py-2 text-xs leading-relaxed text-left ${
                          msg.role === 'user'
                            ? 'bg-[#0F172A] text-white'
                            : msg.isError
                              ? 'bg-red-50 text-red-800 border border-red-200'
                              : msg.mode === 'plan'
                                ? 'bg-sky-50 text-slate-800 border border-sky-200'
                                : 'bg-slate-100 text-slate-800 border border-slate-200'
                        }`}
                      >
                        {msg.isError && (
                          <div className="flex items-center gap-1.5 font-semibold text-red-700 mb-1">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>Fehler bei KI-Anfrage</span>
                          </div>
                        )}
                        {msg.attachmentNames &&
                          msg.attachmentNames.length > 0 && (
                            <div className="flex flex-wrap gap-1 mb-1">
                              {msg.attachmentNames.map((name) => (
                                <span
                                  key={name}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/15 text-[10px] font-mono"
                                >
                                  <FileText className="w-2.5 h-2.5" />
                                  <span>{name}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        <div className="whitespace-pre-wrap">{msg.text}</div>
                        {msg.isError &&
                          isApiKeyRelatedError(msg.text) &&
                          onOpenApiKeysSettings && (
                            <button
                              type="button"
                              onClick={() => onOpenApiKeysSettings()}
                              className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-red-800 underline hover:text-red-950 cursor-pointer"
                            >
                              Zu Einstellungen &rarr; API-Keys
                            </button>
                          )}
                      </div>
                    </div>
                  ))
                )}
                <div ref={moduleChatEndRef} />
              </div>

              {/* Sub-KI Attachment Chips + Input */}
              <div className="border-t border-slate-200 bg-slate-50">
                {moduleAttachments.length > 0 && (
                  <div className="px-3 pt-2 flex flex-wrap gap-1.5">
                    {moduleAttachments.map((att) => (
                      <div
                        key={att.id}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-300 bg-white text-[11px] text-slate-700"
                      >
                        <FileText className="w-3 h-3 text-sky-700" />
                        <span className="max-w-[140px] truncate">
                          {att.name}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setModuleAttachments((prev) =>
                              prev.filter((a) => a.id !== att.id)
                            )
                          }
                          className="text-slate-400 hover:text-red-600 cursor-pointer"
                          aria-label={`${att.name} entfernen`}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <form
                  onSubmit={handleSendModuleChat}
                  className="p-2.5 flex gap-2"
                >
                  <label
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer shrink-0"
                    title="Datei an Sub-KI anhängen (.md, .json, .zip, Code, Bild)"
                  >
                    <Paperclip className="w-3.5 h-3.5" />
                    <input
                      type="file"
                      multiple
                      accept=".txt,.md,.json,.ts,.tsx,.js,.jsx,.css,.html,.sql,.yml,.yaml,.csv,.zip,.png,.jpg,.jpeg,.webp"
                      className="hidden"
                      onChange={async (e) => {
                        await handleAttachFiles(e.target.files, 'module');
                        e.target.value = '';
                      }}
                    />
                  </label>

                  <input
                    type="text"
                    value={moduleInput}
                    onChange={(e) => setModuleInput(e.target.value)}
                    placeholder={
                      moduleInteractionMode === 'plan'
                        ? `Nur besprechen für "${activeModule.name}"...`
                        : `Änderung für "${activeModule.name}"...`
                    }
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                  />
                  <button
                    type="submit"
                    disabled={
                      moduleBusy ||
                      (!moduleInput.trim() && moduleAttachments.length === 0)
                    }
                    className={`px-3 py-1.5 rounded-lg disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1 cursor-pointer shrink-0 ${
                      moduleInteractionMode === 'plan'
                        ? 'bg-sky-700 hover:bg-sky-800'
                        : 'bg-[#0F172A] hover:bg-slate-800'
                    }`}
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>
                      {moduleBusy
                        ? '...'
                        : moduleInteractionMode === 'plan'
                          ? 'Besprechen'
                          : 'Anwenden'}
                    </span>
                  </button>
                </form>
              </div>
            </section>
          )}

          {/* Module Version History (collapsed by default, max 10 snapshots) */}
          <section className="border border-slate-200 rounded-xl bg-white overflow-hidden">
            <button
              type="button"
              onClick={() => {
                setHistoryOpen((v) => !v);
                setSnapshotFeedback(null);
                setSnapshotError(null);
              }}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left bg-slate-50/70 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                {historyOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                )}
                <History className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                <span className="text-xs font-semibold text-slate-900 truncate">
                  Verlauf (Letzte 10 Stände)
                </span>
              </div>
              {snapshotsLoadedForId === activeModule.id && (
                <span className="text-[11px] font-mono tabular-nums text-slate-500 shrink-0">
                  {snapshots.length}/10
                </span>
              )}
            </button>

            {historyOpen && (
              <div className="p-3 border-t border-slate-200 space-y-2.5">
                {snapshotFeedback && (
                  <div className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                    {snapshotFeedback}
                  </div>
                )}
                {snapshotError && (
                  <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                    {snapshotError}
                  </div>
                )}

                {snapshotsLoading && snapshots.length === 0 ? (
                  <p className="text-[11px] text-slate-500 py-1">
                    Lade gespeicherte Stände...
                  </p>
                ) : snapshots.length === 0 ? (
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    Noch keine früheren Stände gespeichert. Bei jeder Änderung am
                    Modul wird automatisch ein Stand gesichert (max. 10).
                  </p>
                ) : (
                  <div className="space-y-1.5 max-h-64 overflow-y-auto pr-0.5">
                    {snapshots.map((snap) => {
                      const isBusy = snapshotBusyId === snap.id;
                      const noteText =
                        snap.note ||
                        snap.stateJson?.headline ||
                        'Gesicherter Modul-Stand';
                      return (
                        <div
                          key={snap.id}
                          className="p-2 rounded-lg border border-slate-200 bg-slate-50/80 flex items-start justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[11px] font-mono tabular-nums text-slate-700 font-medium">
                                {formatSnapshotTimestamp(snap.createdAt)}
                              </span>
                              <span className="px-1.5 py-0.25 rounded bg-white border border-slate-200 text-[10px] font-medium text-slate-700">
                                {snap.source}
                              </span>
                            </div>
                            <p
                              className="text-[11px] text-slate-600 truncate"
                              title={noteText}
                            >
                              {noteText}
                            </p>
                          </div>

                          <div className="flex items-center gap-1 shrink-0 pt-0.5">
                            <button
                              type="button"
                              disabled={snapshotBusyId !== null}
                              onClick={async () => {
                                setSnapshotBusyId(snap.id);
                                setSnapshotError(null);
                                setSnapshotFeedback(null);
                                try {
                                  const nextList =
                                    await onRestoreModuleSnapshot(
                                      activeModule.id,
                                      snap.id
                                    );
                                  setSnapshots(nextList);
                                  setSnapshotsLoadedForId(activeModule.id);
                                  setSnapshotFeedback(
                                    'Stand wiederhergestellt (aktueller Stand wurde zuvor gesichert).'
                                  );
                                } catch (err: any) {
                                  setSnapshotError(
                                    err?.message ||
                                      'Wiederherstellen fehlgeschlagen.'
                                  );
                                } finally {
                                  setSnapshotBusyId(null);
                                }
                              }}
                              className="px-2 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 text-[11px] font-medium text-slate-800 inline-flex items-center gap-1 cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>
                                {isBusy ? '...' : 'Wiederherstellen'}
                              </span>
                            </button>

                            <button
                              type="button"
                              disabled={snapshotBusyId !== null}
                              title="Defekten Stand löschen"
                              aria-label="Defekten Stand löschen"
                              onClick={() => {
                                setSnapshotError(null);
                                setSnapshotFeedback(null);
                                setPendingDeleteSnapshot(snap);
                              }}
                              className="p-1.5 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 disabled:opacity-50 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Block quick editor (immediately visible) */}
          {stateDraft && (
            <section className="border border-slate-200 rounded-xl p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-slate-900">
                  Inhalts-Blöcke ({stateDraft.blocks.length})
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    const next: ModuleStateTree = {
                      ...stateDraft,
                      blocks: [
                        ...stateDraft.blocks,
                        {
                          id: `blk-${Date.now()}`,
                          kind: 'content',
                          label: 'Neuer Block',
                          value: 'Inhalt hier eintragen',
                        },
                      ],
                    };
                    setStateDraft(next);
                    onUpdateModule(activeModule.id, { stateJson: next });
                  }}
                  className="text-xs text-sky-700 hover:text-sky-900 flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Block</span>
                </button>
              </div>

              {stateDraft.blocks.map((b, idx) => (
                <div
                  key={b.id}
                  className="p-2 rounded-lg border border-slate-200 bg-slate-50 space-y-1.5 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={b.label}
                      onChange={(e) => {
                        const blocks = [...stateDraft.blocks];
                        blocks[idx] = { ...b, label: e.target.value };
                        setStateDraft({ ...stateDraft, blocks });
                      }}
                      onBlur={() =>
                        onUpdateModule(activeModule.id, {
                          stateJson: stateDraft,
                        })
                      }
                      className="flex-1 px-2 py-1 rounded border border-slate-300 bg-white text-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const next = {
                          ...stateDraft,
                          blocks: stateDraft.blocks.filter(
                            (_, i) => i !== idx
                          ),
                        };
                        setStateDraft(next);
                        onUpdateModule(activeModule.id, { stateJson: next });
                      }}
                      className="text-slate-400 hover:text-red-600 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <input
                    type="text"
                    value={b.value}
                    onChange={(e) => {
                      const blocks = [...stateDraft.blocks];
                      blocks[idx] = { ...b, value: e.target.value };
                      setStateDraft({ ...stateDraft, blocks });
                    }}
                    onBlur={() =>
                      onUpdateModule(activeModule.id, {
                        stateJson: stateDraft,
                      })
                    }
                    className="w-full px-2 py-1 rounded border border-slate-300 bg-white text-slate-700"
                  />
                </div>
              ))}
            </section>
          )}

          {/* Collapsible Section 1: Modul-Struktur & Sichtbarkeit */}
          <section className="border border-slate-200 rounded-xl overflow-hidden bg-white">
            <button
              type="button"
              onClick={() => setStructureOpen((v) => !v)}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                {structureOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                )}
                <span>Modul-Struktur & Sichtbarkeit</span>
              </span>
              <span className="text-[11px] text-slate-500 truncate max-w-[140px]">
                {activeModule.name}
              </span>
            </button>

            {structureOpen && (
              <div className="px-3.5 pb-3.5 pt-2 border-t border-slate-100 space-y-3">
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div>
                    <label className="block text-slate-500 mb-1">Name</label>
                    <input
                      type="text"
                      value={moduleNameDraft}
                      onChange={(e) => setModuleNameDraft(e.target.value)}
                      onBlur={commitModuleNameDraft}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitModuleNameDraft();
                          e.currentTarget.blur();
                        }
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                    />
                  </div>

                  <div>
                    <label className="block text-slate-500 mb-1">
                      Übergeordnetes Modul
                    </label>
                    <select
                      value={activeModule.parentId ?? ''}
                      onChange={(e) =>
                        onUpdateModule(activeModule.id, {
                          parentId: e.target.value
                            ? Number(e.target.value)
                            : null,
                        })
                      }
                      className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                    >
                      <option value="">Hauptreiter (Root)</option>
                      {modules
                        .filter(
                          (m) =>
                            m.id !== activeModule.id &&
                            m.moduleType === 'feature'
                        )
                        .map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-slate-500 mb-1">
                      DB-Collection
                    </label>
                    <select
                      value={stateDraft?.boundCollection ?? ''}
                      onChange={(e) => {
                        if (!stateDraft) return;
                        const next = {
                          ...stateDraft,
                          boundCollection: e.target.value || undefined,
                        };
                        setStateDraft(next);
                        onUpdateModule(activeModule.id, { stateJson: next });
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-900"
                    >
                      <option value="">Keine</option>
                      {collections.map((c) => (
                        <option key={c.id} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-col justify-end pb-1 gap-1">
                    <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={activeModule.frontendVisible}
                        onChange={(e) =>
                          onUpdateModule(activeModule.id, {
                            frontendVisible: e.target.checked,
                            executionLayer: e.target.checked
                              ? 'frontend'
                              : 'backend',
                          })
                        }
                        className="rounded border-slate-300"
                      />
                      <span>Im Frontend sichtbar</span>
                    </label>
                    {!activeModule.frontendVisible && (
                      <span className="text-[11px] text-amber-700">
                        Liegt unter Einstellungen → Backend-Module.
                      </span>
                    )}
                  </div>
                </div>

                {activeModule.moduleType === 'feature' && (
                  <div className="pt-2 border-t border-slate-100 flex justify-end">
                    <button
                      type="button"
                      onClick={() => onDeleteModule(activeModule.id)}
                      className="text-xs text-slate-500 hover:text-red-600 flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Modul löschen</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Collapsible Section 2: Externes Applet (Live-Applet-URL) */}
          <section className="border border-slate-200 rounded-xl overflow-hidden bg-white">
            <button
              type="button"
              onClick={() => setExternalAppletOpen((v) => !v)}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                {externalAppletOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                )}
                <span>Externes Applet (Live-Applet-URL)</span>
              </span>
              {activeModule.externalAppUrl?.trim() ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 font-medium">
                  <Globe className="w-3 h-3" />
                  <span>Aktiv</span>
                </span>
              ) : (
                <span className="text-[11px] text-slate-400">Optional</span>
              )}
            </button>

            {externalAppletOpen && (
              <div className="px-3.5 pb-3.5 pt-2 border-t border-slate-100 space-y-1.5 text-xs">
                <label className="block text-slate-500">
                  Live-Applet-URL (Iframe-Einbettung & Bridge)
                </label>
                <input
                  type="url"
                  defaultValue={activeModule.externalAppUrl}
                  key={`ext-${activeModule.id}-${activeModule.externalAppUrl}`}
                  placeholder="https://... (eingebettetes Live-Applet)"
                  onBlur={(e) => {
                    const nextVal = e.target.value.trim();
                    if (nextVal !== activeModule.externalAppUrl) {
                      onUpdateModule(activeModule.id, {
                        externalAppUrl: nextVal,
                      });
                    }
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-800 font-mono text-[11px]"
                />
              </div>
            )}
          </section>

          {/* Collapsible Section 3: Backup & JSON-Import / Export */}
          <section className="border border-slate-200 rounded-xl overflow-hidden bg-white">
            <button
              type="button"
              onClick={() => setBackupOpen((v) => !v)}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                {backupOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                )}
                <span>Backup & JSON-Import / Export</span>
              </span>
              <span className="text-[11px] text-slate-400">JSON / ZIP</span>
            </button>

            {backupOpen && (
              <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-100 space-y-4">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      setError(null);
                      try {
                        const jsonText = JSON.stringify(
                          buildModuleBundleJson(siteName, activeModule, bundle),
                          null,
                          2
                        );
                        await navigator.clipboard.writeText(jsonText);
                        setModuleJsonCopied(true);
                        setTimeout(() => setModuleJsonCopied(false), 2000);
                      } catch (err: any) {
                        setError(
                          err?.message || 'JSON konnte nicht kopiert werden.'
                        );
                      }
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                  >
                    {moduleJsonCopied ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {moduleJsonCopied
                        ? 'Kopiert!'
                        : 'Aktuelles JSON kopieren'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      const preview =
                        metaPromptPreview ||
                        (await onFetchHandoffPreview(activeModule.id))
                          .metaPrompt;
                      await downloadModuleSubmoduleZip(
                        siteName,
                        activeModule,
                        formatExternalExportText(activeModule, preview),
                        bundle
                      );
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-800 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Paket (ZIP)</span>
                  </button>

                  <label className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-800 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    <span>JSON/ZIP importieren</span>
                    <input
                      type="file"
                      accept=".json,.zip,.md"
                      className="hidden"
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (f) {
                          await onUploadBundleFile(
                            f,
                            activeModule.id,
                            'module'
                          );
                          e.target.value = '';
                        }
                      }}
                    />
                  </label>
                </div>

                {/* Feld A: Export-Briefing für externe KIs (schreibgeschützt) */}
                <div className="pt-3 border-t border-slate-100 space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <label className="block text-xs font-semibold text-slate-900">
                        Export-Briefing für externe KIs
                      </label>
                      <p className="text-[11px] text-slate-500">
                        Vollständiger Meta-Prompt inkl.{' '}
                        <span className="font-mono">frozen-core-bundle/v1</span>
                        -Rückgabevertrag für externe Chats (z. B. Google AI
                        Studio).
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={metaPromptLoading}
                      onClick={handleCopyHandoff}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-medium text-slate-800 flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                      {copied ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {copied ? 'Kopiert!' : 'Export-Briefing kopieren'}
                      </span>
                    </button>
                  </div>

                  {metaPromptError && (
                    <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                      {metaPromptError}
                    </div>
                  )}

                  <textarea
                    readOnly
                    rows={7}
                    value={
                      metaPromptLoading && !metaPromptPreview
                        ? 'Lade Export-Briefing...'
                        : metaPromptPreview
                          ? formatExternalExportText(
                              activeModule,
                              metaPromptPreview
                            )
                          : ''
                    }
                    className="w-full p-2.5 rounded-lg border border-slate-200 bg-slate-50 text-[11px] font-mono text-slate-700 leading-relaxed resize-y overflow-y-auto focus:outline-none"
                  />
                </div>

                {/* Feld B: Internes Modul-Briefing (latestMetaPrompt — editierbar) */}
                <div className="pt-3 border-t border-slate-100 space-y-2">
                  <div>
                    <label
                      htmlFor="internal-module-briefing"
                      className="block text-xs font-semibold text-slate-900"
                    >
                      Internes Modul-Briefing (latestMetaPrompt)
                    </label>
                    <p className="text-[11px] text-slate-500">
                      Nur der fachliche Modul-Kontext/Auftrag für die interne
                      Sub-KI (ohne externen Export-Vertrag).
                    </p>
                  </div>

                  <textarea
                    id="internal-module-briefing"
                    rows={5}
                    readOnly={!canEditInternalBriefing}
                    value={internalBriefingDraft}
                    onChange={(e) => {
                      setInternalBriefingDraft(e.target.value);
                      setInternalBriefingFeedback(null);
                      setInternalBriefingError(null);
                    }}
                    placeholder="z. B. Fachregeln, gewünschte KPIs, Tabellen-Workflows oder Zielgruppe dieses Moduls für die interne Sub-KI..."
                    className={`w-full p-2.5 rounded-lg border text-xs leading-relaxed resize-y focus:outline-none ${
                      canEditInternalBriefing
                        ? 'border-slate-300 bg-white text-slate-900 focus:border-sky-600'
                        : 'border-slate-200 bg-slate-50 text-slate-600'
                    }`}
                  />

                  {!canEditInternalBriefing && (
                    <p className="text-[11px] text-slate-500">
                      Nur Lesezugriff: Deine Rolle darf das interne Briefing
                      nicht speichern.
                    </p>
                  )}

                  {internalBriefingFeedback && (
                    <div className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                      {internalBriefingFeedback}
                    </div>
                  )}
                  {internalBriefingError && (
                    <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                      {internalBriefingError}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={!internalBriefingDraft.trim()}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(
                            internalBriefingDraft
                          );
                          setInternalBriefingCopied(true);
                          setTimeout(
                            () => setInternalBriefingCopied(false),
                            2000
                          );
                        } catch (err: any) {
                          setInternalBriefingError(
                            err?.message ||
                              'Briefing konnte nicht kopiert werden.'
                          );
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-45 text-xs text-slate-800 inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {internalBriefingCopied ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {internalBriefingCopied ? 'Kopiert!' : 'Kopieren'}
                      </span>
                    </button>

                    {canEditInternalBriefing && (
                      <button
                        type="button"
                        disabled={
                          internalBriefingSaving ||
                          internalBriefingDraft ===
                            (activeModule.stateJson.latestMetaPrompt ?? '')
                        }
                        onClick={async () => {
                          setInternalBriefingSaving(true);
                          setInternalBriefingError(null);
                          setInternalBriefingFeedback(null);
                          try {
                            const cleaned = internalBriefingDraft.trim();
                            const nextState: ModuleStateTree = {
                              ...activeModule.stateJson,
                              latestMetaPrompt: cleaned || undefined,
                            };
                            await onUpdateModule(activeModule.id, {
                              stateJson: nextState,
                            });
                            setInternalBriefingFeedback(
                              'Briefing gespeichert (Vorher-Stand automatisch im Verlauf gesichert).'
                            );
                          } catch (err: any) {
                            setInternalBriefingError(
                              err?.message ||
                                'Briefing konnte nicht gespeichert werden.'
                            );
                          } finally {
                            setInternalBriefingSaving(false);
                          }
                        }}
                        className="px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-45 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>
                          {internalBriefingSaving
                            ? 'Speichere...'
                            : 'Briefing speichern'}
                        </span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Direct JSON Paste Importer */}
                <div className="pt-2.5 border-t border-slate-100 space-y-2">
                  <label className="block text-xs font-medium text-slate-700">
                    JSON-Text direkt einfügen
                  </label>
                  <textarea
                    rows={5}
                    value={moduleJsonText}
                    onChange={(e) => {
                      setModuleJsonText(e.target.value);
                      setModuleJsonError(null);
                    }}
                    placeholder='{"schemaVersion": "frozen-core-bundle/v1", ...}'
                    className="w-full p-2.5 rounded-lg border border-slate-300 bg-slate-50 text-[11px] font-mono text-slate-800 focus:outline-none focus:bg-white focus:border-sky-600"
                  />
                  {moduleJsonError && (
                    <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                      {moduleJsonError}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={moduleJsonBusy || !moduleJsonText.trim()}
                    onClick={async () => {
                      setModuleJsonBusy(true);
                      setModuleJsonError(null);
                      try {
                        await onImportJsonText(
                          moduleJsonText,
                          activeModule.id,
                          'module'
                        );
                        setModuleJsonText('');
                      } catch (err: any) {
                        setModuleJsonError(
                          err?.message || 'JSON-Prüfung fehlgeschlagen.'
                        );
                      } finally {
                        setModuleJsonBusy(false);
                      }
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <ClipboardPaste className="w-3.5 h-3.5" />
                    <span>
                      {moduleJsonBusy
                        ? 'Prüfe...'
                        : 'JSON prüfen & importieren'}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="p-6 text-xs text-slate-500 space-y-3">
          <p>
            Wähle ein Modul aus oder lade ein bestehendes Submodul bzw.
            Master-KI-Paket per Upload hoch.
          </p>
          <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-800 hover:bg-slate-50 cursor-pointer">
            <Upload className="w-3.5 h-3.5" />
            <span>Modul-Datei hochladen (.json / .zip / .md)</span>
            <input
              type="file"
              accept=".json,.zip,.md"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) {
                  await onUploadBundleFile(f, null, 'module');
                  e.target.value = '';
                }
              }}
            />
          </label>
        </div>
      )}

      <MathDeleteConfirmModal
        open={pendingDeleteSnapshot !== null && activeModule !== null}
        entityType="Backup-Stand"
        targetLabel={
          pendingDeleteSnapshot
            ? `${formatSnapshotTimestamp(pendingDeleteSnapshot.createdAt)} · ${pendingDeleteSnapshot.source}`
            : ''
        }
        description={
          pendingDeleteSnapshot && activeModule
            ? `${pendingDeleteSnapshot.note ? `„${pendingDeleteSnapshot.note}“ — ` : ''}Es wird ausschließlich dieser einzelne Backup-Stand gelöscht. Das aktive Modul „${activeModule.name}“ bleibt unverändert.`
            : undefined
        }
        onConfirm={async () => {
          if (!activeModule || !pendingDeleteSnapshot) return;
          const snapId = pendingDeleteSnapshot.id;
          setSnapshotBusyId(snapId);
          setSnapshotError(null);
          setSnapshotFeedback(null);
          try {
            const nextList = await onDeleteModuleSnapshot(
              activeModule.id,
              snapId
            );
            setSnapshots(nextList);
            setSnapshotsLoadedForId(activeModule.id);
            setSnapshotFeedback('Einzelner Stand gelöscht.');
          } catch (err: any) {
            setSnapshotError(err?.message || 'Löschen fehlgeschlagen.');
            throw err;
          } finally {
            setSnapshotBusyId(null);
          }
        }}
        onCancel={() => setPendingDeleteSnapshot(null)}
      />
    </aside>
  );
}
